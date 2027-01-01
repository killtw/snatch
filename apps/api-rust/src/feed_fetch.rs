use std::{
    collections::{HashMap, HashSet},
    env, io,
    net::IpAddr,
    sync::{Arc, LazyLock, Mutex, Weak},
    time::Duration,
};

use axum::http::{HeaderMap, StatusCode, header};
use snatch_article::{
    feed_html,
    feed_xml::{self, FEED_LIMIT, Feed, Link},
    transport::{HopHead, HopResponse, HttpClient, PinnedRequest, RequestMethod, TransferBudget},
};
use tokio::{io::AsyncWrite, net::lookup_host, sync::Semaphore, time::timeout};
use url::{Host, Url};

use crate::{items::trim_text, sources::Subscription};

const SERVICE_HOSTS: [&str; 3] = ["app", "browser", "postgres"];
const REDIRECT_LIMIT: usize = 8;
const FETCH_TIMEOUT: Duration = Duration::from_secs(20);
static CLIENT: LazyLock<HttpClient> =
    LazyLock::new(|| HttpClient::with_trust_anchors(webpki_roots::TLS_SERVER_ROOTS));

pub fn feed_url(value: &str, base: Option<&Url>) -> Option<Url> {
    if trim_text(value).is_empty() || value.contains('\0') || value.encode_utf16().count() > 8192 {
        return None;
    }
    let mut url = http_url(value, base)?;
    url.set_fragment(None);
    (url.as_str().encode_utf16().count() <= 8192).then_some(url)
}

pub fn http_url(value: &str, base: Option<&Url>) -> Option<Url> {
    let url = Url::options().base_url(base).parse(value).ok()?;
    is_http_url(&url).then_some(url)
}

fn is_http_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
}

pub async fn discover(url: Url, api_port: u16) -> Option<Subscription> {
    let transport = ResourceTransport::new(api_port)?;
    let (final_url, body) = transport.download(url.clone()).await?;
    let (address, final_url, feed, page_title) = match feed_xml::parse_feed(&body) {
        Ok(feed) => (url, final_url, feed, String::new()),
        Err(_) => {
            let (page_title, alternates) =
                feed_html::page_metadata(&String::from_utf8_lossy(&body));
            let alternate = alternates
                .iter()
                .find_map(|href| feed_url(href, Some(&final_url)))?;
            if alternate == final_url {
                return None;
            }
            let (final_url, body) = transport.download(alternate.clone()).await?;
            let feed = feed_xml::parse_feed(&body).ok()?;
            (alternate, final_url, feed, page_title)
        }
    };
    let bases = feed_bases(&feed, &final_url);
    let title = transport
        .feed_title(&feed, &final_url, &bases, page_title)
        .await?;
    Some(Subscription::discovered(address, title))
}

pub fn feed_bases(feed: &Feed, base: &Url) -> Vec<Url> {
    let mut bases = Vec::with_capacity(feed.bases.len());
    for scope in &feed.bases {
        let inherited = scope.parent.map_or(base, |index| &bases[index as usize]);
        bases.push(feed_url(&scope.value, Some(inherited)).unwrap_or_else(|| inherited.clone()));
    }
    bases
}

pub fn alternate_link(links: &[Link], base: &Url, bases: &[Url]) -> Option<Url> {
    links.iter().find_map(|link| {
        let inherited = link.base.map_or(base, |index| &bases[index as usize]);
        feed_url(&link.value, Some(inherited))
    })
}

pub struct ResourceTransport {
    destination: DestinationGuard,
    background: bool,
}

fn host_slots(host: &str) -> Arc<Semaphore> {
    static HOSTS: LazyLock<Mutex<HashMap<String, Weak<Semaphore>>>> = LazyLock::new(Mutex::default);
    let mut hosts = HOSTS.lock().unwrap();
    let host = host.trim_end_matches('.');
    if let Some(slots) = hosts.get(host).and_then(Weak::upgrade) {
        return slots;
    }
    hosts.retain(|_, slots| slots.strong_count() > 0);
    let slots = Arc::new(Semaphore::new(2));
    hosts.insert(host.to_owned(), Arc::downgrade(&slots));
    slots
}

