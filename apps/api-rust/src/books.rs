use std::{
    ffi::{CStr, CString},
    fs::File,
    io::{self, Write},
    os::fd::AsFd,
    path::Path,
};

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use rustix::{
    fs::{AtFlags, CWD, Dir, Mode, OFlags, mkdirat, openat, renameat, unlinkat},
    io::Errno,
};
use serde_json::{Value, json};

const FILENAME_ESCAPE: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~');

pub struct Book {
    id: String,
    kind: String,
    title: String,
    filename: String,
    author: Option<String>,
    page: Option<i64>,
    cfi: Option<String>,
    page_count: Option<i64>,
    cover_type: Option<String>,
    cover_key: Option<String>,
}

impl Book {
    pub fn into_json(self) -> Value {
        json!({
            "id": self.id, "kind": self.kind, "title": self.title, "filename": self.filename,
            "author": self.author, "page": self.page, "cfi": self.cfi,
            "pageCount": self.page_count, "hasCover": self.cover_type.is_some(),
        })
    }

    pub fn asset(&self, variant: AssetVariant) -> Option<BookAsset> {
        match variant {
            AssetVariant::Original => {
                let mime = match self.kind.as_str() {
                    "pdf" => "application/pdf",
                    "epub" => "application/epub+zip",
                    _ => return None,
                };
                let kind = &self.kind;
                let name = utf8_percent_encode(&self.filename, FILENAME_ESCAPE);
                Some(BookAsset {
                    name: "original".into(),
                    mime,
                    attachment: Some(format!(
                        "attachment; filename=\"book.{kind}\"; filename*=UTF-8''{name}"
                    )),
                })
            }
            AssetVariant::Cover => {
                let mime = match self.cover_type.as_deref()? {
                    "image/png" => "image/png",
                    "image/jpeg" => "image/jpeg",
                    "image/gif" => "image/gif",
                    "image/webp" => "image/webp",
                    _ => return None,
                };
                let name = match self.cover_key.as_deref() {
                    None | Some("") => "cover".into(),
                    Some(key) if path_component(key) => format!("cover.{key}"),
                    Some(_) => return None,
                };
                Some(BookAsset {
                    name,
                    mime,
                    attachment: None,
                })
            }
        }
    }
}

pub enum AssetVariant {
    Original,
    Cover,
}

pub struct BookAsset {
    name: String,
    pub mime: &'static str,
    pub attachment: Option<String>,
}

pub struct BookStorage(File);

pub struct PendingCover {
    directory: File,
    name: String,
    committed: bool,
}

impl PendingCover {
    pub fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for PendingCover {
    fn drop(&mut self) {
        if !self.committed {
            let _ = unlinkat(&self.directory, self.name.as_str(), AtFlags::empty());
        }
    }
}

pub struct PendingOriginal {
    tenant: File,
    directory: File,
    id: String,
    committed: bool,
}

impl PendingOriginal {
    pub fn publish(&self) -> io::Result<()> {
        renameat(&self.directory, "pending", &self.directory, "original")?;
        Ok(())
    }

    pub fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for PendingOriginal {
    fn drop(&mut self) {
        if !self.committed {
            let _ = unlinkat(&self.directory, "pending", AtFlags::empty());
            let _ = unlinkat(&self.directory, "original", AtFlags::empty());
            let _ = unlinkat(&self.tenant, &self.id, AtFlags::REMOVEDIR);
        }
    }
}

fn path_component(name: &str) -> bool {
    !matches!(name, "" | "." | "..") && !name.contains(['/', '\\', ':', '\0'])
}

impl BookStorage {
    const DIRECTORY: OFlags = OFlags::RDONLY
        .union(OFlags::DIRECTORY)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::CLOEXEC);

    pub fn open(root: &Path) -> io::Result<Self> {
        Ok(Self(
            openat(CWD, root, Self::DIRECTORY, Mode::empty())?.into(),
        ))
    }

