use std::env;

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

use crate::{feed_fetch::http_url, items::trim_text, secrets::Sealer};

#[derive(Default, PartialEq)]
pub struct Config {
    base_url: String,
    chat_model: String,
    key_ciphertext: Option<String>,
    auto_summarize: bool,
    auto_tag: bool,
}

pub struct Settings {
    pub provider: Option<Url>,
    chat_model: String,
    key: KeyChange,
    auto_summarize: bool,
    auto_tag: bool,
}

enum KeyChange {
    Keep,
    Clear,
    Replace(String),
}

impl Settings {
    pub fn parse(input: &Value) -> Option<Self> {
        let object = input.as_object()?;
        if object.keys().any(|field| {
            !matches!(
                field.as_str(),
                "baseUrl" | "chatModel" | "apiKey" | "autoSummarize" | "autoTag"
            )
        }) {
            return None;
        }
        let base_url = nullable_text(object.get("baseUrl")?, 2048)?;
        let chat_model = nullable_text(object.get("chatModel")?, 200)?.to_owned();
        let key = match object.get("apiKey") {
            None => KeyChange::Keep,
            Some(value) => match nullable_text(value, 4096)? {
                "" => KeyChange::Clear,
                key if key.bytes().all(|byte| matches!(byte, b'!'..=b'~')) => {
                    KeyChange::Replace(key.to_owned())
                }
                _ => return None,
            },
        };
        let auto_summarize = object.get("autoSummarize")?.as_bool()?;
        let auto_tag = object.get("autoTag")?.as_bool()?;
        let provider = if base_url.is_empty() {
            if !chat_model.is_empty()
                || matches!(key, KeyChange::Replace(_))
                || auto_summarize
                || auto_tag
            {
                return None;
            }
            None
        } else {
            let url = http_url(base_url, None)?;
            if chat_model.is_empty() || url.query().is_some() || url.fragment().is_some() {
                return None;
            }
            Some(url)
        };
        Some(Self {
            provider,
            chat_model,
            key,
            auto_summarize,
            auto_tag,
        })
    }
}

fn nullable_text(value: &Value, max: usize) -> Option<&str> {
    if value.is_null() {
        return Some("");
    }
    let text = trim_text(value.as_str()?);
    (!text.contains('\0') && text.chars().count() <= max).then_some(text)
}

impl Config {
    pub fn public(&self) -> Value {
        json!({
            "baseUrl": self.base_url,
            "chatModel": self.chat_model,
            "keyConfigured": self.key_ciphertext.as_ref().is_some_and(|key| !key.is_empty()),
            "autoSummarize": self.auto_summarize,
            "autoTag": self.auto_tag,
        })
    }
}

pub fn read_config(conn: &Connection, tenant_id: &str) -> rusqlite::Result<Option<Config>> {
    conn.query_row(
        "SELECT base_url, chat_model, key_ciphertext, auto_summarize, auto_tag
         FROM ai_configs WHERE tenant_id = ?1",
        [tenant_id],
        |row| {
            Ok(Config {
                base_url: row.get(0)?,
                chat_model: row.get(1)?,
                key_ciphertext: row.get(2)?,
                auto_summarize: row.get(3)?,
                auto_tag: row.get(4)?,
            })
        },
    )
    .optional()
}

pub enum SaveError {
    Encryption,
    OriginChanged,
    InsecureTransport,
    Database,
}

impl From<rusqlite::Error> for SaveError {
    fn from(_: rusqlite::Error) -> Self {
        Self::Database
    }
}

pub fn save_config(
    conn: &mut Connection,
    tenant_id: &str,
    input: Settings,
) -> Result<Config, SaveError> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let previous = read_config(&tx, tenant_id)?;
    let key_ciphertext = match (input.provider.as_ref(), input.key) {
        (Some(url), KeyChange::Replace(key)) => {
            let context = json!(["ai-provider", tenant_id, url.origin().ascii_serialization()]);
            Some(
                Sealer::from_env()
                    .and_then(|sealer| sealer.seal(&key, &context.to_string()))
                    .map_err(|_| SaveError::Encryption)?,
            )
        }
        (Some(url), KeyChange::Keep) => {
            if let Some(config) = &previous {
                if config
                    .key_ciphertext
                    .as_ref()
                    .is_some_and(|key| !key.is_empty())
                {
                    let previous_url =
                        Url::parse(&config.base_url).map_err(|_| SaveError::Database)?;
                    if previous_url.origin() != url.origin() {
                        return Err(SaveError::OriginChanged);
                    }
                }
                config.key_ciphertext.clone()
            } else {
                None
            }
        }
        _ => None,
    };
    if key_ciphertext.as_ref().is_some_and(|key| !key.is_empty())
        && let Some(url) = &input.provider
        && url.scheme() != "https"
        && !(env::var("ALLOW_PRIVATE_FETCH").as_deref() == Ok("true")
            && matches!(url.host_str(), Some("127.0.0.1" | "[::1]")))
    {
        return Err(SaveError::InsecureTransport);
    }
    let config = Config {
        base_url: input
            .provider
            .as_ref()
            .map_or("", |url| url.as_str().trim_end_matches('/'))
            .to_owned(),
        chat_model: input.chat_model,
        key_ciphertext,
        auto_summarize: input.auto_summarize,
        auto_tag: input.auto_tag,
    };
    if previous.as_ref() != Some(&config) {
        tx.execute(
            "INSERT INTO ai_configs (tenant_id, base_url, chat_model, key_ciphertext, auto_summarize, auto_tag, revision)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT (tenant_id) DO UPDATE SET
             base_url = excluded.base_url, chat_model = excluded.chat_model, key_ciphertext = excluded.key_ciphertext,
             auto_summarize = excluded.auto_summarize, auto_tag = excluded.auto_tag, revision = excluded.revision",
            params![tenant_id, config.base_url, config.chat_model, config.key_ciphertext, config.auto_summarize,
                config.auto_tag, Uuid::new_v4().to_string()],
        )?;
    }
    tx.commit()?;
    Ok(config)
}

pub fn read_item(
    conn: &Connection,
    tenant_id: &str,
    item_id: &str,
) -> rusqlite::Result<Option<Value>> {
    conn.query_row(
        "SELECT r.summary, r.suggested_tags,
         EXISTS (SELECT 1 FROM ai_jobs j WHERE j.tenant_id = i.tenant_id AND j.item_id = i.id AND j.automatic)
         FROM items i LEFT JOIN ai_item_results r ON r.tenant_id = i.tenant_id AND r.item_id = i.id
         WHERE i.tenant_id = ?1 AND i.id = ?2",
        params![tenant_id, item_id],
        |row| {
            let tags = match row.get::<_, Option<String>>(1)? {
                None => json!([]),
                Some(tags) => serde_json::from_str::<Value>(&tags).map_err(|error| {
                    rusqlite::Error::FromSqlConversionFailure(1, rusqlite::types::Type::Text, Box::new(error))
                })?,
            };
            let mut result = json!({ "summary": row.get::<_, Option<String>>(0)?, "tags": tags });
            if row.get::<_, bool>(2)? {
                result["pending"] = json!(true);
            }
            Ok(result)
        },
    ).optional()
}
