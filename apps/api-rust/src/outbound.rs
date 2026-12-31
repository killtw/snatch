use std::{
    sync::mpsc::{Receiver, RecvTimeoutError},
    time::Duration,
};

use axum::http::{HeaderMap, HeaderValue, header};
use data_encoding::{BASE64URL_NOPAD, HEXLOWER};
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde_json::{Value, json};
use snatch_sqlite_migrations::outbound::{self as queue, Delivery, Lease};
use time::OffsetDateTime;
use tokio::runtime::Handle;

use crate::feed_fetch;
use crate::items::{timestamp, trim_text};
use crate::secrets::{self, SecretError};

const TARGET_FIELDS: &str = "id, url, enabled, events, location, source_type, tag";

pub struct TargetChanges {
    pub url: Option<String>,
    enabled: Option<bool>,
    events: Option<String>,
    location: Option<Option<String>>,
    source_type: Option<Option<String>>,
    tag: Option<Option<String>>,
}

impl TargetChanges {
    pub fn parse(input: &Value) -> Option<Self> {
        let object = input.as_object()?;
        let mut changes = Self {
            url: None,
            enabled: None,
            events: None,
            location: None,
            source_type: None,
            tag: None,
        };
        if object.is_empty() {
            return None;
        }
        for (key, value) in object {
            match key.as_str() {
                "url" => changes.url = Some(bounded_text(value, 8192)?.to_owned()),
                "enabled" => changes.enabled = Some(value.as_bool()?),
                "events" => changes.events = Some(events(value)?),
                "location" => {
                    changes.location = Some(nullable(value, |s| {
                        s.as_str()
                            .filter(|s| matches!(*s, "inbox" | "later" | "archive" | "feed"))
                    })?);
                }
                "sourceType" => {
                    changes.source_type = Some(nullable(value, |s| {
                        s.as_str()
                            .filter(|s| matches!(*s, "web" | "rss" | "email" | "pdf" | "epub"))
                    })?);
                }
                "tag" => changes.tag = Some(nullable(value, |s| bounded_text(s, 100))?),
                _ => return None,
            }
        }
        Some(changes)
    }

    pub fn can_create(&self) -> bool {
        self.url.is_some() && self.events.is_some()
    }
}

fn nullable<'a>(
    value: &'a Value,
    parse: impl FnOnce(&'a Value) -> Option<&'a str>,
) -> Option<Option<String>> {
    if value.is_null() {
        Some(None)
    } else {
        parse(value).map(|value| Some(value.to_owned()))
    }
}

fn bounded_text(value: &Value, max: usize) -> Option<&str> {
    let text = trim_text(value.as_str()?);
    (!text.is_empty() && !text.contains('\0') && text.encode_utf16().count() <= max).then_some(text)
}

fn events(value: &Value) -> Option<String> {
    let input = value.as_array()?;
    if !(1..=3).contains(&input.len()) {
        return None;
    }
    let mut unique = Vec::new();
    for event in input {
        let event = event.as_str()?;
        if !matches!(event, "item.created" | "item.updated" | "item.archived") {
            return None;
        }
        if !unique.contains(&event) {
            unique.push(event);
        }
    }
    Some(json!(unique).to_string())
}

pub fn signing_secret(tenant_id: &str, id: &str) -> Result<(String, String), SecretError> {
    let sealer = secrets::Sealer::from_env()?;
    let mut secret = [0; 32];
    SystemRandom::new()
        .fill(&mut secret)
        .map_err(|_| SecretError::GenerationFailed)?;
    let secret = BASE64URL_NOPAD.encode(&secret);
    let sealed = sealer.seal(&secret, &signing_context(tenant_id, id))?;
    Ok((secret, sealed))
}

fn signing_context(tenant_id: &str, target_id: &str) -> String {
    format!("outbound:{tenant_id}:{target_id}")
}

pub fn run_background(mut conn: Connection, api_port: u16, stop: Receiver<()>) {
    let runtime = Handle::current();
    let mut delay = Duration::ZERO;
    while stop.recv_timeout(delay) == Err(RecvTimeoutError::Timeout) {
        delay = match deliver_one(&mut conn, api_port, &runtime) {
            Ok(true) => Duration::ZERO,
            Ok(false) => Duration::from_secs(1),
            Err(_) => {
                eprintln!("Could not process a SQLite outbound delivery");
                Duration::from_secs(1)
            }
        };
    }
}

fn deliver_one(conn: &mut Connection, api_port: u16, runtime: &Handle) -> rusqlite::Result<bool> {
    let Some(claim) = queue::claim(conn)? else {
        return Ok(false);
    };
    let delivered = claim.delivery(conn)?.is_some_and(|delivery| {
        runtime
            .block_on(post_delivery(&claim.lease, delivery, api_port))
            .is_some_and(|status| status.is_success())
    });
    queue::finish(conn, &claim.lease, delivered)?;
    Ok(true)
}

async fn post_delivery(
    lease: &Lease,
    delivery: Delivery,
    api_port: u16,
) -> Option<axum::http::StatusCode> {
    let url = feed_fetch::http_url(&delivery.url, None)?;
    let secret = secrets::Sealer::from_env()
        .ok()?
        .open(
            &delivery.ciphertext,
            &signing_context(&lease.tenant_id, &delivery.target_id),
        )
        .ok()?;
    let timestamp = OffsetDateTime::now_utc().unix_timestamp().to_string();
    let signed = [&lease.id, &timestamp, &delivery.event, &delivery.body]
        .map(String::as_str)
        .join(".");
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let signature = HEXLOWER.encode(hmac::sign(&key, signed.as_bytes()).as_ref());
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(
        "x-snatch-event",
        HeaderValue::from_str(&delivery.event).ok()?,
    );
    headers.insert("x-snatch-delivery", HeaderValue::from_str(&lease.id).ok()?);
    headers.insert(
        "x-snatch-timestamp",
        HeaderValue::from_str(&timestamp).ok()?,
    );
    headers.insert(
        "x-snatch-signature",
        HeaderValue::from_str(&format!("sha256={signature}")).ok()?,
    );
    feed_fetch::post_webhook(url, headers, delivery.body.into_bytes(), api_port)
        .await
        .ok()
}

