use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub const MAX_ATTEMPTS: i64 = 3;
const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')";
const LEASE: &str =
    "tenant_id = ?1 AND item_id = ?2 AND kind = ?3 AND lease_token = ?4 AND automatic";
const REVISION: &str = "EXISTS (SELECT 1 FROM ai_configs WHERE tenant_id = ?1 AND revision = ?5)";

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Summary,
    Tags,
}

impl Kind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Summary => "summary",
            Self::Tags => "tags",
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Lease {
    pub tenant_id: String,
    pub item_id: String,
    pub kind: Kind,
    pub token: String,
}

impl Lease {
    fn params(&self) -> [&str; 4] {
        [
            &self.tenant_id,
            &self.item_id,
            self.kind.as_str(),
            &self.token,
        ]
    }
}

#[derive(Serialize)]
pub struct Claim {
    #[serde(flatten)]
    pub lease: Lease,
    pub automatic: bool,
    pub attempts: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Output {
    Summary(String),
    Tags(Vec<String>),
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Disposition {
    Drop,
    Retry,
    Superseded,
}

pub fn claim(conn: &Connection) -> rusqlite::Result<Option<Claim>> {
    let token = Uuid::new_v4().to_string();
    conn.query_row(
        &format!(
            "UPDATE ai_jobs SET lease_token = ?1,
                lease_until = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', '+90 seconds'),
                attempts = attempts + 1
             WHERE (tenant_id, item_id, kind) = (
                SELECT tenant_id, item_id, kind FROM ai_jobs
                WHERE automatic AND available_at <= {NOW}
                  AND (lease_until IS NULL OR lease_until <= {NOW})
                ORDER BY available_at, tenant_id, item_id, kind LIMIT 1
             ) RETURNING tenant_id, item_id, kind, automatic, attempts"
        ),
        [&token],
        |row| {
            let kind = match row.get_ref(2)?.as_str()? {
                "summary" => Kind::Summary,
                "tags" => Kind::Tags,
                _ => return Err(rusqlite::Error::InvalidQuery),
            };
            Ok(Claim {
                lease: Lease {
                    tenant_id: row.get(0)?,
                    item_id: row.get(1)?,
                    kind,
                    token: token.clone(),
                },
                automatic: row.get(3)?,
                attempts: row.get(4)?,
            })
        },
    )
    .optional()
}

pub fn complete(
    conn: &mut Connection,
    lease: &Lease,
    revision: &str,
    output: Output,
) -> rusqlite::Result<bool> {
    let (column, value) = match (&lease.kind, output) {
        (Kind::Summary, Output::Summary(summary)) => ("summary", summary),
        (Kind::Tags, Output::Tags(tags)) => ("suggested_tags", serde_json::json!(tags).to_string()),
        _ => return Ok(false),
    };
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let [tenant_id, item_id, kind, token] = lease.params();
    let deleted = tx.execute(
        &format!("DELETE FROM ai_jobs WHERE {LEASE} AND lease_until > {NOW} AND {REVISION}"),
        params![tenant_id, item_id, kind, token, revision],
    )?;
    if deleted == 0 {
        return Ok(false);
    }
    tx.execute(
        &format!(
            "INSERT INTO ai_item_results (tenant_id, item_id, {column}) VALUES (?1, ?2, ?3)
             ON CONFLICT (tenant_id, item_id) DO UPDATE SET {column} = excluded.{column}"
        ),
        params![tenant_id, item_id, value],
    )?;
    tx.commit()?;
    Ok(true)
}

pub fn is_current(conn: &Connection, lease: &Lease, revision: &str) -> rusqlite::Result<bool> {
    let [tenant_id, item_id, kind, token] = lease.params();
    conn.query_row(
        &format!("SELECT EXISTS (SELECT 1 FROM ai_jobs WHERE {LEASE} AND lease_until > {NOW} AND {REVISION})"),
        params![tenant_id, item_id, kind, token, revision],
        |row| row.get(0),
    )
}

pub fn discard(
    conn: &mut Connection,
    lease: &Lease,
    disposition: Disposition,
) -> rusqlite::Result<()> {
    if matches!(disposition, Disposition::Drop) {
        conn.execute(
            &format!("DELETE FROM ai_jobs WHERE {LEASE}"),
            lease.params(),
        )?;
        return Ok(());
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let [tenant_id, item_id, kind, token] = lease.params();
    let rescheduled = tx.execute(
        &format!(
            "UPDATE ai_jobs SET lease_token = NULL, lease_until = NULL,
                available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now',
                    (CASE WHEN ?5 THEN 0 ELSE 1 << attempts END) || ' seconds'),
                attempts = CASE WHEN ?5 THEN 0 ELSE attempts END
             WHERE {LEASE} AND (?5 OR attempts < ?6)"
        ),
        params![
            tenant_id,
            item_id,
            kind,
            token,
            matches!(disposition, Disposition::Superseded),
            MAX_ATTEMPTS
        ],
    )?;
    if rescheduled == 0 {
        tx.execute(
            &format!("DELETE FROM ai_jobs WHERE {LEASE}"),
            lease.params(),
        )?;
    }
    tx.commit()
}
