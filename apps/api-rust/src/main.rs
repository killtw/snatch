mod ai;
mod book_cleanup;
mod book_format;
mod book_upload;
mod books;
#[cfg(target_os = "linux")]
mod browser_ingest;
mod content;
mod ebook_worker;
mod email;
mod feed_fetch;
mod http;
mod ingestion_worker;
mod items;
mod mcp;
mod migration;
mod outbound;
mod rss;
mod secrets;
mod sources;
mod startup;
mod worker;

#[cfg(feature = "standalone")]
mod standalone;

use snatch_api::auth::{Auth, AuthConfig, DatabaseAccess, validate_credentials};
use startup::ServerConfig;
use std::{
    env,
    io::{self, IsTerminal, Read},
    path::{Path, PathBuf},
    sync::{Arc, mpsc},
};
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
    sync::oneshot,
};

type MainResult<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

fn invalid_input(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

fn env_enabled(name: &str) -> bool {
    env::var(name).as_deref() == Ok("true")
}

fn worker_concurrency(name: &str) -> io::Result<usize> {
    match env::var(name) {
        Err(env::VarError::NotPresent) => Ok(8),
        value => value
            .ok()
            .and_then(|value| value.parse().ok())
            .filter(|value| (1..=16).contains(value))
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("{name} must be an integer from 1 to 16"),
                )
            }),
    }
}

fn auth_config_from_env() -> AuthConfig {
    AuthConfig {
        single_user: env::var("SINGLE_USER_MODE").as_deref() != Ok("false"),
        allow_signup: env_enabled("ALLOW_SIGNUP"),
        auto_login: env_enabled("AUTO_LOGIN_SINGLE_USER"),
    }
}

fn open_auth(
    database: Option<&Path>,
    root: Option<&Path>,
    config: AuthConfig,
    write: bool,
) -> MainResult<Option<Auth>> {
    let Some(path) = database else {
        return if write {
            Err(invalid_input("SQLite writes require SNATCH_RUST_API_DATABASE_PATH").into())
        } else {
            Ok(None)
        };
    };
    let path = path.canonicalize()?;
    if root.is_some_and(|root| path.starts_with(root)) {
        return Err(invalid_input("SQLite file must be outside the Reader root").into());
    }
    let access = if write {
        DatabaseAccess::ReadWrite
    } else {
        DatabaseAccess::ReadOnly
    };
    Ok(Some(Auth::open_with_access(&path, config, access)?))
}

fn create_user(
    root: &Path,
    config: AuthConfig,
    write: bool,
    mut args: impl Iterator<Item = std::ffi::OsString>,
) -> MainResult<()> {
    if config.single_user {
        return Err(
            invalid_input("Set SINGLE_USER_MODE=false to create a multi-tenant account").into(),
        );
    }
    if !write {
        return Err(
            invalid_input("Set SNATCH_RUST_API_DATABASE_WRITE=true to create an account").into(),
        );
    }
    let stdin = io::stdin();
    let email = args.next().and_then(|value| value.into_string().ok());
    let Some(email) = email.filter(|_| args.next().is_none() && !stdin.is_terminal()) else {
        return Err(invalid_input(
            "Pass one email argument and supply the password over standard input",
        )
        .into());
    };
    let root = match root.canonicalize() {
        Ok(path) => Some(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    let database = env::var_os("SNATCH_RUST_API_DATABASE_PATH").map(PathBuf::from);
    let auth = open_auth(database.as_deref(), root.as_deref(), config, write)?
        .expect("writes require a database path");
    let invalid =
        || invalid_input("Provide a valid email and a password between 1 and 1024 characters");
    let mut bytes = Vec::new();
    stdin.lock().take(4 * 1024 + 3).read_to_end(&mut bytes)?;
    let password = std::str::from_utf8(&bytes).map_err(|_| invalid())?;
    let password = password
        .strip_suffix("\r\n")
        .or_else(|| password.strip_suffix('\n'))
        .unwrap_or(password);
    let email = validate_credentials(&email, password).ok_or_else(invalid)?;
    let member = auth.create_user(email, password)?.ok_or_else(|| {
        io::Error::new(io::ErrorKind::AlreadyExists, "Email is already registered")
    })?;
    println!("Created Snatch account for {}", member.email);
    Ok(())
}

#[tokio::main]
async fn main() -> std::process::ExitCode {
    match run().await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            std::process::ExitCode::FAILURE
        }
    }
}

