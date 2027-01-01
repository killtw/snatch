use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

const MAX_ATTEMPTS: i64 = 3;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Claim {
    pub tenant_id: String,
    pub item_id: String,
    pub kind: String,
    pub url: String,
    pub browser_only: bool,
    pub token: String,
    attempts: i64,
}

impl Claim {
    pub fn should_fetch(&self) -> bool {
        self.attempts <= MAX_ATTEMPTS
    }
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum FetchResult {
    Ready {
        title: String,
        html: String,
        markdown: String,
    },
    Blocked {
        title: String,
    },
}

pub fn claim(conn: &mut Connection, lease_ms: u64) -> rusqlite::Result<Option<Claim>> {
    claim_due(conn, lease_ms, false)
}

pub fn claim_static(conn: &mut Connection, lease_ms: u64) -> rusqlite::Result<Option<Claim>> {
    claim_due(conn, lease_ms, true)
}

fn claim_due(
    conn: &mut Connection,
    lease_ms: u64,
    static_only: bool,
) -> rusqlite::Result<Option<Claim>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let job = tx
        .query_row(
            "SELECT j.tenant_id, j.item_id, i.kind, i.url, j.browser_only, j.attempts + 1
         FROM ingestion_jobs j JOIN items i ON i.tenant_id = j.tenant_id AND i.id = j.item_id
         WHERE j.available_at <= strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')
           AND (j.lease_until IS NULL OR j.lease_until <= strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))
           AND (NOT ?1 OR j.browser_only = 0)
         ORDER BY j.available_at, j.tenant_id, j.item_id LIMIT 1",
            [static_only],
            |row| {
                Ok(Claim {
                    tenant_id: row.get(0)?,
                    item_id: row.get(1)?,
                    kind: row.get(2)?,
                    url: row.get(3)?,
                    browser_only: row.get(4)?,
                    token: Uuid::new_v4().to_string(),
                    attempts: row.get(5)?,
                })
            },
        )
        .optional()?;
    if let Some(job) = &job {
        let lease = format!("{}.{:03} seconds", lease_ms / 1000, lease_ms % 1000);
        tx.execute(
            "UPDATE ingestion_jobs SET lease_token = ?3,
               lease_until = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', ?4), attempts = ?5
             WHERE tenant_id = ?1 AND item_id = ?2",
            params![job.tenant_id, job.item_id, job.token, lease, job.attempts],
        )?;
    }
    tx.commit()?;
    Ok(job)
}

pub fn hand_off_to_browser(conn: &Connection, job: &Claim) -> rusqlite::Result<bool> {
    let changed = conn.execute(
        "UPDATE ingestion_jobs SET browser_only = 1, attempts = attempts - 1,
           lease_token = NULL, lease_until = NULL
         WHERE tenant_id = ?1 AND item_id = ?2 AND lease_token = ?3 AND browser_only = 0
           AND lease_until > strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')",
        params![job.tenant_id, job.item_id, job.token],
    )?;
    Ok(changed == 1)
}

pub fn finish(
    conn: &mut Connection,
    job: &Claim,
    result: Option<FetchResult>,
) -> rusqlite::Result<()> {
    if result.is_none() && job.attempts < MAX_ATTEMPTS {
        let backoff = format!("{} seconds", 2_f64.powf(job.attempts as f64));
        conn.execute(
            "UPDATE ingestion_jobs SET lease_token = NULL, lease_until = NULL,
               available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', ?4)
             WHERE tenant_id = ?1 AND item_id = ?2 AND lease_token = ?3
               AND lease_until > strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')",
            params![job.tenant_id, job.item_id, job.token, backoff],
        )?;
        return Ok(());
    }

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let removed = tx.execute(
        "DELETE FROM ingestion_jobs WHERE tenant_id = ?1 AND item_id = ?2 AND lease_token = ?3
           AND lease_until > strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')",
        params![job.tenant_id, job.item_id, job.token],
    )?;
    if removed == 0 {
        return tx.commit();
    }
    let (status, title, html, markdown) = match result {
        Some(FetchResult::Ready {
            title,
            html,
            markdown,
        }) => ("ready", Some(title), Some(html), Some(markdown)),
        Some(FetchResult::Blocked { title }) => ("blocked", Some(title), None, None),
        None => ("blocked", None, None, None),
    };
    if job.kind == "rss" {
        tx.execute(
            "UPDATE items SET full_content_status = ?3, full_html = COALESCE(?4, full_html),
               full_markdown = COALESCE(?5, full_markdown) WHERE tenant_id = ?1 AND id = ?2",
            params![job.tenant_id, job.item_id, status, html, markdown],
        )?;
    } else {
        tx.execute(
            "UPDATE items SET status = ?3, title = COALESCE(?4, title),
               html = COALESCE(?5, html), markdown = COALESCE(?6, markdown)
             WHERE tenant_id = ?1 AND id = ?2",
            params![
                job.tenant_id,
                job.item_id,
                status,
                title.filter(|title| !title.is_empty()),
                html,
                markdown
            ],
        )?;
    }
    tx.commit()
}
