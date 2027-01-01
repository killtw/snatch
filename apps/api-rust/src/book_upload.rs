use std::{io, time::Duration};

use axum::body::Body;
use http_body_util::BodyExt;
use rusqlite::{TransactionBehavior, params};
use snatch_api::auth::Auth;
use snatch_article::transport::BodyError;
use tempfile::TempDir;
use tokio::{fs::File, io::AsyncWriteExt, time::timeout};
use url::Url;
use uuid::Uuid;

use crate::{book_format, books::BookStorage, feed_fetch::ResourceTransport};

const TRANSFER_TIMEOUT: Duration = Duration::from_secs(120);

pub enum UploadError {
    TooLarge,
    InvalidBook,
    TimedOut,
    Download,
    Internal,
}

impl From<io::Error> for UploadError {
    fn from(_: io::Error) -> Self {
        Self::Internal
    }
}

impl From<rusqlite::Error> for UploadError {
    fn from(_: rusqlite::Error) -> Self {
        Self::Internal
    }
}

pub fn limit() -> Option<u64> {
    let raw = std::env::var_os("MAX_UPLOAD_MB");
    let value = match raw.as_deref() {
        None => 100.0,
        Some(raw) if raw.is_empty() => 100.0,
        Some(raw) => raw.to_str()?.trim().parse::<f64>().ok()?,
    };
    ((1.0..=1024.0).contains(&value) && value.fract() == 0.0).then_some(value as u64 * 1024 * 1024)
}

pub struct StagedBook {
    directory: TempDir,
    size: u64,
}

impl StagedBook {
    async fn stage() -> Result<(TempDir, File), UploadError> {
        let (directory, file) = tokio::task::spawn_blocking(|| -> io::Result<_> {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

            let directory = tempfile::Builder::new()
                .prefix("snatch-book-")
                .permissions(std::fs::Permissions::from_mode(0o700))
                .tempdir_in(std::env::temp_dir().canonicalize()?)?;
            let file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(directory.path().join("original"))?;
            Ok((directory, file))
        })
        .await
        .map_err(|_| UploadError::Internal)??;
        Ok((directory, File::from_std(file)))
    }

    pub async fn receive(mut body: Body, limit: u64) -> Result<Self, UploadError> {
        let (directory, mut file) = Self::stage().await?;
        let size = timeout(TRANSFER_TIMEOUT, async {
            let mut size = 0;
            while let Some(frame) = body.frame().await {
                let frame = frame.map_err(|_| UploadError::Internal)?;
                if let Ok(data) = frame.into_data() {
                    size += data.len() as u64;
                    if size > limit {
                        return Err(UploadError::TooLarge);
                    }
                    file.write_all(&data).await?;
                }
            }
            file.flush().await?;
            Ok(size)
        })
        .await
        .map_err(|_| UploadError::TimedOut)??;
        Ok(Self { directory, size })
    }

    pub async fn download(url: Url, limit: u64, api_port: u16) -> Result<(Self, Url), UploadError> {
        let transport = ResourceTransport::new(api_port).ok_or(UploadError::Download)?;
        let (directory, mut file) = Self::stage().await?;
        let (url, status) = transport
            .download_to(url, limit as usize, &mut file)
            .await
            .map_err(|error| {
                match error
                    .get_ref()
                    .and_then(|cause| cause.downcast_ref::<BodyError>())
                {
                    Some(BodyError::Limit(_)) => UploadError::TooLarge,
                    Some(BodyError::Write(_)) => UploadError::Internal,
                    None => UploadError::Download,
                }
            })?;
        if !status.is_success() {
            return Err(UploadError::Download);
        }
        file.flush().await?;
        let size = file.metadata().await?.len();
        Ok((Self { directory, size }, url))
    }

    pub async fn save(
        self,
        auth: Auth,
        storage: &BookStorage,
        tenant: String,
        raw_name: Option<&str>,
        source_url: &str,
    ) -> Result<String, UploadError> {
        let path = self.directory.path().join("original");
        let format = book_format::validate(&path)
            .await?
            .ok_or(UploadError::InvalidBook)?;
        let kind = format.kind();
        let name = filename(raw_name, kind);
        let id = Uuid::new_v4().to_string();
        let (pending, output) = storage.create_original(&tenant, id.clone())?;
        timeout(TRANSFER_TIMEOUT, async {
            let mut input = File::open(path).await?;
            let mut output = File::from_std(output);
            if tokio::io::copy(&mut input, &mut output).await? != self.size {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Incomplete book transfer",
                ));
            }
            output.flush().await
        })
        .await
        .map_err(|_| UploadError::TimedOut)??;
        let source_url = source_url.to_owned();
        tokio::task::spawn_blocking(move || {
            pending.publish()?;
            let mut conn = auth.write_connection().map_err(|_| UploadError::Internal)?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute(
                "INSERT INTO items (tenant_id, id, kind, url, title) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![tenant, id, kind, source_url, name],
            )?;
            tx.execute(
                "INSERT INTO ebooks (tenant_id, item_id, filename, byte_length, page_count) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![tenant, id, name, self.size as i64, format.page_count()],
            )?;
            tx.execute("INSERT INTO ebook_jobs (tenant_id, item_id) VALUES (?1, ?2)", params![tenant, id])?;
            tx.commit()?;
            pending.commit();
            Ok(id)
        })
        .await
        .map_err(|_| UploadError::Internal)?
    }
}

fn filename(raw_name: Option<&str>, kind: &str) -> String {
    let decoded = raw_name
        .and_then(book_format::decode_uri_component)
        .unwrap_or_default();
    let basename = decoded.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean = basename
        .chars()
        .filter(|&ch| {
            !ch.is_control() && !matches!(ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .collect::<String>();
    let name = String::from_utf16_lossy(
        &clean
            .trim_matches(|ch: char| (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}')
            .encode_utf16()
            .take(255)
            .collect::<Vec<_>>(),
    );
    if let Some((base, extension)) = name.rsplit_once('.') {
        if !base.is_empty() && extension.eq_ignore_ascii_case(kind) {
            return name;
        }
        if extension.eq_ignore_ascii_case("pdf") || extension.eq_ignore_ascii_case("epub") {
            return with_extension(base, kind);
        }
    }
    with_extension(&name, kind)
}

fn with_extension(base: &str, kind: &str) -> String {
    let base = base.trim_end_matches(['.', ' ']);
    let base = if base.is_empty() { "book" } else { base };
    format!("{base}.{kind}")
}
