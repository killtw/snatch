use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

const MAX_ATTEMPTS: i64 = 4;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Lease {
    pub tenant_id: String,
    pub id: String,
    lease_token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Claim {
    #[serde(flatten)]
    pub lease: Lease,
    can_send: bool,
}

pub struct Delivery {
    pub target_id: String,
    pub url: String,
    pub ciphertext: String,
    pub event: String,
    pub body: String,
}

impl Claim {
    pub fn delivery(&self, conn: &Connection) -> rusqlite::Result<Option<Delivery>> {
        if !self.can_send {
            return Ok(None);
        }
        let lease = &self.lease;
        conn.query_row(
            "SELECT t.id, t.url, t.signing_secret, d.event, CAST(d.payload AS TEXT)
             FROM outbound_deliveries d
             JOIN outbound_targets t ON t.tenant_id = d.tenant_id AND t.id = d.target_id
             WHERE d.tenant_id = ?1 AND d.id = ?2 AND d.lease_token = ?3
               AND d.lease_until > strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')
               AND t.enabled AND t.deleted_at IS NULL",
            params![lease.tenant_id, lease.id, lease.lease_token],
            |row| {
                Ok(Delivery {
                    target_id: row.get(0)?,
                    url: row.get(1)?,
                    ciphertext: row.get(2)?,
                    event: row.get(3)?,
                    body: row.get(4)?,
                })
            },
        )
        .optional()
    }
}

pub fn claim(conn: &mut Connection) -> rusqlite::Result<Option<Claim>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let candidate = tx
        .query_row(
            "SELECT tenant_id, id, attempts FROM outbound_deliveries
             WHERE status = 'pending' AND available_at <= strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')
               AND (lease_until IS NULL OR lease_until <= strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))
             ORDER BY available_at, tenant_id, id LIMIT 1",
            [],
            |row| {
                Ok((
                    Lease {
                        tenant_id: row.get(0)?,
                        id: row.get(1)?,
                        lease_token: Uuid::new_v4().to_string(),
                    },
                    row.get::<_, i64>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((lease, attempts)) = candidate else {
        return Ok(None);
    };
    tx.execute(
        "UPDATE outbound_deliveries SET lease_token = ?3,
           lease_until = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', '+90 seconds'), attempts = ?4
         WHERE tenant_id = ?1 AND id = ?2",
        params![
            lease.tenant_id,
            lease.id,
            lease.lease_token,
            (attempts + 1).min(MAX_ATTEMPTS)
        ],
    )?;
    tx.commit()?;
    Ok(Some(Claim {
        lease,
        can_send: attempts < MAX_ATTEMPTS,
    }))
}

pub fn finish(conn: &Connection, lease: &Lease, delivered: bool) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE outbound_deliveries SET lease_token = NULL, lease_until = NULL,
           status = CASE WHEN ?4 THEN 'delivered' WHEN attempts >= ?5 THEN 'failed' ELSE 'pending' END,
           available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now',
             (CASE WHEN NOT ?4 AND attempts < ?5 THEN 1 << attempts ELSE 0 END) || ' seconds')
         WHERE tenant_id = ?1 AND id = ?2 AND lease_token = ?3",
        params![lease.tenant_id, lease.id, lease.lease_token, delivered, MAX_ATTEMPTS],
    )?;
    Ok(())
}
