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
            "Migration {{ name: {name:?}, sql: include_str!(concat!(std::env!(\"CARGO_MANIFEST_DIR\"), \"/{MIGRATION_DIR}/{name}\")) }},\n"
        ));
    }
    source.push_str("]\n");
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo output directory"));
    fs::write(out.join("migrations.rs"), source).expect("write embedded SQLite migrations");
    if env::var_os("CARGO_FEATURE_STANDALONE").is_some() {
        embed_reader(&out);
    }
}

fn embed_reader(out: &std::path::Path) {
    const DIST: &str = "../../apps/web/dist";
    let root = PathBuf::from(DIST);
    assert!(
        root.symlink_metadata().is_ok_and(|meta| meta.is_dir())
            && root
                .join("index.html")
                .symlink_metadata()
                .is_ok_and(|meta| meta.is_file()),
        "Reader build is missing; run pnpm --filter @snatch/web build first"
    );
    println!("cargo:rerun-if-changed={DIST}");
    let mut dirs = vec![root.clone()];
    let mut files = Vec::new();
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(dir).expect("read Reader build") {
            let entry = entry.expect("read Reader build entry");
            if entry.file_name().as_encoded_bytes().starts_with(b".") {
                continue;
            }
            let kind = entry.file_type().expect("inspect Reader build entry");
            if kind.is_dir() {
                dirs.push(entry.path());
            } else {
                assert!(kind.is_file(), "Reader build must contain regular files");
                files.push(entry.path());
            }
        }
    }
    files.sort_unstable();
    let mut source = String::from("&[\n");
    for file in files {
        let name = file
            .strip_prefix(&root)
            .unwrap()
            .to_str()
            .expect("UTF-8 Reader path");
        source.push_str(&format!(
            "({name:?}, include_bytes!(concat!(std::env!(\"CARGO_MANIFEST_DIR\"), \"/{DIST}/\", {name:?}))),\n",
        ));
    }
    source.push_str("]\n");
    fs::write(out.join("reader.rs"), source).expect("write embedded Reader build");
}
