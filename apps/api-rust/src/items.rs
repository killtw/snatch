use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use percent_encoding::percent_decode_str;
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use unicode_segmentation::UnicodeSegmentation;
use url::Url;

const METADATA: &str =
    "id, kind, source_id, url, title, published_at, location, is_read, tags, progress, status";
const CONTENT: &str = "html, markdown";
const FULL_CONTENT: &str = "full_html, full_markdown, full_content_status";
const PREVIEW_LIMIT: usize = 160;
static SUMMARY: LazyLock<String> = LazyLock::new(|| {
    format!(
        "created_at, substr(markdown, 1, {}) AS preview",
        PREVIEW_LIMIT + 1
    )
});

static UUID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)\z").unwrap()
});

pub fn parse_id(value: &str) -> Option<String> {
    UUID.is_match(value).then(|| value.to_ascii_lowercase())
}

pub fn decode_component(value: &str) -> Cow<'_, str> {
    static RUN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:%[0-9A-Fa-f]{2})+").unwrap());
    // Hono preserves invalid UTF-8 escapes while decoding the remaining runs.
    RUN.replace_all(value, |run: &regex::Captures<'_>| {
        let encoded = &run[0];
        percent_decode_str(encoded)
            .decode_utf8()
            .map_or_else(|_| encoded.to_owned(), Cow::into_owned)
    })
}

#[derive(Default)]
enum Sort {
    #[default]
    Newest,
    Oldest,
    Title,
}

impl Sort {
    fn sql(&self) -> &'static str {
        match self {
            Self::Newest => "COALESCE(published_at, created_at) DESC, id DESC",
            Self::Oldest => "COALESCE(published_at, created_at) ASC, id ASC",
            Self::Title => "lower(title) ASC, id ASC",
        }
    }
}

pub struct ItemQuery {
    location: Option<String>,
    tag: Option<String>,
    search: Option<String>,
    source_id: Option<String>,
    sort: Sort,
    limit: u32,
    offset: u32,
    projection: Projection,
}

#[derive(Clone, Copy)]
enum Projection {
    Content,
    ReaderSummary,
    McpSummary,
}

impl Projection {
    fn reader(summary: bool) -> Self {
        if summary {
            Self::ReaderSummary
        } else {
            Self::Content
        }
    }

    fn sql(self) -> &'static str {
        match self {
            Self::Content => CONTENT,
            Self::ReaderSummary => SUMMARY.as_str(),
            Self::McpSummary => "substr(markdown, 1, 400) AS excerpt",
        }
    }
}

fn query_parts(query: &str) -> HashMap<String, String> {
    fn decode(value: &str) -> String {
        decode_component(&value.replace('+', " ")).into_owned()
    }
    let mut parts = HashMap::new();
    for part in query.split('&') {
        let (key, value) = part.split_once('=').unwrap_or((part, ""));
        parts.entry(decode(key)).or_insert_with(|| decode(value));
    }
    parts
}

pub fn summary_requested(query: &str) -> bool {
    query_parts(query)
        .get("fields")
        .is_some_and(|value| value == "summary")
}

impl ItemQuery {
    pub fn parse(query: &str) -> Option<Self> {
        let parts = query_parts(query);
        let get = |key| parts.get(key).map(String::as_str);
        let location = match get("location") {
            None | Some("") => None,
            Some(value) if valid_location(value) => Some(value.to_owned()),
            _ => return None,
        };
        let tag = match get("tag") {
            None | Some("") => None,
            Some(value) => Some(filter_text(value, 1, 100)?.to_owned()),
        };
        let search = filter_text(get("q").unwrap_or_default(), 0, 400)?;
        let source_id = match get("sourceId") {
            Some(value) => Some(parse_id(value)?),
            None => None,
        };
        let sort = parse_sort(get("sort"))?;
        let limit = match get("limit") {
            Some(value) => page_number(value, 1, 100)?,
            None if get("offset").is_some() => 25,
            None => 100,
        };
        let offset = match get("offset") {
            Some(value) => page_number(value, 0, 1_000_000)?,
            None => 0,
        };
        Some(Self {
            location,
            tag,
            search: (!search.is_empty()).then(|| search.to_owned()),
            source_id,
            sort,
            limit,
            offset,
            projection: Projection::reader(get("fields") == Some("summary")),
        })
    }

