use std::{error::Error, io, path::PathBuf, process::ExitCode};

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use snatch_sqlite_migrations::open_database;
use uuid::Uuid;

const MAX_ATTEMPTS: i64 = 3;
const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Lease {
    tenant_id: String,
    item_id: String,
    token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Claim {
    #[serde(flatten)]
    lease: Lease,
    kind: String,
    page_count: Option<i64>,
    byte_length: i64,
    should_extract: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Output {
    title: Option<String>,
    author: Option<String>,
    text: String,
    cover_type: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Claim,
    Finish {
        lease: Lease,
        result: Option<Output>,
    },
}

fn claim(conn: &mut Connection) -> rusqlite::Result<Option<Claim>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let candidate = tx
        .query_row(
            &format!(
                "SELECT j.tenant_id, j.item_id, i.kind, b.page_count, b.byte_length, j.attempts + 1
             FROM ebook_jobs j
             JOIN ebooks b ON b.tenant_id = j.tenant_id AND b.item_id = j.item_id
             JOIN items i ON i.tenant_id = j.tenant_id AND i.id = j.item_id
             WHERE j.available_at <= {NOW} AND (j.lease_until IS NULL OR j.lease_until <= {NOW})
             ORDER BY j.available_at, j.tenant_id, j.item_id LIMIT 1"
            ),
            [],
            |row| {
                let attempts: i64 = row.get(5)?;
                Ok((
                    Claim {
                        lease: Lease {
                            tenant_id: row.get(0)?,
                            item_id: row.get(1)?,
                            token: Uuid::new_v4().to_string(),
                        },
                        kind: row.get(2)?,
                        page_count: row.get(3)?,
                        byte_length: row.get(4)?,
                        should_extract: attempts <= MAX_ATTEMPTS,
                    },
                    attempts,
                ))
            },
        )
        .optional()?;
    let Some((job, attempts)) = candidate else {
        return Ok(None);
    };
    tx.execute(
        "UPDATE ebook_jobs SET lease_token = ?3,
            lease_until = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', '+90 seconds'), attempts = ?4
         WHERE tenant_id = ?1 AND item_id = ?2",
        params![
            job.lease.tenant_id,
            job.lease.item_id,
            job.lease.token,
            attempts
        ],
    )?;
    tx.commit()?;
    Ok(Some(job))
}

fn finish(conn: &mut Connection, lease: &Lease, result: Option<Output>) -> rusqlite::Result<bool> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Lease {
        tenant_id,
        item_id,
        token,
    } = lease;
    let active =
        format!("tenant_id = ?1 AND item_id = ?2 AND lease_token = ?3 AND lease_until > {NOW}");
    if result.is_none() {
        let retried = tx.execute(
            &format!(
                "UPDATE ebook_jobs SET lease_token = NULL, lease_until = NULL,
                    available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', (1 << attempts) || ' seconds')
                 WHERE {active} AND attempts < ?4"
            ),
            params![tenant_id, item_id, token, MAX_ATTEMPTS],
        )?;
        if retried > 0 {
            tx.commit()?;
            return Ok(true);
        }
    }
    let removed = tx.execute(
        &format!("DELETE FROM ebook_jobs WHERE {active}"),
        [tenant_id, item_id, token],
    )?;
    if removed == 0 {
        return Ok(false);
    }
    let (status, title, author, text, cover_type) = match result {
        Some(output) => (
            "ready",
            output.title,
            output.author,
            Some(output.text),
            output.cover_type,
        ),
        None => ("blocked", None, None, None, None),
    };
    let cover_key = cover_type.as_ref().map(|_| token);
    tx.execute(
        "UPDATE ebooks SET author = ?3, cover_type = ?4, cover_key = ?5 WHERE tenant_id = ?1 AND item_id = ?2",
        params![tenant_id, item_id, author, cover_type, cover_key],
    )?;
    tx.execute(
        "UPDATE items SET status = ?3, title = COALESCE(?4, title), markdown = COALESCE(?5, markdown)
         WHERE tenant_id = ?1 AND id = ?2",
        params![tenant_id, item_id, status, title, text],
    )?;
    tx.commit()?;
    Ok(true)
}

fn run() -> Result<(), Box<dyn Error>> {
    let path = PathBuf::from(std::env::args_os().nth(1).ok_or("Missing SQLite path")?);
    let request = serde_json::from_reader(io::stdin().lock())?;
    let mut conn = open_database(&path)?;
    let stdout = io::stdout().lock();
    match request {
        Request::Claim => serde_json::to_writer(stdout, &claim(&mut conn)?)?,
        Request::Finish { lease, result } => {
            serde_json::to_writer(stdout, &finish(&mut conn, &lease, result)?)?
        }
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("{err}");
            ExitCode::FAILURE
        }
    }
}
