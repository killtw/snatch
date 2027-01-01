use std::{
    borrow::Cow,
    path::Path,
    sync::mpsc::{Receiver, RecvTimeoutError},
    time::Duration,
};

use axum::http::{HeaderMap, header};
use encoding_rs::Encoding;
use rusqlite::Connection;
use snatch_article::{DOCUMENT_LIMIT, extract_article};
use snatch_sqlite_migrations::ingestion::{self, FetchResult};
use tokio::runtime::Handle;
use url::Url;

use crate::feed_fetch::{BlockedDestination, ResourceTransport, feed_url};

const LEASE_MS: u64 = 90_000;

pub enum BrowserMode<'a> {
    Chromium(&'a Path),
    ExternalWorker,
    Disabled,
}

pub fn run(mut conn: Connection, api_port: u16, browser: BrowserMode<'_>, stop: Receiver<()>) {
    let runtime = Handle::current();
    let mut delay = Duration::ZERO;
    while stop.recv_timeout(delay) == Err(RecvTimeoutError::Timeout) {
        delay = match work_one(&mut conn, api_port, &browser, &runtime) {
            Ok(true) => Duration::ZERO,
            Ok(false) => Duration::from_millis(500),
            Err(_) => {
                eprintln!("Could not process a SQLite ingestion job");
                Duration::from_secs(1)
            }
        };
    }
}

fn work_one(
    conn: &mut Connection,
    api_port: u16,
    browser: &BrowserMode<'_>,
    runtime: &Handle,
) -> rusqlite::Result<bool> {
    let claim = if matches!(browser, BrowserMode::ExternalWorker) {
        ingestion::claim_static
    } else {
        ingestion::claim
    };
    let Some(job) = claim(conn, LEASE_MS)? else {
        return Ok(false);
    };
    if !job.should_fetch() {
        ingestion::finish(conn, &job, None)?;
    } else {
        match runtime.block_on(fetch(&job, api_port, browser)) {
            FetchOutcome::Finished(result) => ingestion::finish(conn, &job, result)?,
            FetchOutcome::NodeHandoff => {
                ingestion::hand_off_to_browser(conn, &job)?;
            }
        }
    }
    Ok(true)
}

enum FetchOutcome {
    Finished(Option<FetchResult>),
    NodeHandoff,
}

async fn fetch(job: &ingestion::Claim, api_port: u16, browser: &BrowserMode<'_>) -> FetchOutcome {
    use FetchOutcome::{Finished, NodeHandoff};

    let Some(url) = feed_url(&job.url, None) else {
        return Finished(Some(FetchResult::Blocked {
            title: String::new(),
        }));
    };
    let title: String = url
        .host_str()
        .unwrap_or_default()
        .chars()
        .take(512)
        .collect();
    let Some(transport) = ResourceTransport::new(api_port) else {
        return if matches!(browser, BrowserMode::ExternalWorker) {
            NodeHandoff
        } else {
            Finished(None)
        };
    };
    if !job.browser_only
        && let Some(result) = fetch_static(&transport, &url, &title).await
    {
        return Finished(Some(result));
    }
    match browser {
        #[cfg(target_os = "linux")]
        BrowserMode::Chromium(executable) => Finished(
            match crate::browser_ingest::render(executable, &transport, url).await {
                Ok(Some((url, html))) => {
                    article_result(&html, &url, &title).or(Some(FetchResult::Blocked { title }))
                }
                Ok(None) => Some(FetchResult::Blocked { title }),
                Err(error) if blocked_destination(&error) => Some(FetchResult::Blocked { title }),
                Err(_) => None,
            },
        ),
        #[cfg(not(target_os = "linux"))]
        BrowserMode::Chromium(_executable) => Finished(None),
        BrowserMode::ExternalWorker => NodeHandoff,
        BrowserMode::Disabled => Finished(Some(FetchResult::Blocked { title })),
    }
}

fn blocked_destination(error: &std::io::Error) -> bool {
    error
        .get_ref()
        .is_some_and(|cause| cause.is::<BlockedDestination>())
}

async fn fetch_static(
    transport: &ResourceTransport,
    url: &Url,
    title: &str,
) -> Option<FetchResult> {
    let (url, response) = match transport
        .download_document(url.clone(), DOCUMENT_LIMIT, None)
        .await
    {
        Ok(response) => response,
        Err(error) if blocked_destination(&error) => {
            return Some(FetchResult::Blocked {
                title: title.to_owned(),
            });
        }
        Err(_) => return None,
    };
    if !response.status.is_success() {
        return None;
    }
    let html = decode_html(&response.headers, &response.body)?;
    article_result(&html, &url, title)
}

fn article_result(html: &str, url: &Url, title: &str) -> Option<FetchResult> {
    let article = extract_article(html, url).ok()?;
    let content = article.content?;
    Some(FetchResult::Ready {
        title: if article.title.is_empty() {
            title.to_owned()
        } else {
            article.title
        },
        html: content.html,
        markdown: content.markdown,
    })
}

pub fn html_type(headers: &HeaderMap) -> Option<Option<mime::Mime>> {
    match headers.get(header::CONTENT_TYPE) {
        Some(value) => {
            let mime = value.to_str().ok()?.trim().parse::<mime::Mime>().ok()?;
            matches!(mime.essence_str(), "text/html" | "application/xhtml+xml")
                .then_some(Some(mime))
        }
        None => Some(None),
    }
}

fn decode_html<'a>(headers: &HeaderMap, body: &'a [u8]) -> Option<Cow<'a, str>> {
    let content_type = html_type(headers)?;
    let encoding = if let Some((encoding, _)) = Encoding::for_bom(body) {
        encoding
    } else if let Some(label) = content_type
        .as_ref()
        .and_then(|value| value.get_param(mime::CHARSET))
    {
        Encoding::for_label_no_replacement(label.as_str().as_bytes())?
    } else {
        // Let Chromium sniff the encoding when the bytes are ambiguous.
        if !body.is_ascii() || body.iter().any(|byte| matches!(byte, 0 | 0x1b)) {
            return None;
        }
        return std::str::from_utf8(body).ok().map(Cow::Borrowed);
    };
    let (decoded, _, malformed) = encoding.decode(body);
    (!malformed).then_some(decoded)
}