    pub fn mcp(args: &Value, search: Option<String>, limit: u32, offset: u32) -> Option<Self> {
        let location = match args.get("location") {
            Some(value) => Some(
                value
                    .as_str()
                    .filter(|value| valid_location(value))?
                    .to_owned(),
            ),
            None => None,
        };
        let tag = match args.get("tag") {
            Some(value) => Some(mcp_filter_text(value.as_str()?, 100)?.to_owned()),
            None => None,
        };
        let source_id = match args.get("sourceId") {
            Some(value) => Some(parse_id(value.as_str()?)?),
            None => None,
        };
        let sort = match args.get("sort") {
            Some(value) => parse_sort(Some(value.as_str()?))?,
            None => Sort::Newest,
        };
        Some(Self {
            location,
            tag,
            search,
            source_id,
            sort,
            limit,
            offset,
            projection: Projection::McpSummary,
        })
    }
}

fn parse_sort(value: Option<&str>) -> Option<Sort> {
    match value {
        None | Some("newest") => Some(Sort::Newest),
        Some("oldest") => Some(Sort::Oldest),
        Some("title") => Some(Sort::Title),
        _ => None,
    }
}

fn valid_location(value: &str) -> bool {
    matches!(value, "inbox" | "later" | "archive" | "feed")
}

pub fn submitted_url(input: &Value) -> Option<Url> {
    let value = filter_text(input.get("url")?.as_str()?, 1, 8192)?;
    article_url(value)
}

pub(crate) fn article_url(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

pub fn browser_only(input: &Value) -> Option<bool> {
    let object = input.as_object()?;
    if object.is_empty() {
        Some(false)
    } else if object.len() == 1 {
        object.get("browserOnly")?.as_bool()
    } else {
        None
    }
}

pub fn pasted_text(input: &Value) -> Option<&str> {
    filter_text(input.get("text")?.as_str()?, 1, 200_000)
}

#[derive(Default)]
pub struct ItemPatch<'a> {
    location: Option<&'a str>,
    is_read: Option<bool>,
    tags: Option<Vec<&'a str>>,
    progress: Option<f64>,
}

impl<'a> ItemPatch<'a> {
    pub fn parse(input: &'a Value) -> Option<Self> {
        let mut patch = Self::default();
        for (key, value) in input.as_object()? {
            match key.as_str() {
                "location" => patch.location = Some(value.as_str().filter(|v| valid_location(v))?),
                "isRead" => patch.is_read = Some(value.as_bool()?),
                "tags" => {
                    let tags = value.as_array().filter(|tags| tags.len() <= 100)?;
                    let mut seen = HashSet::new();
                    let mut unique = Vec::new();
                    for tag in tags {
                        let tag = filter_text(tag.as_str()?, 1, 100)?;
                        if seen.insert(tag) {
                            unique.push(tag);
                        }
                    }
                    patch.tags = Some(unique);
                }
                "progress" => {
                    patch.progress = Some(value.as_f64().filter(|v| (0.0..=1.0).contains(v))?)
                }
                _ => return None,
            }
        }
        Some(patch)
    }
}

#[derive(Default)]
pub struct TagPatch<'a> {
    location: Option<&'a str>,
    is_read: Option<bool>,
    add: Vec<&'a str>,
    remove: HashSet<&'a str>,
}

impl<'a> TagPatch<'a> {
    pub fn parse(input: &'a Value) -> Option<Self> {
        fn tags(value: &Value) -> Option<impl Iterator<Item = &Value>> {
            Some(value.as_array().filter(|tags| tags.len() <= 100)?.iter())
        }
        let tag = |value: &'a Value| mcp_filter_text(value.as_str()?, 100);
        let mut patch = Self::default();
        for (key, value) in input.as_object()? {
            match key.as_str() {
                "id" => {}
                "location" => patch.location = Some(value.as_str().filter(|v| valid_location(v))?),
                "isRead" => patch.is_read = Some(value.as_bool()?),
                "addTags" => patch.add = tags(value)?.map(tag).collect::<Option<_>>()?,
                "removeTags" => patch.remove = tags(value)?.map(tag).collect::<Option<_>>()?,
                _ => return None,
            }
        }
        Some(patch)
    }
}