fn target(row: &Row<'_>) -> rusqlite::Result<Value> {
    let events: String = row.get(3)?;
    let events: Value = serde_json::from_str(&events).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(error))
    })?;
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "url": row.get::<_, String>(1)?,
        "enabled": row.get::<_, bool>(2)?,
        "events": events,
        "location": row.get::<_, Option<String>>(4)?,
        "sourceType": row.get::<_, Option<String>>(5)?,
        "tag": row.get::<_, Option<String>>(6)?,
    }))
}

pub fn targets(conn: &Connection, tenant_id: &str) -> rusqlite::Result<Vec<Value>> {
    conn.prepare(&format!(
        "SELECT {TARGET_FIELDS} FROM outbound_targets WHERE tenant_id = ?1 AND deleted_at IS NULL ORDER BY id"
    ))?.query_map([tenant_id], target)?.collect()
}

pub fn create(
    conn: &Connection,
    tenant_id: &str,
    id: &str,
    url: &str,
    sealed: &str,
    changes: TargetChanges,
) -> rusqlite::Result<Value> {
    conn.query_row(&format!(
        "INSERT INTO outbound_targets (tenant_id, id, url, signing_secret, enabled, events, location, source_type, tag)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) RETURNING {TARGET_FIELDS}"
    ), params![tenant_id, id, url, sealed, changes.enabled.unwrap_or(true), changes.events,
        changes.location.flatten(), changes.source_type.flatten(), changes.tag.flatten()], target)
}

pub fn patch(
    conn: &mut Connection,
    tenant_id: &str,
    id: &str,
    url: Option<&str>,
    changes: TargetChanges,
) -> rusqlite::Result<Option<Value>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let previous: Option<String> = tx.query_row(
        "SELECT url FROM outbound_targets WHERE tenant_id = ?1 AND id = ?2 AND deleted_at IS NULL",
        [tenant_id, id], |row| row.get(0),
    ).optional()?;
    let Some(previous) = previous else {
        return Ok(None);
    };
    let updated = tx.query_row(&format!(
        "UPDATE outbound_targets SET url = COALESCE(?3, url), enabled = COALESCE(?4, enabled),
         events = COALESCE(?5, events), location = CASE WHEN ?6 THEN ?7 ELSE location END,
         source_type = CASE WHEN ?8 THEN ?9 ELSE source_type END, tag = CASE WHEN ?10 THEN ?11 ELSE tag END
         WHERE tenant_id = ?1 AND id = ?2 RETURNING {TARGET_FIELDS}"
    ), params![tenant_id, id, url, changes.enabled, changes.events, changes.location.is_some(),
        changes.location.flatten(), changes.source_type.is_some(), changes.source_type.flatten(),
        changes.tag.is_some(), changes.tag.flatten()], target)?;
    if updated["enabled"] == false || url.is_some_and(|url| url != previous) {
        cancel_deliveries(&tx, tenant_id, id)?;
    }
    tx.commit()?;
    Ok(Some(updated))
}

pub fn delete(conn: &mut Connection, tenant_id: &str, id: &str) -> rusqlite::Result<bool> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let removed = tx.execute(
        "UPDATE outbound_targets SET enabled = false, signing_secret = NULL,
         deleted_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')
         WHERE tenant_id = ?1 AND id = ?2 AND deleted_at IS NULL",
        [tenant_id, id],
    )? > 0;
    if removed {
        cancel_deliveries(&tx, tenant_id, id)?;
    }
    tx.commit()?;
    Ok(removed)
}

fn cancel_deliveries(conn: &Connection, tenant_id: &str, id: &str) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE outbound_deliveries SET status = 'canceled', lease_token = NULL, lease_until = NULL
         WHERE tenant_id = ?1 AND target_id = ?2 AND status = 'pending'",
        [tenant_id, id],
    )?;
    Ok(())
}

pub fn rotate(
    conn: &Connection,
    tenant_id: &str,
    id: &str,
    sealed: &str,
) -> rusqlite::Result<bool> {
    conn.execute(
        "UPDATE outbound_targets SET signing_secret = ?3 WHERE tenant_id = ?1 AND id = ?2 AND deleted_at IS NULL",
        [tenant_id, id, sealed],
    ).map(|rows| rows > 0)
}

pub fn deliveries(conn: &Connection, tenant_id: &str) -> rusqlite::Result<Vec<Value>> {
    conn.prepare(
        "SELECT id, event, status, attempts, target_id, created_at FROM outbound_deliveries
         WHERE tenant_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 100",
    )?
    .query_map([tenant_id], |row| {
        Ok(json!({
            "id": row.get::<_, String>(0)?,
            "event": row.get::<_, String>(1)?,
            "status": row.get::<_, String>(2)?,
            "attempts": row.get::<_, i64>(3)?,
            "targetId": row.get::<_, String>(4)?,
            "createdAt": timestamp(row.get(5)?),
        }))
    })?
    .collect()
}
