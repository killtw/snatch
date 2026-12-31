use std::{
    borrow::Cow,
    sync::mpsc::{Receiver, RecvTimeoutError},
    time::Duration,
};

use axum::http::{HeaderMap, header};
use encoding_rs::Encoding;
use rusqlite::Connection;
use snatch_article::{DOCUMENT_LIMIT, extract_article};
use snatch_sqlite_migrations::ingestion::{self, FetchResult};
use tokio::runtime::Handle;

use crate::feed_fetch::{BlockedDestination, ResourceTransport, feed_url};

const LEASE_MS: u64 = 90_000;

enum StaticOutcome {
    Finished(FetchResult),
    BrowserFallback,
}

pub fn run(mut conn: Connection, api_port: u16, stop: Receiver<()>) {
    let runtime = Handle::current();
    let mut delay = Duration::ZERO;
    while stop.recv_timeout(delay) == Err(RecvTimeoutError::Timeout) {
        delay = match work_one(&mut conn, api_port, &runtime) {
            Ok(true) => Duration::ZERO,
            Ok(false) => Duration::from_millis(500),
            Err(_) => {
                eprintln!("Could not process a SQLite ingestion job");
                Duration::from_secs(1)
            }
        };
    }
}

fn work_one(conn: &mut Connection, api_port: u16, runtime: &Handle) -> rusqlite::Result<bool> {
    let Some(job) = ingestion::claim_static(conn, LEASE_MS)? else {
        return Ok(false);
    };
    if !job.should_fetch() {
        ingestion::finish(conn, &job, None)?;
    } else {
        match runtime.block_on(fetch(&job.url, api_port)) {
            StaticOutcome::Finished(result) => ingestion::finish(conn, &job, Some(result))?,
            StaticOutcome::BrowserFallback => {
                ingestion::hand_off_to_browser(conn, &job)?;
            }
        }
    }
    Ok(true)
}

async fn fetch(value: &str, api_port: u16) -> StaticOutcome {
    use StaticOutcome::{BrowserFallback, Finished};

    let Some(url) = feed_url(value, None) else {
        return Finished(FetchResult::Blocked {
            title: String::new(),
        });
    };
    let title = url
        .host_str()
        .unwrap_or_default()
        .chars()
        .take(512)
        .collect();
    let Some(transport) = ResourceTransport::new(api_port) else {
        return BrowserFallback;
    };
    let (url, response) = match transport.download_document(url, DOCUMENT_LIMIT, None).await {
        Ok(response) => response,
        Err(error)
            if error
                .get_ref()
                .is_some_and(|cause| cause.is::<BlockedDestination>()) =>
        {
            return Finished(FetchResult::Blocked { title });
        }
        Err(_) => return BrowserFallback,
    };
    if !response.status.is_success() {
        return BrowserFallback;
    }
    let Some(html) = decode_html(&response.headers, &response.body) else {
        return BrowserFallback;
    };
    let Ok(article) = extract_article(&html, &url) else {
        return BrowserFallback;
    };
    let Some(content) = article.content else {
        return BrowserFallback;
    };
    Finished(FetchResult::Ready {
        title: if article.title.is_empty() {
            title
        } else {
            article.title
        },
        html: content.html,
        markdown: content.markdown,
    })
}

fn decode_html<'a>(headers: &HeaderMap, body: &'a [u8]) -> Option<Cow<'a, str>> {
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .map(|value| value.to_str().ok()?.trim().parse::<mime::Mime>().ok());
    let content_type = match content_type {
        Some(Some(value))
            if matches!(value.essence_str(), "text/html" | "application/xhtml+xml") =>
        {
            Some(value)
        }
        Some(_) => return None,
        None => None,
    };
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
