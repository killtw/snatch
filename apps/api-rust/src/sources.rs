use rusqlite::{Connection, OptionalExtension, Row, params};
use serde_json::{Value, json};

use crate::items::filter_text;

const FIELDS: &str = "id, kind, address, title, auto_inbox, fetch_full_content";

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
    conn.prepare(&format!(
        "SELECT {FIELDS} FROM sources WHERE tenant_id = ?1 ORDER BY lower(title), id"
    ))?
    .query_map([tenant_id], source_row)?
    .collect()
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
        "title": row.get::<_, String>(3)?,
        "autoInbox": row.get::<_, bool>(4)?,
        "fetchFullContent": row.get::<_, bool>(5)?,
    }))
}
