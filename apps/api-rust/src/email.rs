use std::{
    borrow::Cow,
    collections::HashMap,
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    body::Bytes,
    http::{HeaderMap, header},
};
use data_encoding::{HEXLOWER, HEXLOWER_PERMISSIVE};
use dom_query::{Document, Selection};
use htmd::{
    HtmlToMarkdown,
    options::{CodeBlockFence, NestingDepthLimit, Options},
};
use regex::Regex;
use ring::{
    digest::{SHA256, digest},
    hmac,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::Value;
use snatch_api::constant_time_eq;
use snatch_article::{Content, DOCUMENT_LIMIT};
use url::{Host, Url};

use crate::items::trim_text;

static DOMAIN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
        .unwrap()
});
static ALIAS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^snatch-[0-9a-f]{36}$").unwrap());
static SENDER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+)*$").unwrap()
});
static DISPOSITION_PARAMETER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#";\s*([^=;\s]+)\s*=\s*(?:"(?:[^"\\]|\\.)*"|[^;]*)"#).unwrap());
const MAX_DEPTH: usize = 80;

#[derive(Clone)]
pub struct EmailConfig {
    pub domain: Option<String>,
    pub cloudflare: Option<CloudflareSecret>,
    pub mailgun: Option<MailgunKey>,
}

impl EmailConfig {
    pub fn new(domain: Option<&str>, secret: Option<&str>, mailgun_key: Option<&str>) -> Self {
        Self {
            domain: domain.and_then(configured_domain),
            cloudflare: secret
                .filter(|secret| !secret.is_empty())
                .map(|secret| CloudflareSecret(sha256(secret))),
            mailgun: mailgun_key
                .filter(|key| !key.is_empty())
                .map(|key| MailgunKey(hmac::Key::new(hmac::HMAC_SHA256, key.as_bytes()))),
        }
    }
}

#[derive(Clone)]
pub struct CloudflareSecret([u8; 32]);

