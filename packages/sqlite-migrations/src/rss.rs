use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use uuid::Uuid;

pub struct PollKey {
    tenant_id: String,
    source_id: String,
}

pub struct Claim {
    pub address: String,
    pub needs_title: i64,
    pub validator_url: Option<String>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub token: String,
}

pub struct PollResult {
    pub validator_url: Option<String>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub title: Option<String>,
    pub entries: Vec<Entry>,
}

#[derive(Serialize)]
pub struct Entry {
    pub external_id: String,
    pub url: String,
    pub title: String,
    pub html: String,
    pub markdown: String,
    pub published_at: Option<String>,
}

pub fn next_due(conn: &Connection) -> rusqlite::Result<Option<PollKey>> {
    conn.query_row(
        "SELECT p.tenant_id, p.source_id
         FROM rss_polls p JOIN sources s ON s.tenant_id = p.tenant_id AND s.id = p.source_id
         WHERE s.kind = 'rss' AND p.available_at <= strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')
           AND (p.lease_until IS NULL OR p.lease_until <= strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))
         ORDER BY p.available_at, p.tenant_id, p.source_id LIMIT 1",
        [],
        |row| {
            Ok(PollKey {
                tenant_id: row.get(0)?,
                source_id: row.get(1)?,
            })
        },
    )
    .optional()
}

pub fn claim(conn: &mut Connection, key: &PollKey) -> rusqlite::Result<Option<Claim>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let poll = tx
        .query_row(
            "SELECT s.address, s.title = s.address AND NOT s.title_is_custom,
                    p.validator_url, p.etag, p.last_modified
             FROM rss_polls p JOIN sources s ON s.tenant_id = p.tenant_id AND s.id = p.source_id
             WHERE p.tenant_id = ?1 AND p.source_id = ?2 AND s.kind = 'rss'
               AND p.available_at <= strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')
               AND (p.lease_until IS NULL OR p.lease_until <= strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))",
            params![key.tenant_id, key.source_id],
            |row| {
                Ok(Claim {
                    address: row.get(0)?,
                    needs_title: row.get(1)?,
                    validator_url: row.get(2)?,
                    etag: row.get(3)?,
                    last_modified: row.get(4)?,
                    token: Uuid::new_v4().to_string(),
                })
            },
        )
        .optional()?;
    if let Some(poll) = &poll {
        tx.execute(
            "UPDATE rss_polls SET lease_token = ?3,
               lease_until = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', '+90 seconds')
             WHERE tenant_id = ?1 AND source_id = ?2",
            params![key.tenant_id, key.source_id, poll.token],
        )?;
    }
    tx.commit()?;
    Ok(poll)
}

