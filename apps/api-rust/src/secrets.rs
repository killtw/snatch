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
}
