use std::{error::Error, io, path::PathBuf, process::ExitCode};

use serde::Deserialize;
use snatch_sqlite_migrations::{
    ai_jobs::{self, Disposition, Lease, Output},
    open_database,
};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Claim,
    Complete {
        lease: Lease,
        revision: String,
        result: Output,
    },
    Discard {
        lease: Lease,
        disposition: Disposition,
    },
}

fn run() -> Result<(), Box<dyn Error>> {
    let path = PathBuf::from(std::env::args_os().nth(1).ok_or("Missing SQLite path")?);
    let request = serde_json::from_reader(io::stdin().lock())?;
    let mut conn = open_database(&path)?;
    match request {
        Request::Claim => serde_json::to_writer(io::stdout().lock(), &ai_jobs::claim(&conn)?)?,
        Request::Complete {
            lease,
            revision,
            result,
        } => serde_json::to_writer(
            io::stdout().lock(),
            &ai_jobs::complete(&mut conn, &lease, &revision, result)?,
        )?,
        Request::Discard { lease, disposition } => {
            ai_jobs::discard(&mut conn, &lease, disposition)?
        }
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("{err}");
            ExitCode::FAILURE
        }
    }
}