impl CloudflareSecret {
    pub fn matches(&self, headers: &HeaderMap) -> bool {
        let supplied = headers
            .get_all("x-webhook-secret")
            .iter()
            .map(|value| {
                value
                    .as_bytes()
                    .iter()
                    .copied()
                    .map(char::from)
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join(", ");
        !supplied.is_empty() && constant_time_eq(&self.0, &sha256(&supplied))
    }
}

#[derive(Clone)]
pub struct MailgunKey(hmac::Key);

pub struct MailgunDelivery {
    token_hash: String,
    expires_at: i64,
}

impl MailgunKey {
    pub fn verify(&self, form: &MailgunForm) -> Option<MailgunDelivery> {
        const CLOCK_SKEW_SECONDS: u64 = 300;
        let timestamp = form.field("timestamp")?;
        let token = form.field("token")?;
        let signature = form.field("signature")?;
        if !(1..=12).contains(&timestamp.len())
            || !timestamp.bytes().all(|byte| byte.is_ascii_digit())
            || !printable_ascii(token, 128)
            || signature.len() != 64
        {
            return None;
        }
        let sent_at: u64 = timestamp.parse().ok()?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
        if now.as_millis().abs_diff(u128::from(sent_at) * 1000)
            > u128::from(CLOCK_SKEW_SECONDS) * 1000
        {
            return None;
        }
        let signature = HEXLOWER_PERMISSIVE.decode(signature.as_bytes()).ok()?;
        hmac::verify(
            &self.0,
            format!("{timestamp}{token}").as_bytes(),
            &signature,
        )
        .ok()?;
        Some(MailgunDelivery {
            token_hash: HEXLOWER.encode(&sha256(token)),
            expires_at: (sent_at + CLOCK_SKEW_SECONDS).try_into().ok()?,
        })
    }
}

pub struct MailgunForm(HashMap<String, Vec<Option<String>>>);

impl MailgunForm {
    pub async fn parse(body: Bytes, boundary: Option<String>) -> Option<Self> {
        let mut fields = HashMap::<String, Vec<Option<String>>>::new();
        if let Some(boundary) = boundary {
            let stream = futures_util::stream::once(async { Ok::<_, std::io::Error>(body) });
            let mut multipart = multer::Multipart::new(stream, boundary);
            while let Some(field) = multipart.next_field().await.ok()? {
                let disposition = field
                    .headers()
                    .get(header::CONTENT_DISPOSITION)?
                    .to_str()
                    .ok()?;
                let (kind, _) = disposition.split_once(';')?;
                if !kind.trim().eq_ignore_ascii_case("form-data") {
                    return None;
                }
                let name = field.name()?.to_owned();
                let is_file = field.file_name().is_some()
                    || DISPOSITION_PARAMETER
                        .captures_iter(disposition)
                        .any(|param| param[1].eq_ignore_ascii_case("filename*"));
                let value = if is_file {
                    None
                } else {
                    let bytes = field.bytes().await.ok()?;
                    Some(String::from_utf8_lossy(&bytes).into_owned())
                };
                fields.entry(name).or_default().push(value);
            }
        } else {
            for (name, value) in url::form_urlencoded::parse(&body) {
                fields
                    .entry(name.into_owned())
                    .or_default()
                    .push(Some(value.into_owned()));
            }
        }
        Some(Self(fields))
    }

    fn field(&self, name: &str) -> Option<&str> {
        match self.0.get(name)?.as_slice() {
            [Some(value)] => Some(value),
            _ => None,
        }
    }

    fn message_id(&self) -> Option<String> {
        if let Some(id) = self.field("Message-Id") {
            return Some(id.to_owned());
        }
        let headers: Value = serde_json::from_str(self.field("message-headers")?).ok()?;
        headers.as_array()?.iter().find_map(|entry| {
            let pair = entry.as_array()?;
            if pair.first()?.as_str()?.eq_ignore_ascii_case("message-id") {
                pair.get(1)?.as_str().map(str::to_owned)
            } else {
                None
            }
        })
    }

    pub fn email(&self, domain: &str) -> Option<Email> {
        let from = self.field("from").unwrap_or_default();
        let from_address = trim_text(from)
            .strip_suffix('>')
            .and_then(|address| address.rsplit_once('<'))
            .map(|(_, address)| address)
            .unwrap_or(from);
        let sender = mailbox(from_address);
        let html = self
            .0
            .get("body-html")
            .and_then(|parts| {
                parts
                    .iter()
                    .map(Option::as_deref)
                    .collect::<Option<Vec<_>>>()
            })
            .map(|parts| parts.join("\n"));
        Email::from_fields(
            EmailInput {
                recipient: self.field("recipient")?,
                sender: sender.as_deref().or_else(|| self.field("sender"))?,
                subject: self.field("subject").unwrap_or_default(),
                message_id: self.message_id().as_deref().unwrap_or_default(),
                html: html.as_deref().unwrap_or_default(),
                text: self.field("body-plain").unwrap_or_default(),
            },
            domain,
        )
    }
}

fn sha256(value: &str) -> [u8; 32] {
    digest(&SHA256, value.as_bytes())
        .as_ref()
        .try_into()
        .unwrap()
}

fn mailbox(address: &str) -> Option<String> {
    let sender = trim_text(address).to_lowercase();
    let (local, host) = sender.split_once('@')?;
    (sender.len() <= 254 && local.len() <= 64 && SENDER.is_match(local) && DOMAIN.is_match(host))
        .then_some(sender)
}

fn printable_ascii(value: &str, max: usize) -> bool {
    (1..=max).contains(&value.len()) && value.bytes().all(|byte| matches!(byte, b'!'..=b'~'))
}

fn configured_domain(raw: &str) -> Option<String> {
    let input = trim_text(raw).to_lowercase();
    if input.contains([':', '/', '?', '#', '@', '\\', '%'])
        || input
            .chars()
            .any(|c| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
    {
        return None;
    }
    let domain = Host::parse(&input).ok()?.to_string();
    (domain.len() <= 253 && DOMAIN.is_match(&domain)).then_some(domain)
}

pub struct Email {
    local_part: String,
    sender: String,
    title: String,
    external_id: String,
    content: Content,
}

struct EmailInput<'a> {
    recipient: &'a str,
    sender: &'a str,
    subject: &'a str,
    message_id: &'a str,
    html: &'a str,
    text: &'a str,
}

pub enum StoreEmail {
    Accepted,
    UnknownRecipient,
    Expired,
}

impl Email {
    pub fn parse(input: Value, domain: &str) -> Option<Self> {
        fn field<'a>(input: &'a Value, name: &str) -> Option<&'a str> {
            input.get(name).map_or(Some(""), Value::as_str)
        }

        Self::from_fields(
            EmailInput {
                recipient: input.get("recipient")?.as_str()?,
                sender: input.get("sender")?.as_str()?,
                subject: field(&input, "subject")?,
                message_id: field(&input, "messageId")?,
                html: field(&input, "html")?,
                text: field(&input, "text")?,
            },
            domain,
        )
    }

