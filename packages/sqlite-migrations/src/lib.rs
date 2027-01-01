use std::{path::Path, time::Duration};

use rusqlite::{
    Connection, OpenFlags,
    functions::FunctionFlags,
    hooks::{AuthAction, AuthContext, Authorization},
};
use uuid::Uuid;

pub mod ai_jobs;
pub mod book_cleanup;
pub mod ebook_jobs;
pub mod ingestion;
pub mod outbound;
pub mod rss;

pub struct Migration<'a> {
    pub name: &'a str,
    pub sql: &'a str,
}

pub fn open_database(path: &Path) -> rusqlite::Result<Connection> {
    open_write_database(path, OpenFlags::SQLITE_OPEN_READ_WRITE)
}

fn open_write_database(path: &Path, flags: OpenFlags) -> rusqlite::Result<Connection> {
    let conn = Connection::open_with_flags(path, flags)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "foreign_keys", true)?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.create_scalar_function("random_uuid", 0, FunctionFlags::SQLITE_UTF8, |_| {
        Ok(Uuid::new_v4().to_string())
    })?;
    Ok(conn)
}

pub fn open_read_only_database(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.create_scalar_function(
        "lower",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            Ok(ctx
                .get::<Option<String>>(0)?
                .map(|text| text.to_lowercase().replace('ς', "σ")))
        },
    )?;
    Ok(conn)
}

/// Apply the ordered migrations to an existing SQLite file on a dedicated connection.
pub fn migrate(
    path: &Path,
    migrations: &[Migration<'_>],
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    apply_migrations(open_database(path)?, migrations)
}

/// Apply migrations to an existing file using its canonical parent directory.
pub fn migrate_no_follow(
    path: &Path,
    migrations: &[Migration<'_>],
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let conn = open_write_database(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    apply_migrations(conn, migrations)
}

fn apply_migrations(
    mut conn: Connection,
    migrations: &[Migration<'_>],
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // The dedicated connection rolls back any open transaction when dropped.
    conn.execute_batch(
        "BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY NOT NULL)",
    )?;
    for migration in migrations {
        let applied: bool = conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE name = ?1)",
            [migration.name],
            |row| row.get(0),
        )?;
        if applied {
            continue;
        }

        // A script cannot end the runner's transaction or write to an attached database.
        conn.authorizer(Some(|ctx: AuthContext<'_>| match ctx.action {
            AuthAction::Transaction { .. }
            | AuthAction::Savepoint { .. }
            | AuthAction::Attach { .. }
            | AuthAction::Detach { .. } => Authorization::Deny,
            _ => Authorization::Allow,
        }))?;
        conn.execute_batch(migration.sql)
            .map_err(|err| format!("{}: {err}", migration.name))?;
        conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
        conn.execute(
            "INSERT INTO schema_migrations (name) VALUES (?1)",
            [migration.name],
        )?;
    }
    conn.execute_batch("COMMIT")?;
    Ok(())
}
