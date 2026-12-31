use std::env;

use data_encoding::BASE64;
use ring::{
    aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey},
    rand::{SecureRandom, SystemRandom},
};

pub enum SecretError {
    InvalidKey,
    GenerationFailed,
}

pub struct Sealer(LessSafeKey);

impl Sealer {
    pub fn from_env() -> Result<Self, SecretError> {
        let encoded = env::var("APP_ENCRYPTION_KEY").map_err(|_| SecretError::InvalidKey)?;
        let key = BASE64
            .decode(encoded.as_bytes())
            .map_err(|_| SecretError::InvalidKey)?;
        if BASE64.encode(&key) != encoded {
            return Err(SecretError::InvalidKey);
        }
        let key = UnboundKey::new(&AES_256_GCM, &key).map_err(|_| SecretError::InvalidKey)?;
        Ok(Self(LessSafeKey::new(key)))
    }

    pub fn seal(&self, plaintext: &str, context: &str) -> Result<String, SecretError> {
        let mut iv = [0; 12];
        SystemRandom::new()
            .fill(&mut iv)
            .map_err(|_| SecretError::GenerationFailed)?;
        let mut ciphertext = plaintext.as_bytes().to_vec();
        let tag = self
            .0
            .seal_in_place_separate_tag(
                Nonce::assume_unique_for_key(iv),
                Aad::from(context),
                &mut ciphertext,
            )
            .map_err(|_| SecretError::GenerationFailed)?;
        let envelope = [iv.as_slice(), tag.as_ref(), ciphertext.as_slice()].concat();
        Ok(BASE64.encode(&envelope))
    }

    pub fn open(&self, sealed: &str, context: &str) -> Result<String, SecretError> {
        let envelope = BASE64
            .decode(sealed.as_bytes())
            .map_err(|_| SecretError::InvalidKey)?;
        let (iv, rest) = envelope
            .split_at_checked(12)
            .ok_or(SecretError::InvalidKey)?;
        let (tag, ciphertext) = rest.split_at_checked(16).ok_or(SecretError::InvalidKey)?;
        let mut buffer = [ciphertext, tag].concat();
        let plaintext = self
            .0
            .open_in_place(
                Nonce::try_assume_unique_for_key(iv).map_err(|_| SecretError::InvalidKey)?,
                Aad::from(context),
                &mut buffer,
            )
            .map_err(|_| SecretError::InvalidKey)?;
        String::from_utf8(plaintext.to_vec()).map_err(|_| SecretError::InvalidKey)
    }
}
