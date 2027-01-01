use std::{
    borrow::Borrow,
    io,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
};

use axum::http::{HeaderMap, header};
use data_encoding::{BASE64URL_NOPAD, HEXLOWER};
use percent_encoding::percent_decode_str;
use regex::Regex;
use ring::digest::{SHA256, digest};
use rusqlite::{
    Connection, OptionalExtension, Row, Transaction, TransactionBehavior, params, types::FromSql,
};
use snatch_sqlite_migrations::{open_database, open_read_only_database};

use crate::password;

pub const SESSION_COOKIE: &str = "snatch_session";
pub const SESSION_LIFETIME: u32 = 30 * 24 * 60 * 60;
const TOKEN_PREFIX: &str = "snatch_";
const READER_IDLE_LIMIT: usize = 8;
static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:[a-z0-9_'+-]+\.)*[a-z0-9_'+-]*[a-z0-9_+-]@(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$")
        .unwrap()
});

pub fn validate_credentials(email: &str, password: &str) -> Option<String> {
    let email = email
        .trim_matches(|c: char| (c.is_whitespace() && c != '') || c == '﻿')
        .to_lowercase();
    (email.len() <= 254 && EMAIL.is_match(&email) && (1..=1024).contains(&password.chars().count()))
        .then_some(email)
}

const ADMIN_MEMBER: &str = "SELECT a.tenant_id, a.user_id, u.email
    FROM single_user_admin a JOIN users u ON u.id = a.user_id";
const SESSION_MEMBER: &str = "SELECT m.tenant_id, u.id, u.email FROM sessions s
    JOIN tenant_members m ON m.tenant_id = s.tenant_id AND m.user_id = s.user_id
    JOIN users u ON u.id = m.user_id
    WHERE s.token_hash = ?1 AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')
    AND (NOT ?2 OR EXISTS (SELECT 1 FROM single_user_admin a
        WHERE a.tenant_id = m.tenant_id AND a.user_id = m.user_id))";
const TOKEN_ACTOR: &str = "SELECT p.tenant_id, p.scope FROM personal_access_tokens p
    WHERE p.token_hash = ?1 AND (NOT ?2 OR EXISTS (SELECT 1 FROM single_user_admin a
        WHERE a.tenant_id = p.tenant_id))";
const LOGIN_MEMBER: &str = "SELECT m.tenant_id, u.id, u.email, u.password_hash FROM users u
    JOIN tenant_members m ON m.user_id = u.id AND m.tenant_id = u.tenant_id
    WHERE u.email = ?1 AND (NOT ?2 OR EXISTS (SELECT 1 FROM single_user_admin a
        WHERE a.tenant_id = m.tenant_id AND a.user_id = m.user_id))";

type AuthResult<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

pub struct Session {
    pub email: String,
    pub secret: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum DatabaseAccess {
    ReadOnly,
    ReadWrite,
}

#[derive(Clone, Copy)]
pub struct AuthConfig {
    pub single_user: bool,
    pub allow_signup: bool,
    pub auto_login: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Member {
    pub tenant_id: String,
    pub user_id: String,
    pub email: String,
}

impl Member {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            tenant_id: row.get(0)?,
            user_id: row.get(1)?,
            email: row.get(2)?,
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Scope {
    ReadOnly,
    ReadWrite,
}

impl Scope {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "read_only" => Some(Self::ReadOnly),
            "read_write" => Some(Self::ReadWrite),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::ReadWrite => "read_write",
        }
    }
}

impl FromSql for Scope {
    fn column_result(value: rusqlite::types::ValueRef<'_>) -> rusqlite::types::FromSqlResult<Self> {
        Self::parse(value.as_str()?).ok_or(rusqlite::types::FromSqlError::InvalidType)
    }
}

pub struct TokenSummary {
    pub id: String,
    pub name: String,
    pub scope: Scope,
    pub created_at: String,
}

impl TokenSummary {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            name: row.get(1)?,
            scope: row.get(2)?,
            created_at: row.get(3)?,
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Actor {
    Member(Member),
    Token { tenant_id: String, scope: Scope },
}

impl Actor {
    pub fn tenant_id(&self) -> &str {
        match self {
            Self::Member(member) => &member.tenant_id,
            Self::Token { tenant_id, .. } => tenant_id,
        }
    }
}

#[derive(Clone)]
pub struct Auth {
    path: PathBuf,
    config: AuthConfig,
    access: DatabaseAccess,
    reader_idle: Arc<Mutex<Vec<Connection>>>,
    item_ingestion_write: Arc<Mutex<()>>,
}

impl Auth {
    pub fn open(path: &Path, config: AuthConfig) -> AuthResult<Self> {
        Self::open_with_access(path, config, DatabaseAccess::ReadOnly)
    }