pub enum TagPatchResult {
    Updated(Value),
    Missing,
    TooManyTags,
}

pub enum MarkReadScope {
    Feed,
    Source(String),
}

impl MarkReadScope {
    pub fn parse(input: &Value) -> Option<Self> {
        let object = input.as_object().filter(|object| object.len() == 1)?;
        if object.get("location").and_then(Value::as_str) == Some("feed") {
            Some(Self::Feed)
        } else {
            Some(Self::Source(parse_id(object.get("sourceId")?.as_str()?)?))
        }
    }
}

fn page_number(value: &str, min: u32, max: u32) -> Option<u32> {
    if !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let number = value.parse().ok()?;
    (min..=max).contains(&number).then_some(number)
}

pub fn filter_text(value: &str, min: usize, max: usize) -> Option<&str> {
    let value = trim_text(value);
    (!value.contains('\0') && (min..=max).contains(&value.chars().count())).then_some(value)
}

pub fn mcp_filter_text(value: &str, max: usize) -> Option<&str> {
    let value = trim_text(value);
    (!value.contains('\0') && (1..=max).contains(&value.encode_utf16().count())).then_some(value)
}

pub(crate) fn trim_text(value: &str) -> &str {
    value.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

pub fn list(conn: &Connection, tenant_id: &str, query: ItemQuery) -> rusqlite::Result<Vec<Value>> {
    let projection = query.projection.sql();
    let location_filter = match query.location.as_deref() {
        Some("inbox") => "location IN ('inbox', 'feed') AND NOT is_read",
        _ => "(?2 IS NULL OR location = ?2)",
    };
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {METADATA}, {projection} FROM items
         WHERE tenant_id = ?1 AND {location_filter}
           AND (?3 IS NULL OR EXISTS (SELECT 1 FROM json_each(items.tags) WHERE value = ?3))
           AND (?4 IS NULL OR instr(lower(title), lower(?4)) > 0 OR instr(lower(url), lower(?4)) > 0 OR EXISTS (
             SELECT 1 FROM ebooks WHERE ebooks.tenant_id = items.tenant_id AND ebooks.item_id = items.id
             AND instr(lower(ebooks.author), lower(?4)) > 0))
           AND (?5 IS NULL OR (source_id = ?5 AND (location <> 'archive' OR ?2 IS 'archive')))
         ORDER BY {} LIMIT ?6 OFFSET ?7",
        query.sort.sql()
    ))?;
    stmt.query_map(
        params![
            tenant_id,
            query.location,
            query.tag,
            query.search,
            query.source_id,
            query.limit,
            query.offset
        ],
        |row| projected_item(row, query.projection),
    )?
    .collect()
}

pub fn read_chunk(
    conn: &Connection,
    tenant_id: &str,
    id: &str,
    offset: u32,
    limit: u32,
) -> rusqlite::Result<Option<Value>> {
    conn.query_row(
        &format!(
            "SELECT {METADATA}, substr(markdown, ?3, ?4) AS markdown,
                  length(markdown) AS total FROM items WHERE tenant_id = ?1 AND id = ?2"
        ),
        params![tenant_id, id, offset + 1, limit],
        |row| {
            let mut item = metadata(row)?;
            let total = row.get::<_, i64>("total")?;
            let end = offset + limit;
            item["markdown"] = json!(row.get::<_, String>("markdown")?);
            item["totalCharacters"] = json!(total);
            item["offset"] = json!(offset);
            item["nextOffset"] = json!((i64::from(end) < total).then_some(end));
            Ok(item)
        },
    )
    .optional()
}

