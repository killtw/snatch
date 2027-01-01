use std::{env, fs, path::PathBuf};

fn main() {
    #[cfg(feature = "openssl-src")]
    {
        let artifacts = openssl_src::Build::new().build();
        println!(
            "cargo:rustc-link-search=native={}",
            artifacts.lib_dir().display()
        );
        println!("cargo:rustc-link-lib=static=crypto");
    }
    if !cfg!(feature = "openssl-src") {
        pkg_config::Config::new()
            .atleast_version("1.1.1")
            .probe("libcrypto")
            .expect("OpenSSL libcrypto development files are required");
    }

    const MIGRATION_DIR: &str = "../../packages/sqlite-migrations/migrations";
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed={MIGRATION_DIR}");
    let mut names = Vec::new();
    for entry in fs::read_dir(MIGRATION_DIR).expect("read SQLite migration directory") {
        let name = entry.expect("read SQLite migration entry").file_name();
        let Some(name) = name.to_str() else { continue };
        // Match the Node runner's ^\d+_\w+\.sql$ filter.
        let Some((number, label)) = name
            .strip_suffix(".sql")
            .and_then(|stem| stem.split_once('_'))
        else {
            continue;
        };
        if !number.is_empty()
            && number.bytes().all(|byte| byte.is_ascii_digit())
            && !label.is_empty()
            && label
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        {
            names.push(name.to_owned());
        }
    }
    assert!(!names.is_empty(), "no SQLite migrations found");
    names.sort_unstable();
    let mut source = String::from("&[\n");
    for name in names {
        println!("cargo:rerun-if-changed={MIGRATION_DIR}/{name}");
        source.push_str(&format!(
            "Migration {{ name: {name:?}, sql: include_str!(concat!(env!(\"CARGO_MANIFEST_DIR\"), \"/{MIGRATION_DIR}/{name}\")) }},\n"
        ));
    }
    source.push_str("]\n");
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo output directory"));
    fs::write(out.join("migrations.rs"), source).expect("write embedded SQLite migrations");
}
