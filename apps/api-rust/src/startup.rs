use std::{env, net::Ipv4Addr, path::PathBuf};

use snatch_api::auth::AuthConfig;

use crate::{MainResult, env_enabled, invalid_input};

pub struct ServerConfig {
    pub root: PathBuf,
    pub config: AuthConfig,
    pub write: bool,
    pub database: Option<PathBuf>,
    pub host: Ipv4Addr,
    pub port: u16,
    pub seed_admin: bool,
    pub cleanup_enabled: bool,
    pub ai_enabled: bool,
    pub outbound_enabled: bool,
    pub rss_enabled: bool,
    pub ingestion_enabled: bool,
    pub ingestion_browser: Option<PathBuf>,
    pub storage_dir: Option<PathBuf>,
    pub ebook_enabled: bool,
    pub local_only: bool,
}

impl ServerConfig {
    pub fn from_env(root: PathBuf, config: AuthConfig, write: bool) -> MainResult<Self> {
        let host = match env::var("SNATCH_RUST_API_HOST") {
            Ok(host) => host
                .parse::<Ipv4Addr>()
                .map_err(|_| invalid_input("SNATCH_RUST_API_HOST must be an IPv4 address"))?,
            Err(env::VarError::NotPresent) => Ipv4Addr::LOCALHOST,
            Err(error) => return Err(error.into()),
        };
        let port = env::var("SNATCH_RUST_API_PORT")
            .unwrap_or_else(|_| "3000".into())
            .parse::<u16>()?;
        Ok(Self {
            root,
            config,
            write,
            database: env_path("SNATCH_RUST_API_DATABASE_PATH"),
            host,
            port,
            seed_admin: env_enabled("SNATCH_RUST_API_SEED_ADMIN"),
            cleanup_enabled: env_enabled("SNATCH_RUST_API_BOOK_CLEANUP"),
            ai_enabled: env_enabled("SNATCH_RUST_API_AI_WORKER"),
            outbound_enabled: env_enabled("SNATCH_RUST_API_OUTBOUND_WORKER"),
            rss_enabled: env_enabled("SNATCH_RUST_API_RSS_WORKER"),
            ingestion_enabled: env_enabled("SNATCH_RUST_API_INGESTION_WORKER"),
            ingestion_browser: env_path("SNATCH_RUST_API_CHROMIUM"),
            storage_dir: env_path("SNATCH_RUST_API_STORAGE_DIR"),
            ebook_enabled: env_enabled("SNATCH_RUST_API_EBOOK_WORKER"),
            local_only: false,
        })
    }

    #[cfg(feature = "standalone")]
    pub fn local(root: PathBuf, data: PathBuf, config: AuthConfig, port: u16) -> Self {
        Self {
            root,
            config,
            write: true,
            database: Some(data.join("snatch.sqlite")),
            host: Ipv4Addr::LOCALHOST,
            port,
            seed_admin: false,
            cleanup_enabled: true,
            ai_enabled: true,
            outbound_enabled: true,
            rss_enabled: true,
            ingestion_enabled: true,
            ingestion_browser: env_path("SNATCH_RUST_API_CHROMIUM"),
            storage_dir: Some(data),
            ebook_enabled: true,
            local_only: true,
        }
    }
}

fn env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name).map(PathBuf::from)
}
