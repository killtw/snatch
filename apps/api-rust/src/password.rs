use std::{ffi::c_void, io};

use data_encoding::HEXLOWER_PERMISSIVE;
use ring::rand::{SecureRandom, SystemRandom};

unsafe extern "C" {
    fn EVP_PBE_scrypt(
        pass: *const u8,
        pass_len: usize,
        salt: *const u8,
        salt_len: usize,
        n: u64,
        r: u64,
        p: u64,
        max_mem: u64,
        key: *mut u8,
        key_len: usize,
    ) -> std::ffi::c_int;
    fn CRYPTO_memcmp(a: *const c_void, b: *const c_void, len: usize) -> std::ffi::c_int;
}

pub(crate) fn random_bytes<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| io::Error::other("System random source failed"))?;
    Ok(bytes)
}

fn derive(password: &str, salt: &[u8; 16]) -> io::Result<[u8; 64]> {
    let mut key = [0; 64];
    // Node's scrypt defaults. OpenSSL only accesses the buffers within these lengths.
    let ok = unsafe {
        EVP_PBE_scrypt(
            password.as_ptr(),
            password.len(),
            salt.as_ptr(),
            salt.len(),
            16384,
            8,
            1,
            32 * 1024 * 1024,
            key.as_mut_ptr(),
            key.len(),
        )
    };
    if ok != 1 {
        return Err(io::Error::other("Password derivation failed"));
    }
    Ok(key)
}

pub(crate) fn hash(password: &str) -> io::Result<String> {
    let salt = random_bytes()?;
    let key = derive(password, &salt)?;
    Ok(format!(
        "{}:{}",
        HEXLOWER_PERMISSIVE.encode(&salt),
        HEXLOWER_PERMISSIVE.encode(&key)
    ))
}

pub(crate) fn verify(password: &str, stored: Option<&str>) -> io::Result<bool> {
    let parsed = stored.and_then(|stored| {
        let (salt, key) = stored.split_once(':')?;
        Some((decode(salt)?, decode(key)?))
    });
    let (salt, expected) = parsed.unwrap_or(([0; 16], [0; 64]));
    let actual = derive(password, &salt)?;
    Ok(constant_time_eq(&actual, &expected) && parsed.is_some())
}

pub fn constant_time_eq<const N: usize>(actual: &[u8; N], expected: &[u8; N]) -> bool {
    // Both pointers reference N-byte buffers for the duration of the comparison.
    unsafe { CRYPTO_memcmp(actual.as_ptr().cast(), expected.as_ptr().cast(), N) == 0 }
}

fn decode<const N: usize>(hex: &str) -> Option<[u8; N]> {
    if hex.len() != 2 * N {
        return None;
    }
    let mut bytes = [0; N];
    HEXLOWER_PERMISSIVE
        .decode_mut(hex.as_bytes(), &mut bytes)
        .ok()?;
    Some(bytes)
}