    fn from_fields(input: EmailInput<'_>, domain: &str) -> Option<Self> {
        let recipient = input.recipient;
        if recipient.encode_utf16().count() > 254 || recipient != trim_text(recipient) {
            return None;
        }
        let recipient = recipient.to_lowercase();
        let (local_part, host) = recipient.split_once('@')?;
        if host != domain || !ALIAS.is_match(local_part) {
            return None;
        }
        let sender = mailbox(input.sender)?;

        let subject = input.subject.replace('\0', "");
        let subject = trim_text(&subject);
        let title_units: Vec<_> = if subject.is_empty() { &sender } else { subject }
            .encode_utf16()
            .take(512)
            .collect();
        let title = String::from_utf16_lossy(&title_units);
        let html = input.html.replace('\0', "");
        let html = trim_text(&html);
        let plain = input.text.replace('\0', "");
        let plain = trim_text(&plain);
        let message_id = trim_text(input.message_id);

        let mut cleaned = clean_html(html);
        if trim_text(&cleaned).is_empty() && !plain.is_empty() {
            let escaped = plain
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;");
            let lines = escaped.replace("\r\n", "\n").replace(['\r', '\n'], "<br>");
            cleaned = clean_html(&format!("<p>{lines}</p>"));
        }
        if trim_text(&cleaned).is_empty() {
            return None;
        }
        let markdown = to_markdown(&cleaned)?;
        let identity = identity_json(message_id, &title, &title_units, html, plain);
        Some(Self {
            local_part: local_part.to_owned(),
            sender,
            title,
            external_id: HEXLOWER.encode(&sha256(&identity)),
            content: Content {
                html: cleaned,
                markdown,
            },
        })
    }

