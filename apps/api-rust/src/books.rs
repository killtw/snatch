use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

pub struct Book {
    id: String,
    kind: String,
    title: String,
    filename: String,
    author: Option<String>,
    page: Option<i64>,
    cfi: Option<String>,
    page_count: Option<i64>,
    has_cover: bool,
}

impl Book {
    pub fn into_json(self) -> Value {
        json!({
            "id": self.id, "kind": self.kind, "title": self.title, "filename": self.filename,
            "author": self.author, "page": self.page, "cfi": self.cfi,
            "pageCount": self.page_count, "hasCover": self.has_cover,
        })
    }
}

pub enum Progress {
    Page(u32),
    Cfi(String),
}

impl Progress {
    pub fn parse(value: Value) -> Option<Self> {
        let object = value.as_object()?;
        if object.len() != 1 {
            return None;
        }
        if let Some(page) = object.get("page").and_then(Value::as_f64)
            && (1.0..=100_000.0).contains(&page)
            && page.fract() == 0.0
        {
            return Some(Self::Page(page as u32));
        }
        let cfi = object.get("cfi")?.as_str()?;
        let position = cfi.strip_prefix("epubcfi(")?.strip_suffix(')')?;
        (!position.is_empty() && cfi.chars().count() <= 2048 && !cfi.chars().any(char::is_control))
            .then(|| Self::Cfi(cfi.to_owned()))
    }
}

pub enum ProgressUpdate {
    Saved(Value),
    Missing,
    Mismatch,
}

pub fn get(conn: &Connection, tenant_id: &str, id: &str) -> rusqlite::Result<Option<Book>> {
    conn.query_row(
        "SELECT i.id, i.kind, i.title, b.filename, b.author, b.page, b.cfi, b.page_count,
                b.cover_type IS NOT NULL
           FROM ebooks b JOIN items i ON i.tenant_id = b.tenant_id AND i.id = b.item_id
          WHERE b.tenant_id = ?1 AND b.item_id = ?2",
        params![tenant_id, id],
        |row| {
            Ok(Book {
                id: row.get(0)?,
                kind: row.get(1)?,
                title: row.get(2)?,
                filename: row.get(3)?,
                author: row.get(4)?,
                page: row.get(5)?,
                cfi: row.get(6)?,
                page_count: row.get(7)?,
                has_cover: row.get(8)?,
            })
        },
    )
    .optional()
}

pub fn save_progress(
    conn: &mut Connection,
    tenant_id: &str,
    id: &str,
    progress: Progress,
) -> rusqlite::Result<ProgressUpdate> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(book) = get(&tx, tenant_id, id)? else {
        return Ok(ProgressUpdate::Missing);
    };
    let (page, cfi) = match (progress, book.kind.as_str(), book.page_count) {
        (Progress::Page(page), "pdf", Some(page_count)) if i64::from(page) <= page_count => {
            tx.execute(
                "UPDATE items SET progress = ?3 WHERE tenant_id = ?1 AND id = ?2",
                params![tenant_id, id, f64::from(page) / page_count as f64],
            )?;
            (Some(page), None)
        }
        (Progress::Cfi(cfi), "epub", _) => (None, Some(cfi)),
        _ => return Ok(ProgressUpdate::Mismatch),
    };
    tx.execute(
        "UPDATE ebooks SET page = ?3, cfi = ?4 WHERE tenant_id = ?1 AND item_id = ?2",
        params![tenant_id, id, page, cfi],
    )?;
    tx.commit()?;
    Ok(ProgressUpdate::Saved(json!({ "page": page, "cfi": cfi })))
}
