fn main() {
    pkg_config::Config::new()
        .atleast_version("1.1.1")
        .probe("libcrypto")
        .expect("OpenSSL libcrypto development files are required");
}