struct Download<'a> {
    limit: usize,
    budget: &'a TransferBudget,
    conditional: Option<(&'a Url, &'a HeaderMap)>,
    asset: Option<BrowserAsset<'a>>,
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub struct BrowserAsset<'a> {
    pub origin: &'a url::Origin,
    pub headers: &'a HeaderMap,
    pub head: bool,
}

struct DestinationGuard {
    own_addresses: HashSet<IpAddr>,
    browser_host: String,
    browser_port: u16,
    api_port: u16,
    node_port: Option<u16>,
    allow_private: bool,
}

impl ResourceTransport {
    pub fn new(api_port: u16) -> Option<Self> {
        Some(Self {
            destination: DestinationGuard::new(api_port, "ALLOW_PRIVATE_FETCH")?,
            background: false,
        })
    }

    pub fn background(api_port: u16) -> Option<Self> {
        Some(Self {
            background: true,
            ..Self::new(api_port)?
        })
    }

    pub async fn feed_title(
        &self,
        feed: &Feed,
        final_url: &Url,
        bases: &[Url],
        page_title: String,
    ) -> Option<String> {
        let mut title = feed_html::feed_title(&feed.title_html);
        if title.is_empty() {
            title = page_title;
        }
        if title.is_empty()
            && let Some(site) = alternate_link(&feed.links, final_url, bases)
            && site != *final_url
            && let Some((_, body)) = self.download(site).await
        {
            title = feed_html::page_metadata(&String::from_utf8_lossy(&body)).0;
        }
        if title.is_empty() {
            title = final_url.host_str()?.to_owned();
        }
        Some(title)
    }

    async fn download(&self, url: Url) -> Option<(Url, Vec<u8>)> {
        let (url, response) = self.download_feed(url, None).await.ok()?;
        (response.status == StatusCode::OK).then_some((url, response.body))
    }

    pub async fn download_feed(
        &self,
        url: Url,
        conditional: Option<(&Url, &HeaderMap)>,
    ) -> io::Result<(Url, HopResponse)> {
        self.download_document(url, FEED_LIMIT, conditional).await
    }

    pub async fn download_document(
        &self,
        url: Url,
        limit: usize,
        conditional: Option<(&Url, &HeaderMap)>,
    ) -> io::Result<(Url, HopResponse)> {
        self.download_response(
            url,
            Download {
                limit,
                budget: &TransferBudget::new(limit),
                conditional,
                asset: None,
            },
        )
        .await
    }

    #[cfg(target_os = "linux")]
    pub async fn download_for_browser(
        &self,
        url: Url,
        limit: usize,
        budget: &TransferBudget,
        asset: Option<BrowserAsset<'_>>,
    ) -> io::Result<(Url, HopResponse)> {
        self.download_response(
            url,
            Download {
                limit,
                budget,
                conditional: None,
                asset,
            },
        )
        .await
    }

    async fn download_response(
        &self,
        url: Url,
        request: Download<'_>,
    ) -> io::Result<(Url, HopResponse)> {
        let mut body = Vec::new();
        let (url, HopHead { status, headers }) = self.fetch_to(url, &mut body, request).await?;
        Ok((
            url,
            HopResponse {
                status,
                headers,
                body,
            },
        ))
    }

    pub async fn download_to(
        &self,
        url: Url,
        limit: usize,
        output: &mut (impl AsyncWrite + Unpin),
    ) -> io::Result<(Url, StatusCode)> {
        self.fetch_to(
            url,
            output,
            Download {
                limit,
                budget: &TransferBudget::new(limit),
                conditional: None,
                asset: None,
            },
        )
        .await
        .map(|(url, head)| (url, head.status))
    }