pub fn create(conn: &mut Connection, tenant_id: &str, url: &Url) -> rusqlite::Result<String> {
    let tx = conn.transaction()?;
    let id: String = tx.query_row(
        "INSERT INTO items (tenant_id, id, url, title) VALUES (?1, random_uuid(), ?2, ?2) RETURNING id",
        params![tenant_id, url.as_str()],
        |row| row.get(0),
    )?;
    tx.execute(
        "INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) VALUES (?1, ?2, false)",
        params![tenant_id, id],
    )?;
    tx.commit()?;
    Ok(id)
}

pub fn patch(
    conn: &Connection,
    tenant_id: &str,
    id: &str,
    patch: ItemPatch<'_>,
    summary: bool,
) -> rusqlite::Result<Option<Value>> {
    let fields = Projection::reader(summary);
    let projection = fields.sql();
    update(
        conn,
        tenant_id,
        id,
        patch,
        &format!("{METADATA}, {projection}"),
        |row| projected_item(row, fields),
    )
}

fn update(
    conn: &Connection,
    tenant_id: &str,
    id: &str,
    patch: ItemPatch<'_>,
    returning: &str,
    row_value: impl FnOnce(&Row<'_>) -> rusqlite::Result<Value>,
) -> rusqlite::Result<Option<Value>> {
    let tags = patch.tags.map(|tags| json!(tags).to_string());
    conn.query_row(
        &format!(
            "UPDATE items SET location = COALESCE(?3, location), is_read = COALESCE(?4, is_read),
                    tags = COALESCE(?5, tags), progress = COALESCE(?6, progress)
                  WHERE tenant_id = ?1 AND id = ?2 RETURNING {returning}"
        ),
        params![
            tenant_id,
            id,
            patch.location,
            patch.is_read,
            tags,
            patch.progress
        ],
        row_value,
    )
    .optional()
}

pub fn patch_tags(
    conn: &mut Connection,
    tenant_id: &str,
    id: &str,
    patch: TagPatch<'_>,
) -> rusqlite::Result<TagPatchResult> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let previous: Option<String> = tx
        .query_row(
            "SELECT tags FROM items WHERE tenant_id = ?1 AND id = ?2",
            params![tenant_id, id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(previous) = previous else {
        return Ok(TagPatchResult::Missing);
    };
    let previous: Vec<String> =
        serde_json::from_str(&previous).map_err(|error| tag_error(error, 0))?;
    let mut seen = HashSet::new();
    let tags: Vec<_> = previous
        .iter()
        .map(String::as_str)
        .chain(patch.add)
        .filter(|tag| !patch.remove.contains(tag) && seen.insert(*tag))
        .collect();
    if tags.len() > 100 {
        return Ok(TagPatchResult::TooManyTags);
    }
    let patch = ItemPatch {
        location: patch.location,
        is_read: patch.is_read,
        tags: Some(tags.clone()),
        progress: None,
    };
    let item = update(
        &tx,
        tenant_id,
        id,
        patch,
        "id, location, is_read, tags, published_at",
        |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "location": row.get::<_, String>(1)?,
                "isRead": row.get::<_, bool>(2)?,
                "tags": tags,
                "publishedAt": timestamp(row.get(4)?),
            }))
        },
    )?;
    tx.commit()?;
    Ok(item.map_or(TagPatchResult::Missing, TagPatchResult::Updated))
}

pub fn delete(conn: &mut Connection, tenant_id: &str, id: &str) -> rusqlite::Result<bool> {
    let tx = conn.transaction()?;
    let kind: Option<String> = tx
        .query_row(
            "DELETE FROM items WHERE tenant_id = ?1 AND id = ?2 RETURNING kind",
            params![tenant_id, id],
            |row| row.get(0),
        )
        .optional()?;
    if matches!(kind.as_deref(), Some("pdf" | "epub")) {
        tx.execute(
            "INSERT INTO book_cleanup_jobs (tenant_id, item_id) VALUES (?1, ?2)",
            params![tenant_id, id],
        )?;
    }
    tx.commit()?;
    Ok(kind.is_some())
}

