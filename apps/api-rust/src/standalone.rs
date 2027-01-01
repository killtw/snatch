use std::{
    env, fs,
    io::{self, BufRead, IsTerminal, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
};

use rustix::{
    process::geteuid,
    termios::{LocalModes, OptionalActions, Termios, tcgetattr, tcsetattr},
};
use snatch_api::auth::{Auth, AuthConfig, DatabaseAccess, validate_credentials};

use crate::{MainResult, ServerConfig, invalid_input, migration, serve};

const READER: &[(&str, &[u8])] = include!(concat!(std::env!("OUT_DIR"), "/reader.rs"));
const AUTH: AuthConfig = AuthConfig {
    single_user: true,
    allow_signup: false,
    auto_login: false,
};
const USAGE: &str = "Usage: snatch [serve [--port <port>] | setup <email> | migrate | create-user <email> | --version]";

pub async fn run() -> MainResult<()> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let port = match args.as_slice() {
        [flag] if flag == "--version" => {
            println!("snatch {}", std::env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        [flag] if flag == "--help" || flag == "-h" => {
            println!("{USAGE}");
            return Ok(());
        }
        [command, rest @ ..] if command == "create-user" => {
            let root = env::var_os("SNATCH_WEB_ROOT")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("apps/web/dist"));
            return crate::create_user(
                &root,
                crate::auth_config_from_env(),
                crate::env_enabled("SNATCH_RUST_API_DATABASE_WRITE"),
                rest.iter().cloned(),
            );
        }
        [command] if command == "migrate" => {
            let (_, database) = local_paths()?;
            return migration::command(&database, None);
        }
        [command, email] if command == "setup" => {
            let email = email.to_str().ok_or_else(|| invalid_input(USAGE))?;
            let (_, database) = local_paths()?;
            let auth = prepare_auth(&database)?;
            if auth.has_admin()? {
                return Err(invalid_input("The local account is already set up").into());
            }
            return setup(&auth, email);
        }
        [] => 3000,
        [command] if command == "serve" => 3000,
        [command, flag, port] if command == "serve" && flag == "--port" => {
            port.to_str().ok_or_else(|| invalid_input(USAGE))?.parse()?
        }
        _ => return Err(invalid_input(USAGE).into()),
    };

    let (data, database) = local_paths()?;
    let auth = prepare_auth(&database)?;
    if !auth.has_admin()? {
        if !io::stdin().is_terminal() {
            return Err(invalid_input(
                "No local account. Run snatch setup <email> with the password on standard input",
            )
            .into());
        }
        eprint!("Email for your Snatch account: ");
        io::stderr().flush()?;
        let mut email = String::new();
        io::stdin().lock().take(1024).read_line(&mut email)?;
        setup(&auth, email.trim_end_matches(['\r', '\n']))?;
    }
    let reader = tempfile::Builder::new()
        .prefix("snatch-reader-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()?;
    for (name, bytes) in READER {
        let path = reader.path().join(name);
        fs::create_dir_all(path.parent().expect("embedded file parent"))?;
        fs::write(path, bytes)?;
    }
    serve(ServerConfig::local(reader.path().into(), data, AUTH, port)).await
}

fn local_paths() -> MainResult<(PathBuf, PathBuf)> {
    let data = env::current_dir()?.canonicalize()?.join("data");
    match fs::DirBuilder::new().mode(0o700).create(&data) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.into()),
    }
    let meta = data.symlink_metadata()?;
    if !meta.is_dir() || meta.uid() != geteuid().as_raw() || meta.mode() & 0o077 != 0 {
        return Err(
            invalid_input("Expected a private, user-owned ./data directory (mode 0700)").into(),
        );
    }
    for name in [
        "snatch.sqlite",
        "snatch.sqlite-journal",
        "snatch.sqlite-wal",
        "snatch.sqlite-shm",
    ] {
        match data.join(name).symlink_metadata() {
            Ok(meta)
                if meta.is_file()
                    && meta.uid() == geteuid().as_raw()
                    && meta.mode() & 0o077 == 0
                    && meta.nlink() == 1 => {}
            Ok(_) => {
                return Err(
                    invalid_input("Expected private, user-owned SQLite files in ./data").into(),
                );
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    let database = data.join("snatch.sqlite");
    Ok((data, database))
}

fn prepare_auth(database: &Path) -> MainResult<Auth> {
    migration::migrate(database, None)?;
    Auth::open_with_access(database, AUTH, DatabaseAccess::ReadWrite)
}

fn setup(auth: &Auth, email: &str) -> MainResult<()> {
    let password = read_password()?;
    if validate_credentials(email, &password).is_none() {
        return Err(invalid_input(
            "Provide a valid email and a password between 1 and 1024 characters",
        )
        .into());
    }
    auth.seed_admin(email, &password)
}

struct HiddenInput<'a> {
    input: &'a io::Stdin,
    original: Termios,
}

impl<'a> HiddenInput<'a> {
    fn new(input: &'a io::Stdin) -> io::Result<Self> {
        let original = tcgetattr(input)?;
        let mut hidden = original.clone();
        hidden
            .local_modes
            .remove(LocalModes::ECHO | LocalModes::ECHONL);
        tcsetattr(input, OptionalActions::Now, &hidden)?;
        Ok(Self { input, original })
    }
}

impl Drop for HiddenInput<'_> {
    fn drop(&mut self) {
        let _ = tcsetattr(self.input, OptionalActions::Now, &self.original);
        eprintln!();
    }
}

fn read_password() -> io::Result<String> {
    let input = io::stdin();
    let mut password = String::new();
    if input.is_terminal() {
        let _hidden = HiddenInput::new(&input)?;
        eprint!("Password: ");
        io::stderr().flush()?;
        input.lock().take(4099).read_line(&mut password)?;
    } else {
        input.lock().take(4099).read_to_string(&mut password)?;
    }
    if password.len() == 4099 {
        return Err(invalid_input("Password exceeds 1024 characters"));
    }
    if password.ends_with('\n') {
        password.pop();
        if password.ends_with('\r') {
            password.pop();
        }
    }
    Ok(password)
}
