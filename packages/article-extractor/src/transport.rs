use std::{
    io,
    net::{IpAddr, SocketAddr},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use async_compression::tokio::bufread::{BrotliDecoder, GzipDecoder, ZlibDecoder};
use futures_util::StreamExt;
use http_body_util::{BodyExt, Full};
use hyper::{
    Request, StatusCode, Uri,
    body::{Bytes, Incoming},
    client::conn::http1,
    header::{self, HeaderMap, HeaderValue},
};
use hyper_util::rt::TokioIo;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::TcpStream,
};
use tokio_rustls::{
    TlsConnector,
    rustls::{
        ClientConfig, RootCertStore,
        crypto::aws_lc_rs,
        pki_types::{CertificateDer, ServerName, TrustAnchor},
    },
};
use tokio_util::{io::StreamReader, task::AbortOnDropHandle};
use url::{Host, Url};

const USER_AGENT: &str = "Mozilla/5.0 (compatible; Snatch Reader/1.0)";

pub enum RequestMethod {
    Get,
    Head,
    Post(Bytes),
}

pub struct PinnedRequest {
    pub url: Url,
    pub addresses: Vec<IpAddr>,
    pub method: RequestMethod,
    pub headers: HeaderMap,
    pub limit: usize,
}

pub struct HopResponse {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

pub struct HopHead {
    pub status: StatusCode,
    pub headers: HeaderMap,
}

#[derive(Debug)]
pub enum BodyError {
    Limit(&'static str),
    Write(io::Error),
}

impl std::fmt::Display for BodyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Limit(message) => f.write_str(message),
            Self::Write(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for BodyError {}

pub struct TransferBudget(AtomicUsize);

impl TransferBudget {
    pub fn new(bytes: usize) -> Self {
        Self(AtomicUsize::new(bytes))
    }

    fn consume(&self, bytes: usize) -> io::Result<()> {
        let previous = self
            .0
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |remaining| {
                Some(remaining.saturating_sub(bytes))
            })
            .expect("the budget update always supplies a value");
        if previous < bytes {
            return Err(io::Error::other(BodyError::Limit(
                "Ingestion transfer limit exceeded",
            )));
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct HttpClient(TlsConnector);

impl HttpClient {
    pub fn new(roots: impl IntoIterator<Item = CertificateDer<'static>>) -> Self {
        let mut store = RootCertStore::empty();
        store.add_parsable_certificates(roots);
        Self::with_root_store(store)
    }

    pub fn with_trust_anchors(roots: &[TrustAnchor<'static>]) -> Self {
        Self::with_root_store(RootCertStore {
            roots: roots.to_vec(),
        })
    }

    fn with_root_store(store: RootCertStore) -> Self {
        let config = ClientConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .expect("AWS-LC supplies safe protocol versions")
            .with_root_certificates(store)
            .with_no_client_auth();
        Self(TlsConnector::from(Arc::new(config)))
    }

    /// Send one request to caller-validated IP addresses. The caller owns DNS, redirect
    /// policy and the deadline. Dropping this future closes the connection.
    pub async fn read(
        &self,
        request: PinnedRequest,
        budget: &TransferBudget,
    ) -> io::Result<HopResponse> {
        let mut body = Vec::new();
        let HopHead { status, headers } = self.read_to(request, budget, &mut body).await?;
        Ok(HopResponse {
            status,
            headers,
            body,
        })
    }

    /// Stream one pinned response into a caller-owned sink. Redirect bodies are skipped.
    pub async fn read_to(
        &self,
        request: PinnedRequest,
        budget: &TransferBudget,
        output: &mut (impl AsyncWrite + Unpin),
    ) -> io::Result<HopHead> {
        self.exchange(request, Some((budget, output))).await
    }

    /// Return the response status and close the connection without reading the body.
    pub async fn status(&self, request: PinnedRequest) -> io::Result<StatusCode> {
        Ok(self
            .exchange::<tokio::io::Sink>(request, None)
            .await?
            .status)
    }

    async fn exchange<W: AsyncWrite + Unpin>(
        &self,
        request: PinnedRequest,
        transfer: Option<(&TransferBudget, &mut W)>,
    ) -> io::Result<HopHead> {
        let url = &request.url;
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Expected an HTTP(S) URL without credentials",
            ));
        }
        let host = url
            .host()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Missing host"))?;
        let port = url
            .port_or_known_default()
            .expect("HTTP(S) URLs have a default port");
        let authority = match url.port() {
            Some(port) => format!("{host}:{port}"),
            None => host.to_string(),
        };
        let target: Uri = url[url::Position::BeforePath..url::Position::AfterQuery]
            .parse()
            .map_err(io::Error::other)?;
        let (method, body) = match request.method {
            RequestMethod::Get => (hyper::Method::GET, Bytes::new()),
            RequestMethod::Head => (hyper::Method::HEAD, Bytes::new()),
            RequestMethod::Post(body) => (hyper::Method::POST, body),
        };
        let mut outgoing = Request::new(Full::new(body));
        *outgoing.uri_mut() = target;
        *outgoing.method_mut() = method;
        *outgoing.headers_mut() = request.headers;
        outgoing.headers_mut().insert(
            header::HOST,
            HeaderValue::from_str(&authority).map_err(io::Error::other)?,
        );
        outgoing
            .headers_mut()
            .insert(header::USER_AGENT, HeaderValue::from_static(USER_AGENT));
        outgoing.headers_mut().insert(
            header::ACCEPT_ENCODING,
            HeaderValue::from_static("gzip, deflate, br"),
        );
        outgoing
            .headers_mut()
            .insert(header::CONNECTION, HeaderValue::from_static("close"));

        let socket = connect(&request.addresses, port).await?;
        if url.scheme() == "https" {
            let name = match host {
                Host::Domain(domain) => {
                    ServerName::try_from(domain.to_owned()).map_err(io::Error::other)?
                }
                Host::Ipv4(ip) => ServerName::from(IpAddr::from(ip)),
                Host::Ipv6(ip) => ServerName::from(IpAddr::from(ip)),
            };
            let stream = self.0.connect(name, socket).await?;
            read_http(stream, outgoing, request.limit, transfer).await
        } else {
            read_http(socket, outgoing, request.limit, transfer).await
        }
    }
}

async fn connect(addresses: &[IpAddr], port: u16) -> io::Result<TcpStream> {
    let mut error = io::Error::new(io::ErrorKind::InvalidInput, "No usable address");
    for address in addresses {
        match TcpStream::connect(SocketAddr::new(*address, port)).await {
            Ok(socket) => return Ok(socket),
            Err(cause)
                if matches!(
                    cause.kind(),
                    io::ErrorKind::ConnectionRefused
                        | io::ErrorKind::NetworkUnreachable
                        | io::ErrorKind::HostUnreachable
                ) =>
            {
                error = cause
            }
            Err(cause) => return Err(cause),
        }
    }
    Err(error)
}

async fn read_http(
    stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    request: Request<Full<Bytes>>,
    limit: usize,
    transfer: Option<(&TransferBudget, &mut (impl AsyncWrite + Unpin))>,
) -> io::Result<HopHead> {
    let (mut sender, connection) = http1::Builder::new()
        .max_header_size(32 * 1024)
        .max_headers(1000)
        .handshake(TokioIo::new(stream))
        .await
        .map_err(io::Error::other)?;
    let _connection = AbortOnDropHandle::new(tokio::spawn(connection));
    let head = request.method() == hyper::Method::HEAD;
    let post = request.method() == hyper::Method::POST;
    let (parts, body) = sender
        .send_request(request)
        .await
        .map_err(io::Error::other)?
        .into_parts();
    let redirect = matches!(parts.status.as_u16(), 301 | 302 | 303 | 307 | 308)
        && parts
            .headers
            .get(header::LOCATION)
            .is_some_and(|value| !value.is_empty());
    if let Some((budget, output)) = transfer
        && !redirect
        && (!post || parts.status.is_success())
    {
        read_body(
            body,
            &parts.headers,
            limit,
            budget,
            head || matches!(parts.status.as_u16(), 204 | 304),
            output,
        )
        .await?
    }
    Ok(HopHead {
        status: parts.status,
        headers: parts.headers,
    })
}

async fn read_body(
    body: Incoming,
    headers: &HeaderMap,
    limit: usize,
    budget: &TransferBudget,
    without_body: bool,
    output: &mut (impl AsyncWrite + Unpin),
) -> io::Result<()> {
    if headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .is_some_and(|length| length > limit as u64)
    {
        return Err(io::Error::other(BodyError::Limit("Response too large")));
    }
    if without_body {
        return Ok(());
    }
    let mut encodings = headers.get_all(header::CONTENT_ENCODING).iter();
    let encoding = encodings
        .next()
        .map(HeaderValue::as_bytes)
        .unwrap_or_default();
    if encodings.next().is_some() {
        return Err(io::Error::other("Unsupported content encoding"));
    }
    let encoding = encoding.trim_ascii().to_ascii_lowercase();
    if matches!(encoding.as_slice(), b"" | b"identity") {
        let stream = body
            .into_data_stream()
            .map(|chunk| chunk.map_err(io::Error::other));
        return copy_body(StreamReader::new(stream), limit, budget, output).await;
    }
    let mut encoded = 0usize;
    let stream = body.into_data_stream().map(|chunk| {
        let chunk = chunk.map_err(io::Error::other)?;
        encoded += chunk.len();
        if encoded > limit {
            return Err(io::Error::other(BodyError::Limit(
                "Encoded response too large",
            )));
        }
        Ok(chunk)
    });
    let mut source = BufReader::new(StreamReader::new(stream));
    match encoding.as_slice() {
        b"gzip" | b"x-gzip" => {
            let mut decoder = GzipDecoder::new(&mut source);
            decoder.multiple_members(true);
            copy_body(decoder, limit, budget, output).await
        }
        b"deflate" => copy_body(ZlibDecoder::new(&mut source), limit, budget, output).await,
        b"br" => copy_body(BrotliDecoder::new(&mut source), limit, budget, output).await,
        _ => return Err(io::Error::other("Unsupported content encoding")),
    }?;
    // Some decoders finish before the HTTP body does. Apply the wire limit to the rest too.
    tokio::io::copy(&mut source, &mut tokio::io::sink()).await?;
    Ok(())
}

async fn copy_body(
    mut reader: impl AsyncRead + Unpin,
    limit: usize,
    budget: &TransferBudget,
    output: &mut (impl AsyncWrite + Unpin),
) -> io::Result<()> {
    let mut remaining = limit;
    let mut chunk = [0u8; 16 * 1024];
    loop {
        let bytes = reader.read(&mut chunk).await?;
        if bytes == 0 {
            return Ok(());
        }
        budget.consume(bytes)?;
        if bytes > remaining {
            return Err(io::Error::other(BodyError::Limit("Response too large")));
        }
        remaining -= bytes;
        output
            .write_all(&chunk[..bytes])
            .await
            .map_err(|error| io::Error::other(BodyError::Write(error)))?;
    }
}