pub fn mark_all_read(
    conn: &Connection,
    tenant_id: &str,
    scope: MarkReadScope,
) -> rusqlite::Result<usize> {
    let prefix = "UPDATE items SET is_read = true WHERE tenant_id = ?1 AND NOT is_read AND ";
    match scope {
        MarkReadScope::Feed => conn.execute(&format!("{prefix}location = 'feed'"), [tenant_id]),
        MarkReadScope::Source(id) => conn.execute(
            &format!("{prefix}source_id = ?2 AND location <> 'archive'"),
            params![tenant_id, id],
        ),
    }
}

pub fn get(conn: &Connection, tenant_id: &str, id: &str) -> rusqlite::Result<Option<Value>> {
    conn.prepare_cached(&format!(
        "SELECT {METADATA}, {CONTENT}, {FULL_CONTENT}
                  FROM items WHERE tenant_id = ?1 AND id = ?2"
    ))?
    .query_row(params![tenant_id, id], detail_item)
    .optional()
}

pub fn full_content(
    conn: &mut Connection,
    tenant_id: &str,
    id: &str,
    browser_only: bool,
) -> rusqlite::Result<Option<Value>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let item = tx
        .query_row(
            &format!(
                "SELECT {METADATA}, {CONTENT}, {FULL_CONTENT}
               FROM items WHERE tenant_id = ?1 AND id = ?2 AND kind = 'rss'"
            ),
            params![tenant_id, id],
            detail_item,
        )
        .optional()?;
    let Some(mut item) = item.filter(|item| item["url"].as_str().and_then(article_url).is_some())
    else {
        return Ok(None);
    };
    let status = &item["fullContentStatus"];
    if status != "pending" && (browser_only || status != "ready") {
        tx.execute(
            "UPDATE items SET full_content_status = 'pending' WHERE tenant_id = ?1 AND id = ?2",
            params![tenant_id, id],
        )?;
        tx.execute(
            "INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) VALUES (?1, ?2, ?3)",
            params![tenant_id, id, browser_only],
        )?;
        item["fullContentStatus"] = json!("pending");
    }
    tx.commit()?;
    Ok(Some(item))
}

pub fn refetch(
    conn: &mut Connection,
    tenant_id: &str,
    id: &str,
) -> rusqlite::Result<Option<Value>> {
    let tx = conn.transaction()?;
    let item = tx
        .query_row(
            &format!(
                "UPDATE items SET status = 'pending'
              WHERE tenant_id = ?1 AND id = ?2 AND kind = 'web' RETURNING {METADATA}, {CONTENT}"
            ),
            params![tenant_id, id],
            |row| projected_item(row, Projection::Content),
        )
        .optional()?;
    if item.is_some() {
        tx.execute(
            "INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) VALUES (?1, ?2, true)
             ON CONFLICT (tenant_id, item_id) DO UPDATE SET browser_only = true,
               available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'),
               attempts = 0, lease_token = NULL, lease_until = NULL",
            params![tenant_id, id],
        )?;
    }
    tx.commit()?;
    Ok(item)
}

pub fn paste(
    conn: &mut Connection,
    tenant_id: &str,
    id: &str,
    text: &str,
) -> rusqlite::Result<Option<Value>> {
    static PARAGRAPH_BREAK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\n(?:[ \t]*\n)+").unwrap());
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let escaped = text
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let html = PARAGRAPH_BREAK
        .split(&escaped)
        .map(|paragraph| format!("<p>{}</p>", paragraph.replace('\n', "<br>")))
        .collect::<Vec<_>>()
        .join("\n");
    let mut markdown = String::with_capacity(text.len());
    for ch in text.chars() {
        if ch.is_ascii_punctuation() {
            markdown.push('\\');
        }
        markdown.push(ch);
    }

    let tx = conn.transaction()?;
    let item = tx
        .query_row(
            &format!(
                "UPDATE items SET status = 'ready', html = ?3, markdown = ?4
              WHERE tenant_id = ?1 AND id = ?2 AND kind = 'web' RETURNING {METADATA}, {CONTENT}"
            ),
            params![tenant_id, id, html, markdown],
            |row| projected_item(row, Projection::Content),
        )
        .optional()?;
    if item.is_some() {
        tx.execute(
            "DELETE FROM ingestion_jobs WHERE tenant_id = ?1 AND item_id = ?2",
            params![tenant_id, id],
        )?;
    }
    tx.commit()?;
    Ok(item)
}

