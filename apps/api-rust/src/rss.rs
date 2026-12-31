use std::{
    collections::HashSet,
    sync::mpsc::{Receiver, RecvTimeoutError},
    time::Duration,
};

use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use data_encoding::HEXLOWER;
use ring::digest::{SHA256, digest};
use rusqlite::Connection;
use snatch_article::feed_xml::{self, Entry};
use snatch_sqlite_migrations::rss::{self, Claim, PollResult};
use time::{
    OffsetDateTime,
    format_description::well_known::{Rfc2822, Rfc3339},
};
use tokio::runtime::Handle;
use url::Url;

use crate::{
    content::{clean_html, to_markdown},
    feed_fetch::{ResourceTransport, alternate_link, feed_bases, feed_url},
    items::trim_text,
};

pub fn run_background(mut conn: Connection, api_port: u16, stop: Receiver<()>) {
    let runtime = Handle::current();
    let mut delay = Duration::ZERO;
    while stop.recv_timeout(delay) == Err(RecvTimeoutError::Timeout) {
        delay = match poll_one(&mut conn, api_port, &runtime) {
            Ok(true) => Duration::ZERO,
            Ok(false) => Duration::from_secs(1),
            Err(_) => {
                eprintln!("Could not process a SQLite RSS poll");
                Duration::from_secs(1)
            }
        };
    }
}

fn poll_one(
    conn: &mut Connection,
    api_port: u16,
    runtime: &Handle,
) -> Result<bool, Box<dyn std::error::Error>> {
    let Some(key) = rss::next_due(conn)? else {
        return Ok(false);
    };
    let Some(claim) = rss::claim(conn, &key)? else {
        return Ok(false);
    };
    let result = runtime.block_on(fetch_poll(&claim, api_port));
    rss::finish(conn, &key, &claim.token, result)?;
    Ok(true)
}

async fn fetch_poll(claim: &Claim, api_port: u16) -> Option<PollResult> {
    let url = feed_url(&claim.address, None)?;
    let transport = ResourceTransport::new(api_port)?;
    let mut headers = HeaderMap::new();
    let validator_url = claim
        .validator_url
        .as_deref()
        .filter(|_| claim.needs_title == 0)
        .and_then(|url| feed_url(url, None));
    for (name, value) in [
        (header::IF_NONE_MATCH, &claim.etag),
        (header::IF_MODIFIED_SINCE, &claim.last_modified),
    ] {
        if let Some(value) = value
            .as_deref()
            .and_then(|value| HeaderValue::from_str(value).ok())
        {
            headers.insert(name, value);
        }
    }
    let conditional = validator_url
        .as_ref()
        .filter(|_| !headers.is_empty())
        .map(|url| (url, &headers));
    let (url, response) = transport.download_feed(url, conditional).await.ok()?;
    let unchanged = response.status == StatusCode::NOT_MODIFIED
        && conditional.is_some_and(|(target, _)| *target == url);
    if !unchanged && response.status != StatusCode::OK {
        return None;
    }
    let validator = |name: HeaderName, previous: &Option<String>| {
        let mut values = response.headers.get_all(name).iter();
        values
            .next()
            .filter(|_| values.next().is_none())
            .and_then(|value| std::str::from_utf8(value.as_bytes()).ok())
            .filter(|value| value.encode_utf16().count() <= 1024 && !trim_text(value).is_empty())
            .map(str::to_owned)
            .or_else(|| if unchanged { previous.clone() } else { None })
    };
    let etag = validator(header::ETAG, &claim.etag);
    let last_modified = validator(header::LAST_MODIFIED, &claim.last_modified);
    let mut result = PollResult {
        validator_url: (etag.is_some() || last_modified.is_some()).then(|| url.to_string()),
        etag,
        last_modified,
        title: None,
        entries: Vec::new(),
    };
    if !unchanged {
        let feed = feed_xml::parse_feed(&response.body).ok()?;
        let bases = feed_bases(&feed, &url);
        if claim.needs_title != 0 {
            result.title = transport
                .feed_title(&feed, &url, &bases, String::new())
                .await;
        }
        let mut seen = HashSet::new();
        for entry in feed.entries {
            if let Some(entry) = prepare_entry(entry, &url, &bases, &mut seen) {
                result.entries.push(entry);
            }
        }
    }
    Some(result)
}

fn slice_utf16(value: &str, mut limit: usize) -> &str {
    for (index, ch) in value.char_indices() {
        let Some(remaining) = limit.checked_sub(ch.len_utf16()) else {
            return &value[..index];
        };
        limit = remaining;
    }
    value
}

fn prepare_entry(
    entry: Entry,
    base: &Url,
    bases: &[Url],
    seen: &mut HashSet<String>,
) -> Option<rss::Entry> {
    let guid = trim_text(&entry.guid);
    let url = alternate_link(&entry.links, base, bases).or_else(|| {
        entry
            .use_guid_as_url
            .then(|| feed_url(guid, None))
            .flatten()
    });
    let title = slice_utf16(trim_text(&entry.title), 512);
    let content = slice_utf16(trim_text(&entry.content), 256 * 1024);
    let identity = if !guid.is_empty() {
        format!("id:{guid}")
    } else if let Some(url) = &url {
        format!("url:{url}")
    } else if !title.is_empty() || !content.is_empty() {
        format!("text:{}", serde_json::json!([title, content]))
    } else {
        return None;
    };
    let external_id = HEXLOWER.encode(digest(&SHA256, identity.as_bytes()).as_ref());
    if !seen.insert(external_id.clone()) {
        return None;
    }
    let html = clean_html(
        content,
        Some(entry.base.map_or(base, |index| &bases[index as usize])),
    );
    let markdown = to_markdown(&html).unwrap_or_default();
    Some(rss::Entry {
        external_id,
        title: if title.is_empty() {
            url.as_ref().unwrap_or(base).to_string()
        } else {
            title.to_owned()
        },
        url: url.map_or_else(String::new, |url| url.to_string()),
        html,
        markdown,
        published_at: entry
            .dates
            .iter()
            .find_map(|value| publication_date(trim_text(value))),
    })
}

fn publication_date(value: &str) -> Option<String> {
    let date = match value.len() {
        10 => OffsetDateTime::parse(&format!("{value}T00:00:00Z"), &Rfc3339),
        _ => OffsetDateTime::parse(value, &Rfc3339)
            .or_else(|_| OffsetDateTime::parse(value, &Rfc2822)),
    }
    .ok()?
    .to_utc();
    let (year, month, day) = date.to_calendar_date();
    if !(1..=9999).contains(&year) {
        return None;
    }
    let (hour, minute, second, millis) = date.as_hms_milli();
    Some(format!(
        "{year:04}-{:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}000Z",
        u8::from(month)
    ))
}