    pub fn open_with_access(
        path: &Path,
        config: AuthConfig,
        access: DatabaseAccess,
    ) -> AuthResult<Self> {
        let path = path.canonicalize()?;
        if !path.metadata()?.is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Expected a SQLite file",
            )
            .into());
        }
        let conn = match access {
            DatabaseAccess::ReadOnly => open_read_only_database(&path)?,
            DatabaseAccess::ReadWrite => open_database(&path)?,
        };
        for sql in [ADMIN_MEMBER, SESSION_MEMBER, TOKEN_ACTOR] {
            conn.prepare(sql)?;
        }
        if access == DatabaseAccess::ReadWrite {
            conn.prepare(LOGIN_MEMBER)?;
        }
        Ok(Self {
            path,
            config,
            access,
            reader_idle: Arc::default(),
            item_ingestion_write: Arc::default(),
        })
    }

    pub fn can_write(&self) -> bool {
        self.access == DatabaseAccess::ReadWrite
    }

    pub fn signup_enabled(&self) -> bool {
        !self.config.single_user && self.config.allow_signup
    }

    #[cfg(feature = "standalone")]
    pub fn has_admin(&self) -> rusqlite::Result<bool> {
        admin_exists(&self.read_connection()?)
    }

    pub fn authenticate(&self, headers: &HeaderMap) -> rusqlite::Result<Option<Actor>> {
        self.authenticate_using(headers, || self.read_connection())
    }

    pub fn authenticate_using<C: Borrow<Connection>>(
        &self,
        headers: &HeaderMap,
        connect: impl FnOnce() -> rusqlite::Result<C>,
    ) -> rusqlite::Result<Option<Actor>> {
        let mut authorization = headers.get_all(header::AUTHORIZATION).iter();
        if let Some(value) = authorization.next() {
            let token = value.to_str().ok().and_then(bearer_token);
            return match (token, authorization.next()) {
                (Some(token), None) => connect()?
                    .borrow()
                    .query_row(
                        TOKEN_ACTOR,
                        params![token_hash(token), self.config.single_user],
                        |row| {
                            Ok(Actor::Token {
                                tenant_id: row.get(0)?,
                                scope: row.get(1)?,
                            })
                        },
                    )
                    .optional(),
                _ => Ok(None),
            };
        }

        let session = session_cookie(headers).filter(|value| opaque_secret(value));
        let fallback = self.config.single_user && self.config.auto_login;
        if session.is_none() && !fallback {
            return Ok(None);
        }
        let conn = connect()?;
        let conn = conn.borrow();
        if let Some(session) = session
            && let Some(member) = conn
                .query_row(
                    SESSION_MEMBER,
                    params![token_hash(&session), self.config.single_user],
                    Member::from_row,
                )
                .optional()?
        {
            return Ok(Some(Actor::Member(member)));
        }

        if fallback {
            return conn
                .query_row(ADMIN_MEMBER, [], Member::from_row)
                .optional()
                .map(|member| member.map(Actor::Member));
        }
        Ok(None)
    }

    pub fn signup(&self, email: String, password: &str) -> AuthResult<Option<Session>> {
        if !self.can_write() || !self.signup_enabled() {
            return Err(
                io::Error::new(io::ErrorKind::PermissionDenied, "Signup is disabled").into(),
            );
        }
        let hash = password::hash(password)?;
        let mut conn = self.write_connection()?;
        let tx = conn.transaction()?;
        let Some(member) = insert_account(&tx, email, &hash)? else {
            tx.rollback()?;
            return Ok(None);
        };
        let session = create_session(&tx, member)?;
        tx.commit()?;
        Ok(Some(session))
    }

    pub fn create_user(&self, email: String, password: &str) -> AuthResult<Option<Member>> {
        if self.config.single_user {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Set SINGLE_USER_MODE=false to create a multi-tenant account",
            )
            .into());
        }
        let mut conn = self.write_connection()?;
        let hash = password::hash(password)?;
        let tx = conn.transaction()?;
        let member = insert_account(&tx, email, &hash)?;
        if member.is_some() {
            tx.commit()?;
        } else {
            tx.rollback()?;
        }
        Ok(member)
    }

    pub fn seed_admin(&self, email: &str, password: &str) -> AuthResult<()> {
        if !self.config.single_user {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Admin seeding requires single-user mode",
            )
            .into());
        }
        let mut conn = self.write_connection()?;
        if admin_exists(&conn)? {
            return Ok(());
        }
        let email = validate_credentials(email, password).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "Set valid ADMIN_EMAIL and ADMIN_PASSWORD to seed the single-user account",
            )
        })?;
        let hash = password::hash(password)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if admin_exists(&tx)? {
            return Ok(());
        }
        let member = insert_account(&tx, email, &hash)?.ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::AlreadyExists,
                "ADMIN_EMAIL is already registered as a multi-tenant account",
            )
        })?;
        tx.execute(
            "INSERT INTO single_user_admin (tenant_id, user_id) VALUES (?1, ?2)",
            params![member.tenant_id, member.user_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn login(&self, email: &str, password: &str) -> AuthResult<Option<Session>> {
        let mut conn = self.write_connection()?;
        let record = conn
            .query_row(
                LOGIN_MEMBER,
                params![email, self.config.single_user],
                |row| Ok((Member::from_row(row)?, row.get::<_, String>(3)?)),
            )
            .optional()?;
        if !password::verify(password, record.as_ref().map(|(_, hash)| hash.as_str()))? {
            return Ok(None);
        }
        let Some((member, _)) = record else {
            return Ok(None);
        };
        let tx = conn.transaction()?;
        let session = create_session(&tx, member)?;
        tx.commit()?;
        Ok(Some(session))
    }

    pub fn logout(&self, headers: &HeaderMap) -> AuthResult<()> {
        if let Some(secret) = session_cookie(headers).filter(|value| opaque_secret(value)) {
            self.write_connection()?.execute(
                "DELETE FROM sessions WHERE token_hash = ?1",
                [token_hash(&secret)],
            )?;
        }
        Ok(())
    }

    pub fn list_tokens(&self, member: &Member) -> rusqlite::Result<Vec<TokenSummary>> {
        let conn = self.read_connection()?;
        let mut statement = conn.prepare(
            "SELECT id, name, scope, created_at FROM personal_access_tokens
             WHERE tenant_id = ?1 ORDER BY created_at DESC, id DESC",
        )?;
        statement
            .query_map([&member.tenant_id], TokenSummary::from_row)?
            .collect()
    }

    pub fn create_token(
        &self,
        member: &Member,
        name: &str,
        scope: Scope,
    ) -> AuthResult<(TokenSummary, String)> {
        let secret = BASE64URL_NOPAD.encode(&password::random_bytes::<32>()?);
        let token = format!("{TOKEN_PREFIX}{secret}");
        let summary = self.write_connection()?.query_row(
            "INSERT INTO personal_access_tokens (tenant_id, id, name, scope, token_hash)
             VALUES (?1, random_uuid(), ?2, ?3, ?4) RETURNING id, name, scope, created_at",
            params![member.tenant_id, name, scope.as_str(), token_hash(&token)],
            TokenSummary::from_row,
        )?;
        Ok((summary, token))
    }

    pub fn revoke_token(&self, member: &Member, id: &str) -> AuthResult<bool> {
        Ok(self.write_connection()?.execute(
            "DELETE FROM personal_access_tokens WHERE tenant_id = ?1 AND id = ?2",
            params![member.tenant_id, id],
        )? == 1)
    }

    pub fn email_alias(&self, tenant_id: &str) -> AuthResult<Option<String>> {
        let alias = find_email_alias(&self.read_connection()?, tenant_id)?;
        if alias.is_some() || !self.can_write() {
            return Ok(alias);
        }

        let local_part = generate_email_alias()?;
        let mut conn = self.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO inbound_email_aliases (tenant_id, local_part) VALUES (?1, ?2)
             ON CONFLICT (tenant_id) DO NOTHING",
            params![tenant_id, local_part],
        )?;
        let alias = find_email_alias(&tx, tenant_id)?;
        tx.commit()?;
        Ok(alias)
    }

    pub fn regenerate_email_alias(&self, tenant_id: &str) -> AuthResult<String> {
        let local_part = generate_email_alias()?;
        self.write_connection()?.execute(
            "INSERT INTO inbound_email_aliases (tenant_id, local_part) VALUES (?1, ?2)
             ON CONFLICT (tenant_id) DO UPDATE SET local_part = excluded.local_part",
            params![tenant_id, local_part],
        )?;
        Ok(local_part)
    }

    pub fn write_connection(&self) -> AuthResult<Connection> {
        if !self.can_write() {
            return Err(
                io::Error::new(io::ErrorKind::PermissionDenied, "SQLite is read-only").into(),
            );
        }
        Ok(open_database(&self.path)?)
    }

    pub fn with_item_ingestion_write<T>(
        &self,
        write: impl FnOnce(&mut Connection) -> rusqlite::Result<T>,
    ) -> AuthResult<T> {
        // Queue HTTP enqueues before SQLite's single writer lock to avoid busy backoff.
        // The mutex holds no data. Each request opens a fresh connection after a panic.
        let _guard = self
            .item_ingestion_write
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut conn = self.write_connection()?;
        Ok(write(&mut conn)?)
    }

    pub fn read_connection(&self) -> rusqlite::Result<Connection> {
        open_read_only_database(&self.path)
    }

    pub fn with_reader_connection<T>(
        &self,
        read: impl FnOnce(&Connection) -> T,
    ) -> rusqlite::Result<T> {
        let idle = self.reader_idle.lock().unwrap().pop();
        let conn = match idle {
            Some(conn) => conn,
            None => self.read_connection()?,
        };
        let result = read(&conn);
        let mut idle = self.reader_idle.lock().unwrap();
        if idle.len() < READER_IDLE_LIMIT {
            idle.push(conn);
        }
        Ok(result)
    }
}

