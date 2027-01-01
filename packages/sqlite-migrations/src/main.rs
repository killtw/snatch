use std::{error::Error, fs, path::PathBuf, process::ExitCode};

use snatch_sqlite_migrations::{Migration, migrate};

type RunResult<T> = Result<T, Box<dyn Error + Send + Sync>>;

fn run() -> RunResult<()> {
    let mut args = std::env::args_os().skip(1);
    let database = PathBuf::from(
        args.next()
            .ok_or("Usage: snatch-sqlite-migrations DATABASE [SQL_FILE ...]")?,
    );
    let files = args
        .map(|file| {
            let path = PathBuf::from(file);
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("Invalid migration filename")?;
            let sql = fs::read_to_string(&path).map_err(|err| format!("{name}: {err}"))?;
            Ok((name.to_owned(), sql))
        })
        .collect::<RunResult<Vec<_>>>()?;
    let migrations: Vec<_> = files
        .iter()
        .map(|(name, sql)| Migration { name, sql })
        .collect();
    migrate(&database, &migrations)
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
