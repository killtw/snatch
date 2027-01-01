use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};

const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Lease {
    pub tenant_id: String,
    pub id: String,
    token: String,
}

pub fn claim(conn: &mut Connection) -> rusqlite::Result<Option<Lease>> {
    let due = format!("available_at <= {NOW} AND (lease_until IS NULL OR lease_until <= {NOW})");
    let has_due = conn.query_row(
        &format!("SELECT EXISTS (SELECT 1 FROM book_cleanup_jobs WHERE {due})"),
        [],
        |row| row.get::<_, bool>(0),
    )?;
    if !has_due {
        return Ok(None);
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let job = tx
        .query_row(
            &format!(
                "UPDATE book_cleanup_jobs SET lease_token = random_uuid(),
                    lease_until = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', '+90 seconds')
                 WHERE (tenant_id, item_id) = (SELECT tenant_id, item_id FROM book_cleanup_jobs
                    WHERE {due}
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

pub fn finish(conn: &Connection, lease: &Lease, removed: bool) -> rusqlite::Result<bool> {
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