fn detail_item(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut item = projected_item(row, Projection::Content)?;
    if item["kind"] == "rss" {
        item["fullHtml"] = json!(row.get::<_, String>("full_html")?);
        item["fullMarkdown"] = json!(row.get::<_, String>("full_markdown")?);
        item["fullContentStatus"] = json!(row.get::<_, Option<String>>("full_content_status")?);
    }
    Ok(item)
}

pub fn tags(
    conn: &Connection,
    tenant_id: &str,
    limit: i64,
    offset: u32,
) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT tag.value FROM items CROSS JOIN json_each(items.tags) AS tag
         WHERE tenant_id = ?1 ORDER BY tag.value LIMIT ?2 OFFSET ?3",
    )?;
    stmt.query_map(params![tenant_id, limit, offset], |row| {
        use rusqlite::types::ValueRef;
        Ok(match row.get_ref(0)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(value) => json!(value),
            ValueRef::Real(value) => json!(value),
            ValueRef::Text(_) => json!(row.get::<_, String>(0)?),
            ValueRef::Blob(_) => return Err(rusqlite::Error::InvalidQuery),
        })
    })?
    .collect()
}

fn tag_error(error: serde_json::Error, column: usize) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(column, rusqlite::types::Type::Text, Box::new(error))
}

fn metadata(row: &Row<'_>) -> rusqlite::Result<Value> {
    let tags: Value = serde_json::from_str(&row.get::<_, String>("tags")?)
        .map_err(|error| tag_error(error, 8))?;
    Ok(json!({
        "id": row.get::<_, String>("id")?,
        "kind": row.get::<_, String>("kind")?,
        "sourceId": row.get::<_, Option<String>>("source_id")?,
        "url": row.get::<_, String>("url")?,
        "title": row.get::<_, String>("title")?,
        "publishedAt": timestamp(row.get("published_at")?),
        "location": row.get::<_, String>("location")?,
        "isRead": row.get::<_, bool>("is_read")?,
        "tags": tags,
        "progress": row.get::<_, f64>("progress")?,
        "status": row.get::<_, String>("status")?,
    }))
}

fn add_content(item: &mut Value, row: &Row<'_>) -> rusqlite::Result<()> {
    item["html"] = json!(row.get::<_, String>("html")?);
    item["markdown"] = json!(row.get::<_, String>("markdown")?);
    Ok(())
}

fn projected_item(row: &Row<'_>, projection: Projection) -> rusqlite::Result<Value> {
    let mut item = metadata(row)?;
    match projection {
        Projection::Content => add_content(&mut item, row)?,
        Projection::ReaderSummary => {
            item["createdAt"] = json!(timestamp(row.get("created_at")?));
            let preview: String = row.get("preview")?;
            item["preview"] = json!(trim_preview(&preview));
        }
        Projection::McpSummary => item["excerpt"] = json!(row.get::<_, String>("excerpt")?),
    }
    Ok(item)
}

pub fn timestamp(value: Option<String>) -> Option<String> {
    let date = OffsetDateTime::parse(&value?, &Rfc3339).ok()?.to_utc();
    let (year, month, day) = date.to_calendar_date();
    let (hour, minute, second, millis) = date.as_hms_milli();
    Some(format!(
        "{year:04}-{:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z",
        u8::from(month)
    ))
}

fn trim_preview(preview: &str) -> &str {
    let Some((extra, _)) = preview.char_indices().nth(PREVIEW_LIMIT) else {
        return preview;
    };
    let end = preview
        .grapheme_indices(true)
        .take_while(|(start, _)| *start <= extra)
        .last()
        .map_or(0, |(start, _)| start);
    &preview[..end]
}
