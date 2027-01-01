use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension, Row, params, types::ValueRef};
use serde_json::{Value, json};
use snatch_api::auth::Auth;
use snatch_article::feed_xml::{self, Outline, ParseError};
use url::Url;

use crate::feed_fetch::feed_url;
use crate::items::{article_url, filter_text, mcp_filter_text, trim_text};

const FIELDS: &str = "id, kind, address, title, auto_inbox, fetch_full_content";

pub struct Subscription {
    address: String,
    title: String,
    custom_title: bool,
}

impl Subscription {
    pub fn discovered(url: Url, title: String) -> Self {
        Self {
            address: url.into(),
            title,
            custom_title: false,
        }
    }
}

pub enum SubscribeInput {
    Custom(Subscription),
    Discover(Url),
}

impl SubscribeInput {
    pub fn parse(input: &Value) -> Result<Self, &'static str> {
        const INVALID_URL: &str = "Enter an HTTP or HTTPS feed URL without credentials";
        let input = input.as_object().ok_or("Invalid subscription")?;
        if input
            .keys()
            .any(|key| !matches!(key.as_str(), "url" | "title"))
        {
            return Err("Invalid subscription");
        }
        let url = input
            .get("url")
            .and_then(Value::as_str)
            .and_then(|raw| feed_url(raw, None))
            .ok_or(INVALID_URL)?;
        match input.get("title") {
            None => Ok(Self::Discover(url)),
            Some(title) => Ok(Self::Custom(Subscription {
                address: url.into(),
                title: title
                    .as_str()
                    .and_then(|raw| mcp_filter_text(raw, 512))
                    .ok_or("Invalid feed title")?
                    .to_owned(),
                custom_title: true,
            })),
        }
    }

    fn address(&self) -> &str {
        match self {
            Self::Custom(subscription) => &subscription.address,
            Self::Discover(url) => url.as_str(),
        }
    }
}

pub struct SourcePatch<'a> {
    auto_inbox: Option<bool>,
    fetch_full_content: Option<bool>,
    title: Option<&'a str>,
}

impl<'a> SourcePatch<'a> {
    pub fn parse(input: &'a Value) -> Option<Self> {
        let mut patch = Self {
            auto_inbox: None,
            fetch_full_content: None,
            title: None,
        };
        for (key, value) in input.as_object()? {
            match key.as_str() {
                "autoInbox" => patch.auto_inbox = Some(value.as_bool()?),
                "fetchFullContent" => patch.fetch_full_content = Some(value.as_bool()?),
                "title" => patch.title = Some(filter_text(value.as_str()?, 1, 512)?),
                _ => return None,
            }
        }
        Some(patch)
    }
}

pub fn list(conn: &Connection, tenant_id: &str) -> rusqlite::Result<Vec<Value>> {
    list_page(conn, tenant_id, None, -1, 0)
}

pub fn list_page(
    conn: &Connection,
    tenant_id: &str,
    kind: Option<&str>,
    limit: i64,
    offset: u32,
) -> rusqlite::Result<Vec<Value>> {
    prepare_source_query(
        conn,
        &format!(
            "SELECT {FIELDS} FROM sources WHERE tenant_id = ?1 AND (?2 IS NULL OR kind = ?2)
             ORDER BY source_title_key(title), id LIMIT ?3 OFFSET ?4"
        ),
    )?
    .query_map(params![tenant_id, kind, limit, offset], source_row)?
    .collect()
}

pub fn export_opml(conn: &Connection, tenant_id: &str) -> rusqlite::Result<String> {
    let mut statement = prepare_source_query(
        conn,
        "SELECT address, title FROM sources WHERE tenant_id = ?1 AND kind = 'rss'
         ORDER BY source_title_key(title), id",
    )?;
    let mut rows = statement.query([tenant_id])?;
    let mut opml = String::from(concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
        "<opml version=\"2.0\">\n  <head><title>Snatch subscriptions</title></head>\n  <body>\n"
    ));
    while let Some(row) = rows.next()? {
        let address: String = row.get(0)?;
        let title = source_title(row, 1)?;
        let label = escape_xml(&title);
        opml.push_str(&format!(
            "    <outline type=\"rss\" text=\"{label}\" title=\"{label}\" xmlUrl=\"{}\"/>\n",
            escape_xml(&address)
        ));
    }
    opml.push_str("  </body>\n</opml>");
    Ok(opml)
}