    pub fn validate_library(&self) -> io::Result<()> {
        match openat(&self.0, "books", Self::DIRECTORY, Mode::empty()) {
            Ok(_) | Err(Errno::NOENT) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    fn directory(&self, tenant: &str, id: &str) -> rustix::io::Result<File> {
        if !path_component(tenant) || !path_component(id) {
            return Err(Errno::INVAL);
        }
        let books = openat(&self.0, "books", Self::DIRECTORY, Mode::empty())?;
        let tenant = openat(&books, tenant, Self::DIRECTORY, Mode::empty())?;
        Ok(openat(&tenant, id, Self::DIRECTORY, Mode::empty())?.into())
    }

    pub fn extraction_input(&self, tenant: &str, id: &str) -> io::Result<(File, File)> {
        let directory = self.directory(tenant, id)?;
        Ok((Self::open_asset(&directory, "original")?, directory))
    }

    pub fn write_cover(directory: File, token: &str, bytes: &[u8]) -> io::Result<PendingCover> {
        if !path_component(token) {
            return Err(Errno::INVAL.into());
        }
        let name = format!("cover.{token}");
        let mut file = File::from(openat(
            &directory,
            name.as_str(),
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC | OFlags::NOFOLLOW,
            Mode::RUSR | Mode::WUSR,
        )?);
        let pending = PendingCover {
            directory,
            name,
            committed: false,
        };
        file.write_all(bytes)?;
        Ok(pending)
    }

    fn open_asset(directory: &File, name: &str) -> rustix::io::Result<File> {
        Ok(openat(
            directory,
            name,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
            Mode::empty(),
        )?
        .into())
    }

    pub fn remove(&self, tenant: &str, id: &str) -> io::Result<()> {
        if !path_component(tenant) || !path_component(id) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid book path",
            ));
        }
        let books = match openat(&self.0, "books", Self::DIRECTORY, Mode::empty()) {
            Ok(books) => books,
            Err(Errno::NOENT) => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        let tenant = match openat(&books, tenant, Self::DIRECTORY, Mode::empty()) {
            Ok(tenant) => tenant,
            Err(Errno::NOENT) => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        Self::remove_entry(&tenant, &CString::new(id)?).map_err(Into::into)
    }

    fn remove_entry(parent: impl AsFd, name: &CStr) -> rustix::io::Result<()> {
        let flags = match openat(&parent, name, Self::DIRECTORY, Mode::empty()) {
            Ok(directory) => {
                for entry in Dir::read_from(&directory)? {
                    let entry = entry?;
                    let child = entry.file_name();
                    if !matches!(child.to_bytes(), b"." | b"..") {
                        Self::remove_entry(&directory, child)?;
                    }
                }
                AtFlags::REMOVEDIR
            }
            Err(Errno::NOENT) => return Ok(()),
            Err(Errno::NOTDIR | Errno::LOOP) => AtFlags::empty(),
            Err(error) => return Err(error),
        };
        match unlinkat(parent, name, flags) {
            Ok(()) | Err(Errno::NOENT) => Ok(()),
            Err(error) => Err(error),
        }
    }

    pub fn create_original(&self, tenant: &str, id: String) -> io::Result<(PendingOriginal, File)> {
        if !path_component(tenant) || !path_component(&id) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid book path",
            ));
        }
        let private = Mode::RUSR | Mode::WUSR | Mode::XUSR;
        let ensure_directory = |parent: &File, name: &str| -> io::Result<File> {
            match mkdirat(parent, name, private) {
                Ok(()) | Err(Errno::EXIST) => (),
                Err(error) => return Err(error.into()),
            }
            Ok(openat(parent, name, Self::DIRECTORY, Mode::empty())?.into())
        };
        let books = ensure_directory(&self.0, "books")?;
        let tenant = ensure_directory(&books, tenant)?;
        mkdirat(&tenant, &id, private)?;
        let directory = match openat(&tenant, &id, Self::DIRECTORY, Mode::empty()) {
            Ok(directory) => File::from(directory),
            Err(error) => {
                let _ = unlinkat(&tenant, &id, AtFlags::REMOVEDIR);
                return Err(error.into());
            }
        };
        let pending = PendingOriginal {
            tenant,
            directory,
            id,
            committed: false,
        };
        let file = openat(
            &pending.directory,
            "pending",
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC | OFlags::NOFOLLOW,
            Mode::RUSR | Mode::WUSR,
        )?;
        Ok((pending, file.into()))
    }

    pub fn get(
        &self,
        tenant: &str,
        id: &str,
        asset: &BookAsset,
    ) -> io::Result<Option<(File, u64)>> {
        if !path_component(tenant) || !path_component(id) {
            return Ok(None);
        }
        let file = match self
            .directory(tenant, id)
            .and_then(|directory| Self::open_asset(&directory, &asset.name))
        {
            Ok(file) => file,
            Err(Errno::NOENT | Errno::NOTDIR | Errno::LOOP | Errno::NAMETOOLONG) => {
                return Ok(None);
            }
            Err(error) => return Err(error.into()),
        };
        let metadata = file.metadata()?;
        Ok(metadata.is_file().then_some((file, metadata.len())))
    }
}

