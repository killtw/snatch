use std::{
    sync::mpsc::{Receiver, RecvTimeoutError},
    time::Duration,
};

use rusqlite::Connection;
use snatch_sqlite_migrations::book_cleanup::{claim, finish};

use crate::books::BookStorage;

pub fn run(mut conn: Connection, storage: &BookStorage, stop: Receiver<()>) {
    let mut delay = Duration::ZERO;
    while stop.recv_timeout(delay) == Err(RecvTimeoutError::Timeout) {
        delay = match clean_one(&mut conn, storage) {
            Ok(true) => Duration::ZERO,
            Ok(false) => Duration::from_secs(1),
            Err(_) => {
                eprintln!("Could not process a SQLite book cleanup job");
                Duration::from_secs(1)
            }
        };
    }
}

fn clean_one(conn: &mut Connection, storage: &BookStorage) -> rusqlite::Result<bool> {
    let Some(lease) = claim(conn)? else {
        return Ok(false);
    };
    let removed = storage.remove(&lease.tenant_id, &lease.id).is_ok();
    finish(conn, &lease, removed)?;
    Ok(true)
}