    async fn fetch_to(
        &self,
        url: Url,
        output: &mut (impl AsyncWrite + Unpin),
        request: Download<'_>,
    ) -> io::Result<(Url, HopHead)> {
        timeout(FETCH_TIMEOUT, self.follow(url, output, request))
            .await
            .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))?
    }

    async fn follow(
        &self,
        mut url: Url,
        output: &mut (impl AsyncWrite + Unpin),
        request: Download<'_>,
    ) -> io::Result<(Url, HopHead)> {
        let mut service_addresses = None;
        for redirects in 0..=REDIRECT_LIMIT {
            url.set_fragment(None);
            if !is_http_url(&url)
                || url.as_str().encode_utf16().count() > 8192
                || request
                    .asset
                    .as_ref()
                    .is_some_and(|asset| url.origin() != *asset.origin)
            {
                return Err(blocked());
            }
            let _permit = if self.background {
                let slots = host_slots(url.host_str().ok_or_else(blocked)?);
                Some(
                    slots
                        .acquire_owned()
                        .await
                        .expect("host semaphore stays open"),
                )
            } else {
                None
            };
            let addresses = self
                .destination
                .targets(&url, &mut service_addresses)
                .await?;
            let HopHead { status, headers } = CLIENT
                .read_to(
                    PinnedRequest {
                        url: url.clone(),
                        addresses,
                        method: if request.asset.as_ref().is_some_and(|asset| asset.head) {
                            RequestMethod::Head
                        } else {
                            RequestMethod::Get
                        },
                        headers: request
                            .asset
                            .as_ref()
                            .map(|asset| asset.headers)
                            .or_else(|| {
                                request
                                    .conditional
                                    .filter(|(target, _)| *target == &url)
                                    .map(|(_, headers)| headers)
                            })
                            .cloned()
                            .unwrap_or_default(),
                        limit: request.limit,
                    },
                    request.budget,
                    output,
                )
                .await?;
            let Some(location) = headers
                .get(header::LOCATION)
                .filter(|value| !value.is_empty())
                .filter(|_| matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308))
            else {
                return Ok((url, HopHead { status, headers }));
            };
            if redirects == REDIRECT_LIMIT {
                break;
            }
            let location: String = location
                .as_bytes()
                .iter()
                .copied()
                .map(char::from)
                .collect();
            if location.encode_utf16().count() > 8192 {
                return Err(blocked());
            }
            url = url.join(&location).map_err(io::Error::other)?;
        }
        Err(io::Error::other("Redirect limit exceeded"))
    }
}

pub async fn webhook_destination(url: &Url, api_port: u16) -> Option<()> {
    validate_destination(url, api_port, "ALLOW_PRIVATE_WEBHOOKS").await
}

pub async fn fetch_destination(url: &Url, api_port: u16) -> Option<()> {
    validate_destination(url, api_port, "ALLOW_PRIVATE_FETCH").await
}

pub async fn post_resource(
    url: Url,
    headers: HeaderMap,
    body: Vec<u8>,
    limit: usize,
    api_port: u16,
) -> io::Result<HopResponse> {
    timeout(FETCH_TIMEOUT, async {
        let request =
            pinned_post(url, headers, body, limit, api_port, "ALLOW_PRIVATE_FETCH").await?;
        CLIENT.read(request, &TransferBudget::new(limit)).await
    })
    .await
    .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))?
}

pub async fn post_webhook(
    url: Url,
    headers: HeaderMap,
    body: Vec<u8>,
    api_port: u16,
) -> io::Result<StatusCode> {
    timeout(FETCH_TIMEOUT, async {
        let request =
            pinned_post(url, headers, body, 0, api_port, "ALLOW_PRIVATE_WEBHOOKS").await?;
        CLIENT.status(request).await
    })
    .await
    .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))?
}

async fn pinned_post(
    url: Url,
    headers: HeaderMap,
    body: Vec<u8>,
    limit: usize,
    api_port: u16,
    private_flag: &str,
) -> io::Result<PinnedRequest> {
    if url.as_str().encode_utf16().count() > 8192 {
        return Err(blocked());
    }
    let guard = DestinationGuard::new(api_port, private_flag).ok_or_else(blocked)?;
    let addresses = guard.targets(&url, &mut None).await?;
    Ok(PinnedRequest {
        url,
        addresses,
        method: RequestMethod::Post(body.into()),
        headers,
        limit,
    })
}

async fn validate_destination(url: &Url, api_port: u16, private_flag: &str) -> Option<()> {
    let guard = DestinationGuard::new(api_port, private_flag)?;
    timeout(FETCH_TIMEOUT, guard.targets(url, &mut None))
        .await
        .ok()?
        .ok()
        .map(|_| ())
}