pub enum Progress {
    Page(u32),
    Cfi(String),
}

impl Progress {
    pub fn parse(value: Value) -> Option<Self> {
        let object = value.as_object()?;
        if object.len() != 1 {
            return None;
        }
        if let Some(page) = object.get("page").and_then(Value::as_f64)
            && (1.0..=100_000.0).contains(&page)
            && page.fract() == 0.0
        {
            return Some(Self::Page(page as u32));
        }
        let cfi = object.get("cfi")?.as_str()?;
        let position = cfi.strip_prefix("epubcfi(")?.strip_suffix(')')?;
        (!position.is_empty() && cfi.chars().count() <= 2048 && !cfi.chars().any(char::is_control))
            .then(|| Self::Cfi(cfi.to_owned()))
    }
}

pub enum ProgressUpdate {
    Saved(Value),
    Missing,
    Mismatch,
}

pub fn get(conn: &Connection, tenant_id: &str, id: &str) -> rusqlite::Result<Option<Book>> {
    conn.query_row(
        "SELECT i.id, i.kind, i.title, b.filename, b.author, b.page, b.cfi, b.page_count,
                b.cover_type, b.cover_key
           FROM ebooks b JOIN items i ON i.tenant_id = b.tenant_id AND i.id = b.item_id
          WHERE b.tenant_id = ?1 AND b.item_id = ?2",
        params![tenant_id, id],
        |row| {
            Ok(Book {
                id: row.get(0)?,
                kind: row.get(1)?,
                title: row.get(2)?,
                filename: row.get(3)?,
                author: row.get(4)?,
                page: row.get(5)?,
                cfi: row.get(6)?,
                page_count: row.get(7)?,
                cover_type: row.get(8)?,
                cover_key: row.get(9)?,
            })
        },
    )
    .optional()
}

pub fn save_progress(
    conn: &mut Connection,
    tenant_id: &str,
    id: &str,
    progress: Progress,
) -> rusqlite::Result<ProgressUpdate> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(book) = get(&tx, tenant_id, id)? else {
        return Ok(ProgressUpdate::Missing);
    };
    let (page, cfi) = match (progress, book.kind.as_str(), book.page_count) {
        (Progress::Page(page), "pdf", Some(page_count)) if i64::from(page) <= page_count => {
            tx.execute(
                "UPDATE items SET progress = ?3 WHERE tenant_id = ?1 AND id = ?2",
                params![tenant_id, id, f64::from(page) / page_count as f64],
            )?;
            (Some(page), None)
        }
        (Progress::Cfi(cfi), "epub", _) => (None, Some(cfi)),
        _ => return Ok(ProgressUpdate::Mismatch),
    };
    tx.execute(
        "UPDATE ebooks SET page = ?3, cfi = ?4 WHERE tenant_id = ?1 AND item_id = ?2",
        params![tenant_id, id, page, cfi],
    )?;
    tx.commit()?;
    Ok(ProgressUpdate::Saved(json!({ "page": page, "cfi": cfi })))
}
