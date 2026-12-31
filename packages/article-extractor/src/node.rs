use napi::bindgen_prelude::*;
use napi_derive::napi;
use url::Url;

use crate::feed_xml::{self, Feed, Outline};
use crate::{Article, extract_article};

#[napi]
pub fn extract(source: String, url: String) -> Result<Article> {
    let url = Url::parse(&url).map_err(|_| Error::from_reason("Invalid article URL"))?;
    extract_article(&source, &url).map_err(|_| Error::from_reason("Rust article extraction failed"))
}

#[napi]
pub fn parse_feed_xml(body: Buffer) -> Result<Feed> {
    feed_xml::parse_feed(&body).map_err(|error| Error::from_reason(error.to_string()))
}

#[napi]
pub fn parse_opml_xml(body: Buffer) -> Result<Vec<Outline>> {
    feed_xml::parse_opml(&body).map_err(|error| Error::from_reason(error.to_string()))
}