pub fn finish(
    conn: &mut Connection,
    key: &PollKey,
    token: &str,
    result: Option<PollResult>,
) -> Result<(), Box<dyn std::error::Error>> {
    let Some(result) = result else {
        conn.execute(
            "UPDATE rss_polls SET lease_token = NULL, lease_until = NULL, failures = min(failures + 1, 12),
               available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', min(60 * (1 << failures), 21600) || ' seconds')
             WHERE tenant_id = ?1 AND source_id = ?2 AND lease_token = ?3
               AND lease_until > strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')",
            params![key.tenant_id, key.source_id, token],
        )?;
        return Ok(());
    };
    let entries = serde_json::to_string(&result.entries)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let updated = tx.execute(
        "UPDATE rss_polls SET lease_token = NULL, lease_until = NULL, failures = 0,
           available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', '+30 minutes'),
           validator_url = ?4, etag = ?5, last_modified = ?6
         WHERE tenant_id = ?1 AND source_id = ?2 AND lease_token = ?3
           AND lease_until > strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')",
        params![
            key.tenant_id,
            key.source_id,
            token,
            result.validator_url,
            result.etag,
            result.last_modified
        ],
    )?;
    if updated == 0 {
        return Ok(());
    }
    if let Some(title) = result.title.filter(|title| !title.is_empty()) {
        tx.execute(
            "UPDATE sources SET title = ?3
             WHERE tenant_id = ?1 AND id = ?2 AND title = address AND NOT title_is_custom",
            params![key.tenant_id, key.source_id, title],
        )?;
    }
    if !result.entries.is_empty() {
        let queued = {
            let mut insert = tx.prepare(
                "INSERT INTO items (tenant_id, id, kind, source_id, external_id, url, title, location,
                                    status, html, markdown, published_at, full_content_status)
                 SELECT s.tenant_id, random_uuid(), 'rss', s.id, value ->> 'external_id', value ->> 'url', value ->> 'title',
                   CASE WHEN s.auto_inbox THEN 'inbox' ELSE 'feed' END, 'ready',
                   value ->> 'html', value ->> 'markdown', value ->> 'published_at',
                   CASE WHEN s.fetch_full_content AND value ->> 'url' <> '' THEN 'pending' END
                 FROM sources s CROSS JOIN json_each(?3) WHERE s.tenant_id = ?1 AND s.id = ?2
                 ON CONFLICT (tenant_id, source_id, external_id) DO NOTHING
                 RETURNING id, full_content_status IS 'pending'",
            )?;
            let mut added = insert.query(params![key.tenant_id, key.source_id, entries])?;
            let mut queued: Vec<String> = Vec::new();
            while let Some(row) = added.next()? {
                if row.get::<_, bool>(1)? {
                    queued.push(row.get(0)?);
                }
            }
            queued
        };
        if !queued.is_empty() {
            tx.execute(
                "INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) SELECT ?1, value, false FROM json_each(?2)",
                params![key.tenant_id, serde_json::to_string(&queued)?],
            )?;
        }
        tx.execute(
            "UPDATE items SET published_at = input.value ->> 'published_at' FROM json_each(?3) AS input
             WHERE items.tenant_id = ?1 AND items.source_id = ?2 AND items.external_id = input.value ->> 'external_id'
               AND items.published_at IS NULL AND input.value ->> 'published_at' IS NOT NULL",
            params![key.tenant_id, key.source_id, entries],
        )?;
    }
    tx.commit()?;
    Ok(())
}

#[test]
fn repeated_poll_backfills_publication_without_duplicating_items_or_jobs() {
    let mut db = crate::open_database(std::path::Path::new(":memory:")).unwrap();
    db.execute_batch(include_str!("../migrations/001_baseline.sql"))
        .unwrap();
    db.execute_batch(
        "INSERT INTO tenants VALUES ('reader');
         INSERT INTO sources (tenant_id, id, kind, address, title, fetch_full_content)
         VALUES ('reader', 'feed', 'rss', 'https://example.test/feed', 'Feed', 1);
         INSERT INTO rss_polls (tenant_id, source_id) VALUES ('reader', 'feed');",
    )
    .unwrap();
    let published = "2026-01-01T00:00:00Z";
    for date in [None, Some(published)] {
        db.execute("UPDATE rss_polls SET available_at = '2000-01-01'", [])
            .unwrap();
        let key = next_due(&db).unwrap().unwrap();
        let lease = claim(&mut db, &key).unwrap().unwrap();
        let result = PollResult {
            validator_url: None,
            etag: None,
            last_modified: None,
            title: None,
            entries: vec![Entry {
                external_id: "story".into(),
                url: "https://example.test/story".into(),
                title: "Story".into(),
                html: "<p>Story</p>".into(),
                markdown: "Story".into(),
                published_at: date.map(String::from),
            }],
        };
        finish(&mut db, &key, &lease.token, Some(result)).unwrap();
        let (count, id, timestamp, jobs): (i64, String, Option<String>, i64) = db
            .query_row(
                "SELECT count(*), external_id, published_at, (SELECT count(*) FROM ingestion_jobs) FROM items",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(
            (count, id.as_str(), timestamp.as_deref(), jobs),
            (1, "story", date, 1)
        );
    }
}
