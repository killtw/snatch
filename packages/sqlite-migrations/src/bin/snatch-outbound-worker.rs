use std::{error::Error, io, path::PathBuf, process::ExitCode};

use serde::Deserialize;
use snatch_sqlite_migrations::{
    open_database,
    outbound::{self, Lease},
};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Claim,
    Finish { lease: Lease, delivered: bool },
}

fn run() -> Result<(), Box<dyn Error>> {
    let database = PathBuf::from(std::env::args_os().nth(1).ok_or("Missing SQLite path")?);
    let request = serde_json::from_reader(io::stdin().lock())?;
    let mut conn = open_database(&database)?;
    match request {
        Request::Claim => {
            let claim = outbound::claim(&mut conn)?;
            serde_json::to_writer(io::stdout().lock(), &claim)?;
        }
        Request::Finish { lease, delivered } => outbound::finish(&conn, &lease, delivered)?,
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
