use std::{io, path::Path, time::Duration};

use axum::http::{HeaderMap, HeaderName, HeaderValue, header};
use data_encoding::BASE64;
use futures_util::{StreamExt, stream::FuturesUnordered};
use serde_json::{Value, json};
use snatch_api::chromium::Chromium;
use snatch_article::{
    DOCUMENT_LIMIT,
    transport::{HopResponse, TransferBudget},
};
use tokio::time::{Instant, sleep};
use url::Url;

use crate::{
    feed_fetch::{BrowserAsset, ResourceTransport, http_url},
    ingestion_worker::html_type,
};

const BROWSER_TIMEOUT: Duration = Duration::from_secs(20);
const TEXT_WAIT: Duration = Duration::from_secs(3);
const RESPONSE_LIMIT: usize = 16 * 1024 * 1024;
const ASSET_LIMIT: usize = 2 * 1024 * 1024;
const REQUEST_LIMIT: usize = 64;
const CONCURRENT_LIMIT: usize = 6;

pub async fn render(
    executable: &Path,
    transport: &ResourceTransport,
    url: Url,
) -> io::Result<Option<(Url, String)>> {
    let expires = Instant::now() + BROWSER_TIMEOUT;
    let budget = TransferBudget::new(RESPONSE_LIMIT);
    let (url, document) = transport
        .download_for_browser(url, DOCUMENT_LIMIT, &budget, None)
        .await?;
    if !fulfillable(&document) || html_type(&document.headers).is_none() {
        return Ok(None);
    }
    let html = Chromium::run(
        executable,
        expires.saturating_duration_since(Instant::now()),
        async |cdp| render_page(cdp, transport, &budget, &url, document).await,
    )
    .await?;
    Ok(html.map(|html| (url, html)))
}

async fn render_page(
    cdp: &mut Chromium,
    transport: &ResourceTransport,
    budget: &TransferBudget,
    url: &Url,
    document: HopResponse,
) -> io::Result<Option<String>> {
    cdp.command(
        None,
        "Browser.setDownloadBehavior",
        json!({"behavior": "deny"}),
    )
    .await?;
    let target = cdp
        .command(None, "Target.createTarget", json!({"url": "about:blank"}))
        .await?;
    let attached = cdp
        .command(
            None,
            "Target.attachToTarget",
            json!({"targetId": target["targetId"], "flatten": true}),
        )
        .await?;
    let session = Some(field(&attached, "sessionId")?);
    cdp.command(session, "Page.enable", json!({})).await?;
    cdp.command(
        session,
        "Network.setBypassServiceWorker",
        json!({"bypass": true}),
    )
    .await?;
    cdp.command(
        session,
        "Network.setUserAgentOverride",
        json!({"userAgent": "Mozilla/5.0 (compatible; Snatch Reader/1.0)"}),
    )
    .await?;
    let frames = cdp.command(session, "Page.getFrameTree", json!({})).await?;
    let frame = field(&frames["frameTree"]["frame"], "id")?;
    cdp.command(session, "Fetch.enable", json!({})).await?;

    let mut document = Some(document);
    let mut requests = 0;
    let origin = url.origin();
    let mut assets = FuturesUnordered::new();
    let navigation = cdp
        .send(session, "Page.navigate", json!({"url": url.as_str()}))
        .await?;
    let mut loaded = false;
    let mut text_deadline = None;
    let mut evaluation = None;
    let sample = sleep(Duration::ZERO);
    tokio::pin!(sample);

    loop {
        tokio::select! {
            message = cdp.receive() => {
                let message = message?;
                if message["id"].as_u64() == Some(navigation) {
                    if Chromium::result(message)?.get("errorText").is_some() {
                        return Ok(None);
                    }
                } else if evaluation.is_some() && message["id"].as_u64() == evaluation {
                    evaluation = None;
                    let result = Chromium::result(message)?;
                    let snapshot = &result["result"]["value"];
                    if let Some(html) = snapshot.as_str() {
                        return Ok((html.len() <= DOCUMENT_LIMIT).then(|| html.to_owned()));
                    }
                    if snapshot.as_bool() != Some(false) {
                        return Ok(None);
                    }
                    sample.as_mut().reset(Instant::now() + Duration::from_millis(50));
                } else if message["sessionId"].as_str() == session {
                    match message["method"].as_str() {
                        Some("Page.domContentEventFired") if document.is_none() && !loaded => {
                            loaded = true;
                            text_deadline = Some(Instant::now() + TEXT_WAIT);
                        }
                        Some("Fetch.requestPaused") => {
                            let paused = &message["params"];
                            let id = field(paused, "requestId")?;
                            let request = &paused["request"];
                            let target = request["url"].as_str().and_then(|value| http_url(value, None));
                            let method = request["method"].as_str();
                            let main_frame = paused["frameId"].as_str() == Some(frame);
                            let resource = paused["resourceType"].as_str();
                            if main_frame && resource == Some("Document") && target.as_ref() == Some(url)
                                && method == Some("GET") && let Some(response) = document.take()
                            {
                                fulfill(cdp, session, id, response, true).await?;
                            } else if main_frame && document.is_none()
                                && matches!(resource, Some("Script" | "Stylesheet" | "Fetch" | "XHR"))
                                && matches!(method, Some("GET" | "HEAD"))
                                && let Some(target) = target.filter(|target| target.origin() == origin)
                                && requests < REQUEST_LIMIT
                            {
                                requests += 1;
                                if assets.len() >= CONCURRENT_LIMIT {
                                    reject(cdp, session, id).await?;
                                    continue;
                                }
                                let id = id.to_owned();
                                let headers = request_headers(&request["headers"]);
                                let head = method == Some("HEAD");
                                let origin = &origin;
                                assets.push(async move {
                                    let asset = BrowserAsset { origin, headers: &headers, head };
                                    let response = transport.download_for_browser(target, ASSET_LIMIT, budget, Some(asset)).await;
                                    (id, response)
                                });
                            } else {
                                reject(cdp, session, id).await?;
                            }
                        }
                        _ => {}
                    }
                }
            }
            Some((id, response)) = assets.next(), if !assets.is_empty() => {
                match response {
                    Ok((_, response)) if fulfillable(&response) => fulfill(cdp, session, &id, response, false).await?,
                    _ => reject(cdp, session, &id).await?,
                }
            }
            () = &mut sample, if loaded && evaluation.is_none() => {
                let expired = text_deadline.is_some_and(|deadline| Instant::now() >= deadline);
                let expression = format!(r#"(() => {{
                    if (location.href !== {url}) return null;
                    if (!{expired} && (document.body?.innerText.trim().length ?? 0) < 200) return false;
                    const root = document.documentElement;
                    if (!root || root.textContent.length > {DOCUMENT_LIMIT}) return null;
                    const html = root.outerHTML;
                    return html.length <= {DOCUMENT_LIMIT} ? html : null;
                }})()"#, url = json!(url.as_str()));
                evaluation = Some(cdp.send(session, "Runtime.evaluate", json!({"expression": expression, "returnByValue": true})).await?);
            }
        }
    }
}

