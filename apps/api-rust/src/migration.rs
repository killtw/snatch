use std::{env, fs, io, path::Path};

use snatch_sqlite_migrations::{Migration, migrate_no_follow};

use crate::{MainResult, invalid_input};

const MIGRATIONS: &[Migration<'_>] = include!(concat!(std::env!("OUT_DIR"), "/migrations.rs"));

pub fn run(root: &Path, write: bool) -> MainResult<()> {
    if !write {
        return Err(invalid_input("Set SNATCH_RUST_API_DATABASE_WRITE=true to migrate").into());
    }
    let path = env::var_os("SNATCH_RUST_API_DATABASE_PATH")
        .ok_or_else(|| invalid_input("Set SNATCH_RUST_API_DATABASE_PATH to migrate"))?;
    command(Path::new(&path), Some(root))
}

pub fn command(path: &Path, root: Option<&Path>) -> MainResult<()> {
    migrate(path, root)?;
    println!("SQLite migrations are up to date");
    Ok(())
}

pub fn migrate(path: &Path, root: Option<&Path>) -> MainResult<()> {
    let last = path
        .as_os_str()
        .as_encoded_bytes()
        .rsplit(|&byte| byte == b'/')
        .next();
    let name = path
        .file_name()
        .filter(|name| path.is_absolute() && last == Some(name.as_encoded_bytes()))
        .ok_or_else(|| invalid_input("Expected an absolute SQLite file path"))?;
    let parent = path
        .parent()
        .expect("absolute file path has a parent")
        .canonicalize()?;
    let path = parent.join(name);
    if let Some(root) = root {
        match root.canonicalize() {
            Ok(root) if path.starts_with(&root) => {
                return Err(invalid_input("SQLite file must be outside the Reader root").into());
            }
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }

    match path.symlink_metadata() {
        Ok(metadata) if metadata.is_file() => migrate_no_follow(&path, MIGRATIONS)?,
        Ok(_) => return Err(invalid_input("Expected a regular SQLite file, not a symlink").into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            for suffix in ["-journal", "-wal", "-shm"] {
                let mut sidecar = path.as_os_str().to_owned();
                sidecar.push(suffix);
                match fs::symlink_metadata(sidecar) {
                    Ok(_) => {
                        return Err(
                            invalid_input("SQLite sidecar exists without a database").into()
                        );
                    }
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error.into()),
                }
            }
            let staged = tempfile::NamedTempFile::new_in(&parent)?;
            migrate_no_follow(staged.path(), MIGRATIONS)?;
            staged.as_file().sync_all()?;
            staged.persist_noclobber(&path)?;
        }
        Err(error) => return Err(error.into()),
    }
    Ok(())
}
