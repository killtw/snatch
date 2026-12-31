use std::{error::Error, io, path::PathBuf, process::ExitCode};

use serde::{Deserialize, Serialize};
use snatch_sqlite_migrations::{
    ingestion::{self, Claim, FetchResult},
    open_database,
};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Claim {
        lease_ms: u64,
    },
    Finish {
        job: Claim,
        result: Option<FetchResult>,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Claimed {
    should_fetch: bool,
    job: Claim,
}

fn run() -> Result<(), Box<dyn Error>> {
    let database = PathBuf::from(std::env::args_os().nth(1).ok_or("Missing SQLite path")?);
    let request = serde_json::from_reader(io::stdin().lock())?;
    let mut conn = open_database(&database)?;
    match request {
        Request::Claim { lease_ms } => {
            let job = ingestion::claim(&mut conn, lease_ms)?;
            let response = job.map(|job| Claimed {
                should_fetch: job.should_fetch(),
                job,
            });
            serde_json::to_writer(io::stdout().lock(), &response)?;
        }
        Request::Finish { job, result } => ingestion::finish(&mut conn, &job, result)?,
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