fn find_email_alias(conn: &Connection, tenant_id: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT local_part FROM inbound_email_aliases WHERE tenant_id = ?1",
        [tenant_id],
        |row| row.get(0),
    )
    .optional()
}

fn generate_email_alias() -> io::Result<String> {
    Ok(format!(
        "snatch-{}",
        HEXLOWER.encode(&password::random_bytes::<18>()?)
    ))
}

fn admin_exists(conn: &Connection) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM single_user_admin)",
        [],
        |row| row.get(0),
    )
}

fn insert_account(
    tx: &Transaction<'_>,
    email: String,
    hash: &str,
) -> rusqlite::Result<Option<Member>> {
    let tenant_id: String = tx.query_row(
        "INSERT INTO tenants (tenant_id) VALUES (random_uuid()) RETURNING tenant_id",
        [],
        |row| row.get(0),
    )?;
    let user_id: Option<String> = tx.query_row(
        "INSERT INTO users (id, tenant_id, email, password_hash) VALUES (random_uuid(), ?1, ?2, ?3)
         ON CONFLICT (email) DO NOTHING RETURNING id",
        params![tenant_id, email, hash],
        |row| row.get(0),
    ).optional()?;
    let Some(user_id) = user_id else {
        return Ok(None);
    };
    tx.execute(
        "INSERT INTO tenant_members (tenant_id, user_id) VALUES (?1, ?2)",
        params![tenant_id, user_id],
    )?;
    Ok(Some(Member {
        tenant_id,
        user_id,
        email,
    }))
}

