use napi::bindgen_prelude::*;
use napi_derive::napi;
use url::Url;

use crate::{Article, extract_article};

#[napi]
pub fn extract(source: String, url: String) -> Result<Article> {
    let url = Url::parse(&url).map_err(|_| Error::from_reason("Invalid article URL"))?;
    extract_article(&source, &url).map_err(|_| Error::from_reason("Rust article extraction failed"))
}
