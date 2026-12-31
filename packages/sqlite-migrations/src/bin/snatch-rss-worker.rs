use std::{error::Error, io, path::PathBuf, process::ExitCode};

use serde::Deserialize;
use snatch_sqlite_migrations::{
    open_database,
    rss::{self, PollKey, PollResult},
};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Claim {
        key: PollKey,
    },
    Finish {
        key: PollKey,
        token: String,
        result: Option<PollResult>,
    },
}

fn run() -> Result<(), Box<dyn Error>> {
    let database = PathBuf::from(std::env::args_os().nth(1).ok_or("Missing SQLite path")?);
    let request = serde_json::from_reader(io::stdin().lock())?;
    let mut conn = open_database(&database)?;
    match request {
        Request::Claim { key } => {
            let job = rss::claim(&mut conn, &key)?;
            serde_json::to_writer(io::stdout().lock(), &job)?;
        }
        Request::Finish { key, token, result } => rss::finish(&mut conn, &key, &token, result)?,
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