fn create_session(conn: &Connection, member: Member) -> AuthResult<Session> {
    let secret = BASE64URL_NOPAD.encode(&password::random_bytes::<32>()?);
    conn.execute(
        "DELETE FROM sessions WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')",
        [],
    )?;
    conn.execute(
        "INSERT INTO sessions (token_hash, tenant_id, user_id, expires_at)
         VALUES (?1, ?2, ?3, strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', ?4))",
        params![
            token_hash(&secret),
            member.tenant_id,
            member.user_id,
            format!("+{SESSION_LIFETIME} seconds")
        ],
    )?;
    Ok(Session {
        email: member.email,
        secret,
    })
}

fn opaque_secret(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn bearer_token(value: &str) -> Option<&str> {
    let (scheme, token) = value.split_once(' ')?;
    (scheme.eq_ignore_ascii_case("Bearer") && opaque_secret(token.strip_prefix(TOKEN_PREFIX)?))
        .then_some(token)
}

fn session_cookie(headers: &HeaderMap) -> Option<std::borrow::Cow<'_, str>> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .flat_map(|value| value.as_bytes().split(|byte| *byte == b';'))
        .filter_map(|pair| std::str::from_utf8(pair).ok())
        .filter_map(|pair| pair.split_once('='))
        .filter(|(name, _)| name.trim_matches([' ', '\t']) == SESSION_COOKIE)
        .map(|(_, value)| {
            let value = value.trim_matches([' ', '\t']);
            value
                .strip_prefix('"')
                .and_then(|value| value.strip_suffix('"'))
                .unwrap_or(value)
        })
        .find(|value| {
            value
                .bytes()
                .all(|byte| matches!(byte, b' ' | b'!' | b'#'..=b':' | b'<'..=b'[' | b']'..=b'~'))
        })
        .and_then(|value| percent_decode_str(value).decode_utf8().ok())
}

fn token_hash(value: &str) -> String {
    HEXLOWER.encode(digest(&SHA256, value.as_bytes()).as_ref())
}