fn field<'a>(value: &'a Value, name: &str) -> io::Result<&'a str> {
    value[name]
        .as_str()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Missing CDP field"))
}

fn fulfillable(response: &HopResponse) -> bool {
    response.status.as_u16() >= 200 && !response.status.is_redirection()
}

fn request_headers(source: &Value) -> HeaderMap {
    let mut headers = HeaderMap::new();
    if let Some(source) = source.as_object() {
        for (name, value) in source {
            if let Ok(name) = HeaderName::from_bytes(name.as_bytes())
                && matches!(name, header::ACCEPT | header::ORIGIN)
                && let Some(value) = value
                    .as_str()
                    .and_then(|value| HeaderValue::from_str(value).ok())
            {
                headers.insert(name, value);
            }
        }
    }
    headers
}

async fn fulfill(
    cdp: &mut Chromium,
    session: Option<&str>,
    id: &str,
    response: HopResponse,
    document: bool,
) -> io::Result<()> {
    let mut headers = Vec::new();
    for name in [
        "access-control-allow-origin",
        "access-control-expose-headers",
        "content-type",
        "content-security-policy",
        "cross-origin-embedder-policy",
        "cross-origin-resource-policy",
        "x-content-type-options",
    ] {
        for value in response.headers.get_all(name) {
            if let Ok(value) = value.to_str() {
                headers.push(json!({"name": name, "value": value}));
            }
        }
    }
    if document {
        if !response.headers.contains_key(header::CONTENT_TYPE) {
            headers.push(json!({"name": "content-type", "value": "text/html"}));
        }
        headers.push(json!({"name": "content-security-policy", "value": "frame-src 'none'; object-src 'none'; worker-src 'none'; form-action 'none'"}));
    }
    cdp.send(
        session,
        "Fetch.fulfillRequest",
        json!({
            "requestId": id, "responseCode": response.status.as_u16(), "responseHeaders": headers,
            "body": BASE64.encode(&response.body),
        }),
    )
    .await?;
    Ok(())
}

async fn reject(cdp: &mut Chromium, session: Option<&str>, id: &str) -> io::Result<()> {
    cdp.send(
        session,
        "Fetch.failRequest",
        json!({"requestId": id, "errorReason": "BlockedByClient"}),
    )
    .await?;
    Ok(())
}
