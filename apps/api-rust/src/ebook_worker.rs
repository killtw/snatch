use std::{
    io,
    sync::mpsc::{Receiver, RecvTimeoutError},
    time::Duration,
};

use rusqlite::Connection;
use snatch_sqlite_migrations::ebook_jobs::{Claim, Output, claim, finish};
use tokio::runtime::Handle;

use crate::{
    book_format::{self, ExtractedBook},
    books::{BookStorage, PendingCover},
};

pub fn run(mut conn: Connection, storage: &BookStorage, stop: Receiver<()>, runtime: Handle) {
    let mut delay = Duration::ZERO;
    while stop.recv_timeout(delay) == Err(RecvTimeoutError::Timeout) {
        delay = match extract_one(&mut conn, storage, &runtime) {
            Ok(true) => Duration::ZERO,
            Ok(false) => Duration::from_secs(1),
            Err(_) => {
                eprintln!("Could not process a SQLite ebook job");
                Duration::from_secs(1)
            }
        };
    }
}

fn extract_one(
    conn: &mut Connection,
    storage: &BookStorage,
    runtime: &Handle,
) -> rusqlite::Result<bool> {
    let Some(job) = claim(conn)? else {
        return Ok(false);
    };
    let (result, cover) = if job.should_extract {
        extract(storage, &job, runtime)
            .map_or((None, None), |(output, cover)| (Some(output), cover))
    } else {
        (None, None)
    };
    if finish(conn, &job.lease, result)?
        && let Some(cover) = cover
    {
        cover.commit();
    }
    Ok(true)
}

fn extract(
    storage: &BookStorage,
    job: &Claim,
    runtime: &Handle,
) -> Option<(Output, Option<PendingCover>)> {
    let lease = &job.lease;
    let (file, directory) = storage
        .extraction_input(&lease.tenant_id, &lease.item_id)
        .ok()?;
    let meta = file.metadata().ok()?;
    let size = u64::try_from(job.byte_length).ok()?;
    if !meta.is_file() || meta.len() != size || !(1..=1024 * 1024 * 1024).contains(&size) {
        return None;
    }
    let ExtractedBook {
        title,
        author,
        text,
        cover,
    } = match job.kind.as_str() {
        "pdf" => runtime.block_on(book_format::extract_pdf(file)),
        "epub" => book_format::extract_epub(file),
        _ => None,
    }?;
    let cover_type = cover.as_ref().map(|cover| cover.mime.to_owned());
    let pending = cover
        .map(|cover| BookStorage::write_cover(directory, &lease.token, &cover.bytes))
        .transpose()
        .ok()?;
    Some((
        Output {
            title,
            author,
            text,
            cover_type,
        },
        pending,
    ))
}

pub fn validate_queue(conn: &Connection) -> Result<(), io::Error> {
    conn.prepare(
        "SELECT j.available_at, j.lease_until, j.lease_token, j.attempts, b.cover_key
                  FROM ebook_jobs j JOIN ebooks b USING (tenant_id, item_id)",
    )
    .map(|_| ())
    .map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "Ebook background work requires a migrated database",
        )
    })
}
