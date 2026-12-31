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

#[napi]
pub struct RustHttpClient(crate::transport::HttpClient);

#[napi]
impl RustHttpClient {
    #[napi(constructor)]
    pub fn new(roots: Vec<Buffer>) -> Self {
        Self(crate::transport::HttpClient::new(
            roots.into_iter().map(|root| root.to_vec().into()),
        ))
    }

    #[napi]
    pub fn read<'env>(
        &self,
        env: &'env Env,
        input: HopInput,
        budget: &RustTransferBudget,
        signal: AbortSignal,
    ) -> Result<PromiseRaw<'env, HopOutput>> {
        use crate::transport::{PinnedRequest, RequestMethod};
        use hyper::header::{HeaderMap, HeaderName, HeaderValue};
        use tokio_util::sync::CancellationToken;

        let invalid =
            |error: &dyn std::fmt::Display| Error::new(Status::InvalidArg, error.to_string());
        let url = Url::parse(&input.url).map_err(|error| invalid(&error))?;
        let addresses = input
            .addresses
            .iter()
            .map(|address| address.parse())
            .collect::<std::result::Result<_, _>>()
            .map_err(|error| invalid(&error))?;
        let mut headers = HeaderMap::new();
        for (name, value) in input.headers {
            let name = HeaderName::from_bytes(name.as_bytes()).map_err(|error| invalid(&error))?;
            let value = HeaderValue::from_bytes(&value).map_err(|error| invalid(&error))?;
            headers.insert(name, value);
        }
        let request = PinnedRequest {
            url,
            addresses,
            headers,
            limit: input.limit as usize,
            method: if input.head {
                RequestMethod::Head
            } else {
                RequestMethod::Get
            },
        };
        let client = self.0.clone();
        let budget = budget.0.clone();
        let cancel = CancellationToken::new();
        let on_abort = cancel.clone();
        signal.on_abort(move || on_abort.cancel());

        env.spawn_future(async move {
            let response = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(Error::new(Status::Cancelled, "Request aborted")),
                response = client.read(request, &budget) => response.map_err(|error| Error::from_reason(error.to_string()))?,
            };
            Ok(HopOutput {
                status: response.status.as_u16() as u32,
                headers: response.headers.iter().map(|(name, value)| (name.to_string(), value.as_bytes().to_vec().into())).collect(),
                body: response.body.into(),
            })
        })
    }
}

#[napi]
pub struct RustTransferBudget(std::sync::Arc<crate::transport::TransferBudget>);

#[napi]
impl RustTransferBudget {
    #[napi(constructor)]
    pub fn new(bytes: u32) -> Self {
        Self(std::sync::Arc::new(crate::transport::TransferBudget::new(
            bytes as usize,
        )))
    }
}

#[napi(object)]
pub struct HopInput {
    pub url: String,
    pub addresses: Vec<String>,
    pub head: bool,
    pub headers: Vec<(String, Buffer)>,
    pub limit: u32,
}

#[napi(object)]
pub struct HopOutput {
    pub status: u32,
    pub headers: Vec<(String, Buffer)>,
    pub body: Buffer,
}
