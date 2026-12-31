mod feed_fetch;
mod http;
mod items;
mod sources;

use snatch_api::auth::{Auth, AuthConfig, DatabaseAccess};
use std::{env, io, path::PathBuf};
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = env::var_os("SNATCH_WEB_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("apps/web/dist"));
    let port = env::var("SNATCH_RUST_API_PORT")
        .unwrap_or_else(|_| "3000".into())
        .parse::<u16>()?;
    let root = tokio::fs::canonicalize(root).await?;
    if !tokio::fs::metadata(&root).await?.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Reader root must be a directory",
        )
        .into());
    }

    let database_path = env::var_os("SNATCH_RUST_API_DATABASE_PATH");
    let access = if env::var("SNATCH_RUST_API_DATABASE_WRITE").as_deref() == Ok("true") {
        if database_path.is_none() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "SQLite writes require SNATCH_RUST_API_DATABASE_PATH",
            )
            .into());
        }
        DatabaseAccess::ReadWrite
    } else {
        DatabaseAccess::ReadOnly
    };
    let auth = database_path
        .map(|path| {
            let path = PathBuf::from(path).canonicalize()?;
            if path.starts_with(&root) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "SQLite file must be outside the Reader root",
                )
                .into());
            }
            Auth::open_with_access(
                &path,
                AuthConfig {
                    single_user: env::var("SINGLE_USER_MODE").as_deref() != Ok("false"),
                    allow_signup: env::var("ALLOW_SIGNUP").as_deref() == Ok("true"),
                    auto_login: env::var("AUTO_LOGIN_SINGLE_USER").as_deref() == Ok("true"),
                },
                access,
            )
        })
        .transpose()?;

    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
    let address = listener.local_addr()?;
    println!("Snatch Rust API listening on http://{}", address);
    axum::serve(listener, http::app(root, auth, address.port()))
        .with_graceful_shutdown(async move {
            tokio::select! {
                _ = terminate.recv() => {},
                _ = interrupt.recv() => {},
            }
        })
        .await?;
    Ok(())
}
