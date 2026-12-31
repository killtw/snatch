use std::{error::Error, io, path::PathBuf, process::ExitCode};

use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use snatch_sqlite_migrations::open_database;

const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Lease {
    tenant_id: String,
    id: String,
    token: String,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Claim,
    Finish { lease: Lease, removed: bool },
}

fn claim(conn: &mut Connection) -> rusqlite::Result<Option<Lease>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let job = tx
        .query_row(
            &format!(
                "UPDATE book_cleanup_jobs SET lease_token = random_uuid(),
                    lease_until = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', '+90 seconds')
                 WHERE (tenant_id, item_id) = (SELECT tenant_id, item_id FROM book_cleanup_jobs
                    WHERE available_at <= {NOW} AND (lease_until IS NULL OR lease_until <= {NOW})
                    ORDER BY available_at, tenant_id, item_id LIMIT 1)
                 RETURNING tenant_id, item_id, lease_token"
            ),
            [],
            |row| {
                Ok(Lease {
                    tenant_id: row.get(0)?,
                    id: row.get(1)?,
                    token: row.get(2)?,
                })
            },
        )
        .optional()?;
    tx.commit()?;
    Ok(job)
}

fn finish(conn: &Connection, lease: &Lease, removed: bool) -> rusqlite::Result<bool> {
    let active =
        format!("tenant_id = ?1 AND item_id = ?2 AND lease_token = ?3 AND lease_until > {NOW}");
    let sql = if removed {
        format!("DELETE FROM book_cleanup_jobs WHERE {active}")
    } else {
        format!(
            "UPDATE book_cleanup_jobs SET lease_token = NULL, lease_until = NULL,
                available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', '+1 minute')
             WHERE {active}"
        )
    };
    Ok(conn.execute(&sql, [&lease.tenant_id, &lease.id, &lease.token])? > 0)
}

fn run() -> Result<(), Box<dyn Error>> {
    let path = PathBuf::from(std::env::args_os().nth(1).ok_or("Missing SQLite path")?);
    let request = serde_json::from_reader(io::stdin().lock())?;
    let mut conn = open_database(&path)?;
    let stdout = io::stdout().lock();
    match request {
        Request::Claim => serde_json::to_writer(stdout, &claim(&mut conn)?)?,
        Request::Finish { lease, removed } => {
            serde_json::to_writer(stdout, &finish(&conn, &lease, removed)?)?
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
