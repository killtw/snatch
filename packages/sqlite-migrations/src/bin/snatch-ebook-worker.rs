use std::{error::Error, io, path::PathBuf, process::ExitCode};

use serde::Deserialize;
use snatch_sqlite_migrations::{
    ebook_jobs::{Lease, Output, claim, finish},
    open_database,
};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Claim,
    Finish {
        lease: Lease,
        result: Option<Output>,
    },
}

fn run() -> Result<(), Box<dyn Error>> {
    let path = PathBuf::from(std::env::args_os().nth(1).ok_or("Missing SQLite path")?);
    let request = serde_json::from_reader(io::stdin().lock())?;
    let mut conn = open_database(&path)?;
    let stdout = io::stdout().lock();
    match request {
        Request::Claim => serde_json::to_writer(stdout, &claim(&mut conn)?)?,
        Request::Finish { lease, result } => {
            serde_json::to_writer(stdout, &finish(&mut conn, &lease, result)?)?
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