async fn run() -> MainResult<()> {
    #[cfg(feature = "standalone")]
    if std::env!("CARGO_BIN_NAME") == "snatch" {
        return standalone::run().await;
    }

    let root = env::var_os("SNATCH_WEB_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("apps/web/dist"));
    let config = auth_config_from_env();
    let write = env_enabled("SNATCH_RUST_API_DATABASE_WRITE");
    let mut args = env::args_os().skip(1);
    if let Some(command) = args.next() {
        if command == "--version" && args.next().is_none() {
            println!("snatch-api {}", std::env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        if command == "migrate" && args.next().is_none() {
            return migration::run(&root, write);
        }
        if command == "create-user" {
            return create_user(&root, config, write, args);
        }
        return Err(invalid_input("Usage: snatch-api [migrate | create-user <email>]").into());
    }
    serve(ServerConfig::from_env(root, config, write)?).await
}

async fn serve(settings: ServerConfig) -> MainResult<()> {
    let ServerConfig {
        root,
        config,
        write,
        database,
        host,
        port,
        seed_admin,
        cleanup_enabled,
        ai_enabled,
        outbound_enabled,
        rss_enabled,
        ingestion_enabled,
        ingestion_browser,
        storage_dir,
        ebook_enabled,
        local_only,
    } = settings;
    let rss_concurrency = worker_concurrency("SNATCH_RSS_CONCURRENCY")?;
    let ingestion_concurrency = worker_concurrency("SNATCH_INGESTION_CONCURRENCY")?;
    let root = tokio::fs::canonicalize(root).await?;
    if !tokio::fs::metadata(&root).await?.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Reader root must be a directory",
        )
        .into());
    }

    if seed_admin && !(config.single_user && write) {
        return Err(invalid_input(
            "Admin seeding requires single-user mode and SNATCH_RUST_API_DATABASE_WRITE=true",
        )
        .into());
    }
    if ingestion_enabled && !write {
        return Err(invalid_input(
            "Article ingestion requires SNATCH_RUST_API_DATABASE_WRITE=true",
        )
        .into());
    }
    if let Some(executable) = &ingestion_browser {
        if !cfg!(target_os = "linux") || !ingestion_enabled {
            return Err(invalid_input(
                "SNATCH_RUST_API_CHROMIUM requires Linux and SNATCH_RUST_API_INGESTION_WORKER=true",
            )
            .into());
        }
        if !executable.is_absolute()
            || !std::fs::metadata(executable).is_ok_and(|file| file.is_file())
        {
            return Err(invalid_input(
                "SNATCH_RUST_API_CHROMIUM must be an absolute Chromium executable path",
            )
            .into());
        }
    }
    if rss_enabled && !write {
        return Err(invalid_input(
            "RSS background polling requires SNATCH_RUST_API_DATABASE_WRITE=true",
        )
        .into());
    }
    if outbound_enabled && !write {
        return Err(invalid_input(
            "Outbound background work requires SNATCH_RUST_API_DATABASE_WRITE=true",
        )
        .into());
    }
    if ai_enabled && !write {
        return Err(invalid_input(
            "AI background work requires SNATCH_RUST_API_DATABASE_WRITE=true",
        )
        .into());
    }
    if ebook_enabled && (!write || storage_dir.is_none()) {
        return Err(invalid_input(
            "Ebook background work requires SNATCH_RUST_API_DATABASE_WRITE=true and SNATCH_RUST_API_STORAGE_DIR",
        )
        .into());
    }
    if cleanup_enabled && (!write || storage_dir.is_none()) {
        return Err(invalid_input(
            "Book cleanup requires SNATCH_RUST_API_DATABASE_WRITE=true and SNATCH_RUST_API_STORAGE_DIR",
        )
        .into());
    }
    let auth = open_auth(database.as_deref(), Some(&root), config, write)?;
    let book_storage = storage_dir
        .map(|path| -> MainResult<_> {
            let path = path.canonicalize()?;
            let books = path.join("books");
            if path.starts_with(&root) || root.starts_with(&books) {
                return Err(invalid_input("Book storage must be outside the Reader root").into());
            }
            Ok(Arc::new(books::BookStorage::open(&path)?))
        })
        .transpose()?;

    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let listener = TcpListener::bind((host, port)).await?;
    let address = listener.local_addr()?;
    if seed_admin {
        auth.as_ref()
            .expect("writes require a database path")
            .seed_admin(
                &env::var("ADMIN_EMAIL").unwrap_or_default(),
                &env::var("ADMIN_PASSWORD").unwrap_or_default(),
            )?;
    }
    let email = if local_only {
        email::EmailConfig::new(None, None, None)
    } else {
        email::EmailConfig::new(
            env::var("INBOUND_EMAIL_DOMAIN").ok().as_deref(),
            env::var("CLOUDFLARE_EMAIL_WEBHOOK_SECRET").ok().as_deref(),
            env::var("MAILGUN_SIGNING_KEY").ok().as_deref(),
        )
    };
    let ai_conn = ai_enabled
        .then(|| {
            auth.as_ref()
                .expect("writes require a database path")
                .write_connection()
        })
        .transpose()?;
    let outbound_conn = outbound_enabled
        .then(|| {
            auth.as_ref()
                .expect("writes require a database path")
                .write_connection()
        })
        .transpose()?;
    let rss_conn = rss_enabled
        .then(|| {
            auth.as_ref()
                .expect("writes require a database path")
                .write_connection()
        })
        .transpose()?;
    let ingestion_conn = ingestion_enabled
        .then(|| {
            auth.as_ref()
                .expect("writes require a database path")
                .write_connection()
        })
        .transpose()?;
    let ebook = if ebook_enabled {
        let storage = Arc::clone(
            book_storage
                .as_ref()
                .expect("ebook worker requires storage"),
        );
        storage.validate_library()?;
        let conn = auth
            .as_ref()
            .expect("writes require a database path")
            .write_connection()?;
        ebook_worker::validate_queue(&conn)?;
        Some((conn, storage))
    } else {
        None
    };
    let (stop_cleanup, cleanup_stop) = mpsc::channel();
    let cleanup = if cleanup_enabled {
        let conn = auth
            .as_ref()
            .expect("writes require a database path")
            .write_connection()?;
        let storage = Arc::clone(book_storage.as_ref().expect("cleanup requires storage"));
        Some(tokio::task::spawn_blocking(move || {
            book_cleanup::run(conn, &storage, cleanup_stop);
        }))
    } else {
        None
    };
    let (stop_ai, ai_stop) = mpsc::channel();
    let ai_worker = ai_conn.map(|conn| {
        tokio::task::spawn_blocking(move || ai::run_background(conn, address.port(), ai_stop))
    });
    let (stop_outbound, outbound_stop) = mpsc::channel();
    let outbound_worker = outbound_conn.map(|conn| {
        tokio::task::spawn_blocking(move || {
            outbound::run_background(conn, address.port(), outbound_stop)
        })
    });
    let (stop_rss, rss_stop) = oneshot::channel();
    let rss_worker = rss_conn.map(|conn| {
        tokio::task::spawn_blocking(move || {
            rss::run_background(conn, address.port(), rss_concurrency, rss_stop)
        })
    });
    let (stop_ingestion, ingestion_stop) = oneshot::channel();
    let ingestion_worker = ingestion_conn.map(|conn| {
        tokio::task::spawn_blocking(move || {
            use ingestion_worker::BrowserMode;
            let browser = match ingestion_browser {
                Some(path) => BrowserMode::Chromium(path),
                None if local_only => BrowserMode::Disabled,
                None => BrowserMode::ExternalWorker,
            };
            ingestion_worker::run(
                conn,
                address.port(),
                browser,
                ingestion_concurrency,
                ingestion_stop,
            )
        })
    });
    let (stop_ebook, ebook_stop) = mpsc::channel();
    let ebook_worker = ebook.map(|(conn, storage)| {
        let runtime = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || ebook_worker::run(conn, &storage, ebook_stop, runtime))
    });
    let app = http::app(root, auth, address.port(), email, book_storage, local_only);
    println!("Snatch Rust API listening on http://{}", address);
    let server = axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            tokio::select! {
                _ = terminate.recv() => {},
                _ = interrupt.recv() => {},
            }
            let _ = stop_cleanup.send(());
            let _ = stop_ai.send(());
            let _ = stop_outbound.send(());
            let _ = stop_rss.send(());
            let _ = stop_ingestion.send(());
            let _ = stop_ebook.send(());
        })
        .await;
    if let Some(cleanup) = cleanup {
        cleanup.await?;
    }
    if let Some(ai_worker) = ai_worker {
        ai_worker.await?;
    }
    if let Some(outbound_worker) = outbound_worker {
        outbound_worker.await?;
    }
    if let Some(rss_worker) = rss_worker {
        rss_worker.await?;
    }
    if let Some(ebook_worker) = ebook_worker {
        ebook_worker.await?;
    }
    if let Some(ingestion_worker) = ingestion_worker {
        ingestion_worker.await?;
    }
    server?;
    Ok(())
}