fn escape_xml(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

pub fn parse_opml(body: &[u8]) -> Result<Vec<Subscription>, ParseError> {
    let mut seen = HashSet::new();
    Ok(feed_xml::parse_opml(body)?
        .into_iter()
        .filter_map(
            |Outline {
                 address,
                 title,
                 text,
             }| {
                if trim_text(&address).is_empty()
                    || address.encode_utf16().count() > 8192
                    || address.contains('\0')
                {
                    return None;
                }
                let mut url = article_url(&address)?;
                url.set_fragment(None);
                let address: String = url.into();
                if address.len() > 8192 || !seen.insert(address.clone()) {
                    return None;
                }
                let label = [trim_text(&title), trim_text(&text), &address]
                    .into_iter()
                    .find(|value| !value.is_empty())?;
                let title = char::decode_utf16(label.encode_utf16().take(512))
                    .flat_map(|ch| match ch {
                        Ok(ch) => [Some(ch), None, None],
                        // Node reads SQLite's three-byte encoding of a lone surrogate as three replacements.
                        Err(_) => [Some(char::REPLACEMENT_CHARACTER); 3],
                    })
                    .flatten()
                    .collect();
                Some(Subscription {
                    address,
                    title,
                    custom_title: false,
                })
            },
        )
        .collect())
}

pub enum SubscribeError {
    Duplicate,
    Unavailable,
    Internal,
}

pub async fn subscribe(
    auth: &Auth,
    tenant_id: &str,
    input: SubscribeInput,
    api_port: u16,
) -> Result<Value, SubscribeError> {
    let address = input.address().to_owned();
    let existing = tokio::task::spawn_blocking({
        let auth = auth.clone();
        let tenant_id = tenant_id.to_owned();
        move || subscribed(&auth.read_connection()?, &tenant_id, &address)
    })
    .await
    .map_err(|_| SubscribeError::Internal)?
    .map_err(|_| SubscribeError::Internal)?;
    if existing {
        return Err(SubscribeError::Duplicate);
    }
    let subscription = match input {
        SubscribeInput::Custom(subscription) => subscription,
        SubscribeInput::Discover(url) => crate::feed_fetch::discover(url, api_port)
            .await
            .ok_or(SubscribeError::Unavailable)?,
    };
    let auth = auth.clone();
    let tenant_id = tenant_id.to_owned();
    tokio::task::spawn_blocking(move || {
        auth.write_connection().and_then(|mut conn| {
            Ok(add_subscriptions(&mut conn, &tenant_id, &[subscription])?.pop())
        })
    })
    .await
    .map_err(|_| SubscribeError::Internal)?
    .map_err(|_| SubscribeError::Internal)?
    .ok_or(SubscribeError::Duplicate)
}

fn subscribed(conn: &Connection, tenant_id: &str, address: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sources WHERE tenant_id = ?1 AND kind = 'rss' AND address = ?2)",
        params![tenant_id, address],
        |row| row.get(0),
    )
}

pub fn add_subscriptions(
    conn: &mut Connection,
    tenant_id: &str,
    subscriptions: &[Subscription],
) -> rusqlite::Result<Vec<Value>> {
    let tx = conn.transaction()?;
    let mut added = Vec::new();
    {
        let mut insert = tx.prepare(&format!(
            "INSERT INTO sources (tenant_id, kind, address, title, title_is_custom) VALUES (?1, 'rss', ?2, ?3, ?4)
             ON CONFLICT (tenant_id, kind, address) DO NOTHING RETURNING {FIELDS}"
        ))?;
        let mut schedule =
            tx.prepare("INSERT INTO rss_polls (tenant_id, source_id) VALUES (?1, ?2)")?;
        for subscription in subscriptions {
            let source = insert
                .query_row(
                    params![
                        tenant_id,
                        subscription.address,
                        subscription.title,
                        subscription.custom_title
                    ],
                    |row| Ok((row.get::<_, String>(0)?, source_row(row)?)),
                )
                .optional()?;
            if let Some((id, source)) = source {
                schedule.execute(params![tenant_id, id])?;
                added.push(source);
            }
        }
    }
    tx.commit()?;
    Ok(added)
}

pub fn unsubscribe(conn: &Connection, tenant_id: &str, id: &str) -> rusqlite::Result<bool> {
    Ok(conn.execute(
        "DELETE FROM sources WHERE tenant_id = ?1 AND id = ?2 AND kind = 'rss'",
        [tenant_id, id],
    )? == 1)
}

pub fn patch(
    conn: &Connection,
    tenant_id: &str,
    id: &str,
    patch: SourcePatch<'_>,
) -> rusqlite::Result<Option<Value>> {
    conn.query_row(
        &format!(
            "UPDATE sources SET auto_inbox = COALESCE(?3, auto_inbox),
             title = COALESCE(?4, title), title_is_custom = title_is_custom OR ?4 IS NOT NULL,
             fetch_full_content = COALESCE(?5, fetch_full_content)
             WHERE tenant_id = ?1 AND id = ?2 AND (?5 IS NULL OR kind = 'rss') RETURNING {FIELDS}"
        ),
        params![
            tenant_id,
            id,
            patch.auto_inbox,
            patch.title,
            patch.fetch_full_content
        ],
        source_row,
    )
    .optional()
}

fn source_row(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "kind": row.get::<_, String>(1)?,
        "address": row.get::<_, String>(2)?,
        "title": source_title(row, 3)?,
        "autoInbox": row.get::<_, bool>(4)?,
        "fetchFullContent": row.get::<_, bool>(5)?,
    }))
}

fn source_title(row: &Row<'_>, index: usize) -> rusqlite::Result<String> {
    // SQLite JSON extraction can store invalid UTF-8 for a Node-truncated OPML title.
    match row.get_ref(index)? {
        ValueRef::Text(bytes) => Ok(String::from_utf8_lossy(bytes).into_owned()),
        _ => row.get(index),
    }
}

fn prepare_source_query<'a>(
    conn: &'a Connection,
    sql: &str,
) -> rusqlite::Result<rusqlite::Statement<'a>> {
    use rusqlite::functions::FunctionFlags;

    conn.create_scalar_function(
        "source_title_key",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| match ctx.get_raw(0) {
            ValueRef::Text(bytes) => Ok(String::from_utf8_lossy(bytes)
                .to_lowercase()
                .replace('ς', "σ")),
            _ => Err(rusqlite::Error::InvalidParameterType(
                0,
                ctx.get_raw(0).data_type(),
            )),
        },
    )?;
    conn.prepare(sql)
}