    pub fn store(
        self,
        conn: &mut Connection,
        delivery: Option<MailgunDelivery>,
    ) -> rusqlite::Result<StoreEmail> {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let tenant: Option<String> = tx
            .query_row(
                "SELECT tenant_id FROM inbound_email_aliases WHERE local_part = ?1",
                [&self.local_part],
                |row| row.get(0),
            )
            .optional()?;
        let Some(tenant) = tenant else {
            return Ok(StoreEmail::UnknownRecipient);
        };
        if let Some(delivery) = delivery {
            let (now, expires_at): (String, String) = tx.query_row(
                "SELECT strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z',
                        strftime('%Y-%m-%dT%H:%M:%f', ?1, 'unixepoch') || '000Z'",
                [delivery.expires_at],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            tx.execute(
                "DELETE FROM mailgun_deliveries WHERE expires_at < ?1",
                [&now],
            )?;
            if expires_at < now {
                tx.commit()?;
                return Ok(StoreEmail::Expired);
            }
            if tx.execute(
                "INSERT INTO mailgun_deliveries (token_hash, tenant_id, expires_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT (token_hash) DO NOTHING",
                params![delivery.token_hash, tenant, expires_at],
            )? == 0 {
                tx.commit()?;
                return Ok(StoreEmail::Accepted);
            }
        }
        let (source, auto_inbox): (String, bool) = tx.query_row(
            "INSERT INTO sources (tenant_id, kind, address, title) VALUES (?1, 'email', ?2, ?2)
             ON CONFLICT (tenant_id, kind, address) DO UPDATE SET address = excluded.address
             RETURNING id, auto_inbox",
            params![tenant, self.sender],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        tx.execute(
            "INSERT INTO items (tenant_id, id, kind, source_id, external_id, url, title, location, status, html, markdown)
             VALUES (?1, random_uuid(), 'email', ?2, ?3, '', ?4, ?5, 'ready', ?6, ?7)
             ON CONFLICT (tenant_id, source_id, external_id) DO NOTHING",
            params![tenant, source, self.external_id, self.title, if auto_inbox { "inbox" } else { "feed" }, self.content.html, self.content.markdown],
        )?;
        tx.commit()?;
        Ok(StoreEmail::Accepted)
    }
}

fn identity_json(
    message_id: &str,
    title: &str,
    title_units: &[u16],
    html: &str,
    plain: &str,
) -> String {
    let message_id = message_id
        .strip_prefix('<')
        .and_then(|value| value.strip_suffix('>'))
        .filter(|value| !value.is_empty() && !value.contains(['<', '>']))
        .unwrap_or(message_id);
    if printable_ascii(message_id, 998) {
        return serde_json::json!(["message-id", message_id]).to_string();
    }
    let mut title = Value::from(title).to_string();
    if let Some(surrogate) = title_units
        .last()
        .filter(|unit| (0xd800..=0xdbff).contains(*unit))
    {
        // JSON.stringify emits an escaped surrogate if the title limit splits a pair.
        title.truncate(title.len() - '\u{fffd}'.len_utf8() - 1);
        title.push_str(&format!("\\u{surrogate:04x}\""));
    }
    format!(
        r#"["content",{title},{},{}]"#,
        Value::from(html),
        Value::from(plain)
    )
}

fn clean_html(source: &str) -> String {
    let cleaned = ammonia::Builder::default()
        .tags(
            "address article aside footer header h1 h2 h3 h4 h5 h6 hgroup main nav section
             blockquote dd div dl dt figcaption figure hr li menu ol p pre ul a abbr b bdi bdo
             br cite code data dfn em i kbd mark q rb rp rt rtc ruby s samp small span strong
             sub sup time u var wbr caption col colgroup table tbody td tfoot th thead tr img"
                .split_ascii_whitespace()
                .collect(),
        )
        .clean_content_tags(
            [
                "script", "style", "textarea", "option", "xmp", "iframe", "object", "svg", "math",
                "template",
            ]
            .into_iter()
            .collect(),
        )
        .generic_attributes(Default::default())
        .tag_attributes(
            [
                ("a", ["href"].into_iter().collect()),
                ("img", ["src", "alt"].into_iter().collect()),
                ("ol", ["start"].into_iter().collect()),
                ("td", ["colspan", "rowspan"].into_iter().collect()),
                ("th", ["colspan", "rowspan"].into_iter().collect()),
            ]
            .into_iter()
            .collect(),
        )
        .url_relative(ammonia::UrlRelative::Deny)
        .url_schemes(["http", "https"].into_iter().collect())
        .attribute_filter(|_, attribute, value| {
            if matches!(attribute, "href" | "src") {
                let url = Url::parse(value).ok()?;
                if !url.username().is_empty() || url.password().is_some() {
                    return None;
                }
                return Some(Cow::Owned(url.into()));
            }
            Some(Cow::Borrowed(value))
        })
        .set_tag_attribute_value("img", "referrerpolicy", "no-referrer")
        .link_rel(Some("noopener noreferrer"))
        .clean(source)
        .to_string();
    let fragment = Document::fragment(cleaned);
    fragment.select("img:not([src])").remove();
    fragment.html_root().inner_html().replace('\0', "")
}

fn to_markdown(html: &str) -> Option<String> {
    let fragment = Document::fragment(html);
    let mut table_cells = 0;
    for table in fragment.select("table").nodes() {
        let rows = Selection::from(*table).select("tr");
        let columns = rows
            .nodes()
            .iter()
            .map(|row| {
                row.children_it(false)
                    .filter(|cell| cell.is_element())
                    .count()
            })
            .max()
            .unwrap_or_default();
        // Markdown pads ragged tables with empty cells.
        table_cells += (rows.nodes().len() + 1) * columns;
        if table_cells > DOCUMENT_LIMIT / 4 {
            return None;
        }
    }
    let mut markdown = HtmlToMarkdown::builder()
        .options(Options {
            code_block_fence: CodeBlockFence::Tildes,
            bare_pre_as_code_block: true,
            pad_table_cells: false,
            nesting_depth_limit: NestingDepthLimit::Omit(MAX_DEPTH),
            ..Options::default()
        })
        .build()
        .convert(html)
        .ok()?;
    markdown.retain(|ch| ch != '\0');
    Some(markdown)
}