impl DestinationGuard {
    fn new(api_port: u16, private_flag: &str) -> Option<Self> {
        let browser = env::var("BROWSER_URL")
            .ok()
            .filter(|value| !value.is_empty());
        let browser = Url::parse(browser.as_deref().unwrap_or("ws://browser:3001/")).ok()?;
        Some(Self {
            own_addresses: if_addrs::get_if_addrs()
                .ok()?
                .into_iter()
                .filter(|interface| !interface.is_loopback())
                .map(|interface| interface.ip().to_canonical())
                .collect(),
            browser_host: browser
                .host()?
                .to_string()
                .trim_matches(['[', ']'])
                .to_owned(),
            browser_port: browser.port().unwrap_or(if browser.scheme() == "wss" {
                443
            } else {
                80
            }),
            api_port,
            node_port: env::var("PORT").ok().and_then(|port| port.parse().ok()),
            allow_private: env::var(private_flag).as_deref() == Ok("true"),
        })
    }

    async fn targets(
        &self,
        url: &Url,
        service_addresses: &mut Option<HashSet<IpAddr>>,
    ) -> io::Result<Vec<IpAddr>> {
        let host = url.host().ok_or_else(blocked)?;
        let port = url.port_or_known_default().ok_or_else(blocked)?;
        let name = url.host_str().ok_or_else(blocked)?.trim_matches(['[', ']']);
        if SERVICE_HOSTS.contains(&name.strip_suffix('.').unwrap_or(name))
            || (name == self.browser_host && port == self.browser_port)
        {
            return Err(blocked());
        }
        let mut addresses = match host {
            Host::Ipv4(ip) => vec![ip.into()],
            Host::Ipv6(ip) => vec![ip.into()],
            Host::Domain(name) => resolve(name, port).await?,
        };
        if self.allow_private && service_addresses.is_none() {
            let mut services = HashSet::new();
            for host in SERVICE_HOSTS
                .into_iter()
                .chain([self.browser_host.as_str()])
            {
                services.extend(
                    resolve(host, 0)
                        .await
                        .unwrap_or_default()
                        .into_iter()
                        .map(|ip| ip.to_canonical()),
                );
            }
            *service_addresses = Some(services);
        }
        if addresses.is_empty()
            || addresses.iter().any(|&ip| {
                let ip = ip.to_canonical();
                self.own_addresses.contains(&ip)
                    || (!self.allow_private && !is_public(ip))
                    || (service_addresses
                        .as_ref()
                        .is_some_and(|services| services.contains(&ip))
                        && (!ip.is_loopback() || port == self.browser_port))
                    || (ip.is_loopback()
                        && (port == 3000 || port == self.api_port || self.node_port == Some(port)))
            })
        {
            return Err(blocked());
        }
        addresses.truncate(4);
        Ok(addresses)
    }
}

#[derive(Debug)]
pub struct BlockedDestination;

impl std::fmt::Display for BlockedDestination {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Disallowed download destination or redirect")
    }
}

impl std::error::Error for BlockedDestination {}

fn blocked() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, BlockedDestination)
}

async fn resolve(host: &str, port: u16) -> io::Result<Vec<IpAddr>> {
    if let Ok(ip) = host.parse() {
        return Ok(vec![ip]);
    }
    Ok(lookup_host((host, port))
        .await?
        .map(|address| address.ip())
        .collect())
}

fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !matches!(
                (a, b, c),
                (0 | 10 | 127 | 224..=255, _, _)
                    | (100, 64..=127, _)
                    | (169, 254, _)
                    | (172, 16..=31, _)
                    | (192, 168, _)
                    | (192, 0, 0 | 2)
                    | (192, 88, 99)
                    | (192, 31, 196)
                    | (192, 52, 193)
                    | (192, 175, 48)
                    | (198, 18 | 19, _)
                    | (198, 51, 100)
                    | (203, 0, 113)
            )
        }
        IpAddr::V6(ip) => {
            let [a, b, c, ..] = ip.segments();
            matches!(a, 0x2000..=0x3fff)
                && !matches!(
                    (a, b, c),
                    (0x2001, 0..=0x1ff | 0xdb8, _)
                        | (0x2002, _, _)
                        | (0x2620, 0x4f, 0x8000)
                        | (0x3fff, 0..=0xfff, _)
                )
        }
    }
}
