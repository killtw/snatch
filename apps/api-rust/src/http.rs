use std::{
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
};

use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{Request, State},
    http::{Extensions, HeaderMap, HeaderValue, Method, StatusCode, Uri, Version, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use regex::Regex;
use serde_json::{Value, json};
use snatch_api::auth::{
    Actor, Auth, SESSION_COOKIE, SESSION_LIFETIME, Scope, TokenSummary, validate_credentials,
};
use tokio::{io::AsyncReadExt, sync::Semaphore};
use tokio_util::io::ReaderStream;
use tower::ServiceExt;
use tower_http::{compression::CompressionLayer, services::ServeFile};
use url::Url;

use crate::book_upload::{self, StagedBook, UploadError};
use crate::books::{self, AssetVariant, BookStorage, Progress, ProgressUpdate};
use crate::email::{Email, EmailConfig, MailgunDelivery, MailgunForm, StoreEmail};

use crate::ai::{self, Action, JobKind, SaveError, Settings};
use crate::items::{
    self, ItemPatch, ItemQuery, MarkReadScope, decode_component, filter_text, parse_id,
};
use crate::outbound::{self, TargetChanges};
use crate::secrets::SecretError;
use crate::sources::{self, SourcePatch, SubscribeInput};

static VITE_ASSET: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/assets/[^/]+-[A-Za-z0-9_-]{8}\.[^/.]+$").unwrap());
const API_BODY_LIMIT: usize = 1_250_000;
const OPML_BODY_LIMIT: usize = 512 * 1024;
static PASSWORD_WORK: Semaphore = Semaphore::const_new(4);
static BOOK_UPLOADS: Semaphore = Semaphore::const_new(2);

#[derive(Clone, Copy)]
enum AuthWrite {
    Signup,
    Login,
    Logout,
}

enum TokenRoute {
    List,
    Create,
    Revoke(String),
}

impl TokenRoute {
    fn from_request(request: &Request, can_write: bool) -> Option<Self> {
        let (namespace, rest) = request.uri().path().strip_prefix('/')?.split_once('/')?;
        if decode_component(namespace) != "api" {
            return None;
        }
        let (resource, id) = rest.split_once('/').unwrap_or((rest, ""));
        if decode_component(resource) != "tokens" {
            return None;
        }
        match (request.method(), id) {
            (&Method::GET | &Method::HEAD, "") if !rest.ends_with('/') => Some(Self::List),
            (&Method::POST, "") if can_write && !rest.ends_with('/') => Some(Self::Create),
            (&Method::DELETE, id) if can_write && !id.is_empty() && !id.contains('/') => {
                Some(Self::Revoke(decode_component(id).into_owned()))
            }
            _ => None,
        }
    }
}

enum AliasRoute {
    Get,
    Regenerate,
}

enum OutboundRoute {
    Targets,
    Deliveries,
    Create,
    Patch(String),
    Delete(String),
    Rotate(String),
}

impl OutboundRoute {
    fn from_request(request: &Request, can_write: bool) -> Option<Self> {
        let mut segments = request.uri().path().strip_prefix('/')?.split('/');
        for name in ["api", "outbound"] {
            if decode_component(segments.next()?) != name {
                return None;
            }
        }
        let resource = decode_component(segments.next()?);
        match (request.method(), resource.as_ref(), segments.next()) {
            (&Method::GET | &Method::HEAD, "targets", None) => Some(Self::Targets),
            (&Method::GET | &Method::HEAD, "deliveries", None) => Some(Self::Deliveries),
            (&Method::POST, "targets", None) if can_write => Some(Self::Create),
            (method, "targets", Some(id)) if can_write && !id.is_empty() => {
                let id = decode_component(id).into_owned();
                match (method, segments.next()) {
                    (&Method::PATCH, None) => Some(Self::Patch(id)),
                    (&Method::DELETE, None) => Some(Self::Delete(id)),
                    (&Method::POST, Some(action))
                        if decode_component(action) == "rotate" && segments.next().is_none() =>
                    {
                        Some(Self::Rotate(id))
                    }
                    _ => None,
                }
            }
            _ => None,
        }
    }
}

impl AliasRoute {
    fn from_request(request: &Request, can_write: bool) -> Option<Self> {
        let mut segments = request.uri().path().strip_prefix('/')?.split('/');
        for name in ["api", "email", "alias"] {
            if decode_component(segments.next()?) != name {
                return None;
            }
        }
        match (request.method(), segments.next()) {
            (&Method::GET | &Method::HEAD, None) => Some(Self::Get),
            (&Method::POST, Some(action))
                if can_write
                    && decode_component(action) == "regenerate"
                    && segments.next().is_none() =>
            {
                Some(Self::Regenerate)
            }
            _ => None,
        }
    }
}

enum ItemRead {
    List,
    Detail(String),
    Tags,
}

enum AiRoute {
    Config,
    SaveConfig,
    Item(String),
    Generate(String, JobKind),
    Ask(String),
}

impl AiRoute {
    fn from_request(request: &Request, can_write: bool) -> Option<Self> {
        let mut segments = request.uri().path().strip_prefix('/')?.split('/');
        for name in ["api", "ai"] {
            if decode_component(segments.next()?) != name {
                return None;
            }
        }
        match (
            request.method(),
            decode_component(segments.next()?).as_ref(),
            segments.next(),
        ) {
            (&Method::GET | &Method::HEAD, "config", None) => Some(Self::Config),
            (&Method::PUT, "config", None) if can_write => Some(Self::SaveConfig),
            (&Method::GET | &Method::HEAD, "items", Some(id))
                if !id.is_empty() && segments.next().is_none() =>
            {
                Some(Self::Item(decode_component(id).into_owned()))
            }
            (&Method::POST, "items", Some(id)) if can_write && !id.is_empty() => {
                let action = decode_component(segments.next()?);
                if segments.next().is_some() {
                    return None;
                }
                let id = decode_component(id).into_owned();
                match action.as_ref() {
                    "summary" => Some(Self::Generate(id, JobKind::Summary)),
                    "tags" => Some(Self::Generate(id, JobKind::Tags)),
                    "ask" => Some(Self::Ask(id)),
                    _ => None,
                }
            }
            _ => None,
        }
    }
}

enum SourceRoute {
    List,
    ExportOpml,
    ImportOpml,
    Subscribe,
    Patch(String),
    Unsubscribe(String),
}

impl SourceRoute {
    fn from_request(request: &Request, can_write: bool) -> Option<Self> {
        let (namespace, rest) = request.uri().path().strip_prefix('/')?.split_once('/')?;
        let (resource, id) = rest.split_once('/').unwrap_or((rest, ""));
        let resource = decode_component(resource);
        if decode_component(namespace) != "api" || !matches!(resource.as_ref(), "sources" | "feeds")
        {
            return None;
        }
        match (request.method(), id) {
            (&Method::GET | &Method::HEAD, "") if !rest.ends_with('/') => Some(Self::List),
            (&Method::POST, "") if resource == "feeds" && can_write && !rest.ends_with('/') => {
                Some(Self::Subscribe)
            }
            (&Method::GET | &Method::HEAD, id)
                if resource == "feeds" && decode_component(id) == "opml" =>
            {
                Some(Self::ExportOpml)
            }
            (&Method::POST, id)
                if resource == "feeds" && can_write && decode_component(id) == "opml" =>
            {
                Some(Self::ImportOpml)
            }
            (&Method::PATCH, id) if can_write && !id.is_empty() && !id.contains('/') => {
                Some(Self::Patch(decode_component(id).into_owned()))
            }
            (&Method::DELETE, id)
                if resource == "feeds" && can_write && !id.is_empty() && !id.contains('/') =>
            {
                Some(Self::Unsubscribe(decode_component(id).into_owned()))
            }
            _ => None,
        }
    }
}

enum ItemWrite {
    Create,
    Patch(String),
    MarkAllRead,
    FullContent(String),
    Refetch(String),
    Paste(String),
}

impl ItemWrite {
    fn from_request(request: &Request) -> Option<Self> {
        let path = request.uri().path();
        match (request.method(), ItemRead::from_path(path)) {
            (&Method::POST, Some(ItemRead::List)) => Some(Self::Create),
            (&Method::POST, Some(ItemRead::Detail(id))) if id == "mark-all-read" => {
                Some(Self::MarkAllRead)
            }
            (&Method::PATCH, Some(ItemRead::Detail(id))) => Some(Self::Patch(id)),
            (&Method::POST, None) => {
                let (parent, action) = path.rsplit_once('/')?;
                let ItemRead::Detail(id) = ItemRead::from_path(parent)? else {
                    return None;
                };
                match decode_component(action).as_ref() {
                    "full-content" => Some(Self::FullContent(id)),
                    "refetch" => Some(Self::Refetch(id)),
                    "paste" => Some(Self::Paste(id)),
                    _ => None,
                }
            }
            _ => None,
        }
    }

    fn invalid_input(&self) -> &'static str {
        match self {
            Self::Create => "Enter an HTTP or HTTPS URL without credentials",
            Self::Patch(_) => "Invalid item update",
            Self::MarkAllRead => "Invalid mark-all-read scope",
            Self::FullContent(_) => "Invalid full content request",
            Self::Refetch(_) => "Invalid refetch request",
            Self::Paste(_) => "Enter plain text",
        }
    }
}

impl ItemRead {
    fn from_path(path: &str) -> Option<Self> {
        let (namespace, rest) = path.strip_prefix('/')?.split_once('/')?;
        if decode_component(namespace) != "api" {
            return None;
        }
        let (resource, id) = rest.split_once('/').unwrap_or((rest, ""));
        match (decode_component(resource).as_ref(), id) {
            ("items", "") if !rest.ends_with('/') => Some(Self::List),
            ("items", id) if !id.is_empty() && !id.contains('/') => {
                Some(Self::Detail(decode_component(id).into_owned()))
            }
            ("tags", "") if !rest.ends_with('/') => Some(Self::Tags),
            _ => None,
        }
    }
}

enum BookRoute {
    Detail(String),
    Asset(String, AssetVariant),
    Progress(String),
}

impl BookRoute {
    fn from_request(request: &Request, can_write: bool) -> Option<Self> {
        let (namespace, rest) = request.uri().path().strip_prefix('/')?.split_once('/')?;
        let (resource, id) = rest.split_once('/')?;
        if decode_component(namespace) != "api" || decode_component(resource) != "books" {
            return None;
        }
        match (request.method(), id.split_once('/')) {
            (&Method::GET | &Method::HEAD, None) if !id.is_empty() => {
                Some(Self::Detail(decode_component(id).into_owned()))
            }
            (&Method::GET | &Method::HEAD, Some((id, action))) if !id.is_empty() => {
                let variant = match decode_component(action).as_ref() {
                    "file" => AssetVariant::Original,
                    "cover" => AssetVariant::Cover,
                    _ => return None,
                };
                Some(Self::Asset(decode_component(id).into_owned(), variant))
            }
            (&Method::PATCH, Some((id, action)))
                if can_write && !id.is_empty() && decode_component(action) == "progress" =>
            {
                Some(Self::Progress(decode_component(id).into_owned()))
            }
            _ => None,
        }
    }
}

#[derive(Clone)]
struct AppState {
    root: PathBuf,
    auth: Option<Auth>,
    api_port: u16,
    email: EmailConfig,
    book_storage: Option<Arc<BookStorage>>,
}

pub fn app(
    root: PathBuf,
    auth: Option<Auth>,
    api_port: u16,
    email: EmailConfig,
    book_storage: Option<Arc<BookStorage>>,
) -> Router {
    Router::new()
        .fallback(dispatch)
        .with_state(AppState {
            root,
            auth,
            api_port,
            email,
            book_storage,
        })
        .layer(CompressionLayer::new().compress_when(compressible))
        .layer(middleware::from_fn(
            async |mut request: Request, next: Next| {
                if request.method() == Method::HEAD {
                    request.headers_mut().remove(header::ACCEPT_ENCODING);
                }
                next.run(request).await
            },
        ))
}

async fn dispatch(State(state): State<AppState>, request: Request) -> Response {
    let head = request.method() == Method::HEAD;
    let path = request.uri().path();
    let decoded = percent_decode_str(path).decode_utf8_lossy();
    let namespace = decoded
        .trim_start_matches(['/', '\\'])
        .split(['/', '\\'])
        .next();
    let mut response = match namespace {
        Some("api") => {
            api(
                state.auth,
                state.api_port,
                state.email,
                state.book_storage,
                request,
            )
            .await
        }
        Some("mcp") => mcp_unavailable(),
        _ if request.method() == Method::GET || head => reader(&state.root, request).await,
        _ => not_found(),
    };
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if head {
        *response.body_mut() = Body::empty();
    }
    response
}

async fn api(
    auth: Option<Auth>,
    api_port: u16,
    email: EmailConfig,
    book_storage: Option<Arc<BookStorage>>,
    request: Request,
) -> Response {
    let response = if !matches!(
        *request.method(),
        Method::GET | Method::HEAD | Method::OPTIONS
    ) && !same_origin(&request)
    {
        (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Cross-origin request" })),
        )
            .into_response()
    } else if request.uri().path() == "/api/webhooks/email/cloudflare"
        && request.method() == Method::POST
    {
        cloudflare_email(auth.filter(Auth::can_write), email, request).await
    } else if request.uri().path() == "/api/webhooks/email/mailgun"
        && request.method() == Method::POST
    {
        mailgun_email(auth.filter(Auth::can_write), email, request).await
    } else if request.uri().path() == "/api/health"
        && matches!(*request.method(), Method::GET | Method::HEAD)
    {
        Json(json!({ "status": "ok" })).into_response()
    } else if request.uri().path() == "/api/auth/me"
        && matches!(*request.method(), Method::GET | Method::HEAD)
        && let Some(auth) = auth
    {
        auth_me(auth, request.headers().clone()).await
    } else if let Some(auth) = auth.as_ref()
        && let Some(route) = TokenRoute::from_request(&request, auth.can_write())
    {
        tokens(auth.clone(), route, request).await
    } else if let Some(auth) = auth.as_ref()
        && let Some(route) = AliasRoute::from_request(&request, auth.can_write())
    {
        email_alias(auth.clone(), route, email.domain, request).await
    } else if let Some(auth) = auth.as_ref()
        && let Some(route) = OutboundRoute::from_request(&request, auth.can_write())
    {
        outbound_request(auth.clone(), route, request, api_port).await
    } else if let Some(auth) = auth.as_ref()
        && let Some(route) = AiRoute::from_request(&request, auth.can_write())
    {
        ai_request(auth.clone(), route, request, api_port).await
    } else if let Some(auth) = auth.as_ref()
        && let Some(route) = SourceRoute::from_request(&request, auth.can_write())
    {
        source_request(auth.clone(), route, request, api_port).await
    } else if request.method() == Method::POST
        && matches!(
            request.uri().path(),
            "/api/books/upload" | "/api/books/import"
        )
        && let Some(auth) = auth.as_ref().filter(|auth| auth.can_write())
        && let Some(storage) = book_storage.as_ref()
    {
        receive_book(auth.clone(), storage.clone(), request, api_port).await
    } else if let Some(auth) = auth.as_ref()
        && let Some(route) = BookRoute::from_request(&request, auth.can_write())
    {
        book_request(auth.clone(), route, book_storage, request).await
    } else if matches!(*request.method(), Method::GET | Method::HEAD)
        && let Some(auth) = auth.as_ref()
        && let Some(route) = ItemRead::from_path(request.uri().path())
    {
        item_read(auth.clone(), route, request).await
    } else if let Some(auth) = auth.as_ref().filter(|auth| auth.can_write())
        && let Some(route) = ItemWrite::from_request(&request)
    {
        item_write(auth.clone(), route, request).await
    } else if request.method() == Method::POST
        && let Some(auth) = auth.filter(Auth::can_write)
        && let Some(route) = match request.uri().path() {
            "/api/auth/signup" => Some(AuthWrite::Signup),
            "/api/auth/login" => Some(AuthWrite::Login),
            "/api/auth/logout" => Some(AuthWrite::Logout),
            _ => None,
        }
    {
        auth_write(auth, route, request).await
    } else {
        api_error(StatusCode::NOT_FOUND, "API endpoint not found")
    };
    no_store(response)
}

async fn cloudflare_email(auth: Option<Auth>, config: EmailConfig, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    if declared_body_too_large(&parts.headers) {
        return api_error(StatusCode::PAYLOAD_TOO_LARGE, "Request too large");
    }
    let (Some(auth), Some(domain), Some(secret)) = (auth, config.domain, config.cloudflare) else {
        return reject_cloudflare(
            &parts.headers,
            body,
            StatusCode::NOT_FOUND,
            "Webhook unavailable",
        )
        .await;
    };
    if !secret.matches(&parts.headers) {
        return reject_cloudflare(
            &parts.headers,
            body,
            StatusCode::UNAUTHORIZED,
            "Unauthorized webhook",
        )
        .await;
    }
    let body = match to_bytes(body, API_BODY_LIMIT).await {
        Ok(body) => body,
        Err(error) => return body_error(&error, "Invalid email"),
    };
    if !is_json(&parts.headers) {
        return api_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Unsupported content type",
        );
    }
    tokio::task::spawn_blocking(move || {
        store_inbound_email(
            auth,
            parse_json(&body).and_then(|input| Email::parse(input, &domain)),
            None,
        )
    })
    .await
    .unwrap_or_else(|_| internal_error())
}

async fn reject_cloudflare(
    headers: &HeaderMap,
    mut body: Body,
    status: StatusCode,
    message: &str,
) -> Response {
    // Hono applies the global size limit first for streams of unknown length.
    if !headers.contains_key(header::CONTENT_LENGTH) {
        use http_body_util::BodyExt;
        let mut remaining = API_BODY_LIMIT;
        while let Some(Ok(frame)) = body.frame().await {
            if let Some(data) = frame.data_ref() {
                let Some(left) = remaining.checked_sub(data.len()) else {
                    return api_error(StatusCode::PAYLOAD_TOO_LARGE, "Request too large");
                };
                remaining = left;
            }
        }
    }
    api_error(status, message)
}

async fn mailgun_email(auth: Option<Auth>, config: EmailConfig, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    if declared_body_too_large(&parts.headers) {
        return api_error(StatusCode::PAYLOAD_TOO_LARGE, "Request too large");
    }
    let body = match to_bytes(body, API_BODY_LIMIT).await {
        Ok(body) => body,
        Err(error) => return body_error(&error, "Invalid form data"),
    };
    let (Some(auth), Some(domain), Some(key)) = (auth, config.domain, config.mailgun) else {
        return api_error(StatusCode::NOT_FOUND, "Webhook unavailable");
    };
    let boundary = match media_type(&parts.headers).as_str() {
        "application/x-www-form-urlencoded" => None,
        "multipart/form-data" => {
            let content_type = parts
                .headers
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok());
            let Some(boundary) = content_type
                .and_then(|value| multer::parse_boundary(value).ok())
                .filter(|value| !value.is_empty())
            else {
                return api_error(StatusCode::BAD_REQUEST, "Invalid form data");
            };
            Some(boundary)
        }
        _ => {
            return api_error(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "Unsupported content type",
            );
        }
    };
    let Some(form) = MailgunForm::parse(body, boundary).await else {
        return api_error(StatusCode::BAD_REQUEST, "Invalid form data");
    };
    let Some(delivery) = key.verify(&form) else {
        return api_error(StatusCode::UNAUTHORIZED, "Unauthorized webhook");
    };
    tokio::task::spawn_blocking(move || {
        store_inbound_email(auth, form.email(&domain), Some(delivery))
    })
    .await
    .unwrap_or_else(|_| internal_error())
}

fn declared_body_too_large(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok()?.parse::<usize>().ok())
        .is_some_and(|length| length > API_BODY_LIMIT)
}

fn store_inbound_email(
    auth: Auth,
    email: Option<Email>,
    delivery: Option<MailgunDelivery>,
) -> Response {
    let Some(email) = email else {
        return api_error(StatusCode::BAD_REQUEST, "Invalid email");
    };
    match auth
        .write_connection()
        .and_then(|mut conn| Ok(email.store(&mut conn, delivery)?))
    {
        Ok(StoreEmail::Accepted) => Json(json!({ "accepted": true })).into_response(),
        Ok(StoreEmail::UnknownRecipient) => api_error(StatusCode::NOT_FOUND, "Unknown recipient"),
        Ok(StoreEmail::Expired) => api_error(StatusCode::UNAUTHORIZED, "Unauthorized webhook"),
        Err(_) => internal_error(),
    }
}

async fn email_alias(
    auth: Auth,
    route: AliasRoute,
    domain: Option<String>,
    request: Request,
) -> Response {
    let (parts, body) = request.into_parts();
    if let Err(error) = to_bytes(body, API_BODY_LIMIT).await {
        return body_error(&error, "Invalid request body");
    }
    tokio::task::spawn_blocking(move || {
        let actor = match auth.authenticate(&parts.headers) {
            Ok(Some(actor)) => actor,
            Ok(None) => return api_error(StatusCode::UNAUTHORIZED, "Authentication required"),
            Err(_) => return internal_error(),
        };
        if matches!(route, AliasRoute::Regenerate)
            && matches!(
                actor,
                Actor::Token {
                    scope: Scope::ReadOnly,
                    ..
                }
            )
        {
            return api_error(StatusCode::FORBIDDEN, "Insufficient permission");
        }
        let Some(domain) = domain else {
            return Json(json!({ "address": null })).into_response();
        };
        let alias = match route {
            AliasRoute::Get => auth.email_alias(actor.tenant_id()),
            AliasRoute::Regenerate => auth.regenerate_email_alias(actor.tenant_id()).map(Some),
        };
        match alias {
            Ok(alias) => Json(json!({ "address": alias.map(|part| format!("{part}@{domain}")) }))
                .into_response(),
            Err(_) => internal_error(),
        }
    })
    .await
    .unwrap_or_else(|_| internal_error())
}

async fn source_request(
    auth: Auth,
    route: SourceRoute,
    request: Request,
    api_port: u16,
) -> Response {
    const INVALID: &str = "Invalid source update";
    const INVALID_SUBSCRIPTION: &str = "Enter an HTTP or HTTPS feed URL without credentials";
    let (parts, body) = request.into_parts();
    let content_length = parts
        .headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok()?.parse::<u64>().ok());
    if content_length.is_some_and(|length| length > API_BODY_LIMIT as u64) {
        return api_error(StatusCode::PAYLOAD_TOO_LARGE, "Request too large");
    }
    let declared_oversize = matches!(route, SourceRoute::ImportOpml)
        && content_length.is_some_and(|length| length > OPML_BODY_LIMIT as u64);
    let body = if declared_oversize {
        Default::default()
    } else {
        match to_bytes(body, API_BODY_LIMIT).await {
            Ok(body) => body,
            Err(error) => {
                return body_error(
                    &error,
                    if matches!(route, SourceRoute::Subscribe) {
                        INVALID_SUBSCRIPTION
                    } else {
                        INVALID
                    },
                );
            }
        }
    };
    let actor = match tokio::task::spawn_blocking({
        let auth = auth.clone();
        let headers = parts.headers.clone();
        move || auth.authenticate(&headers)
    })
    .await
    {
        Ok(Ok(Some(actor))) => actor,
        Ok(Ok(None)) => return api_error(StatusCode::UNAUTHORIZED, "Authentication required"),
        _ => return internal_error(),
    };
    if !matches!(route, SourceRoute::List | SourceRoute::ExportOpml)
        && matches!(
            actor,
            Actor::Token {
                scope: Scope::ReadOnly,
                ..
            }
        )
    {
        return api_error(StatusCode::FORBIDDEN, "Insufficient permission");
    }
    if matches!(route, SourceRoute::Subscribe) {
        let input = is_json(&parts.headers).then(|| parse_json(&body)).flatten();
        let Some(input) = input.as_ref().and_then(SubscribeInput::parse) else {
            return api_error(StatusCode::BAD_REQUEST, INVALID_SUBSCRIPTION);
        };
        return subscribe_feed(auth, actor, input, api_port).await;
    }
    tokio::task::spawn_blocking(move || {
        let tenant_id = actor.tenant_id();
        let not_found = || api_error(StatusCode::NOT_FOUND, "Source not found");
        match route {
            SourceRoute::Subscribe => unreachable!(),
            SourceRoute::List => match auth
                .read_connection()
                .and_then(|conn| sources::list(&conn, tenant_id))
            {
                Ok(rows) => Json(rows).into_response(),
                Err(_) => internal_error(),
            },
            SourceRoute::ExportOpml => match auth
                .read_connection()
                .and_then(|conn| sources::export_opml(&conn, tenant_id))
            {
                Ok(opml) => (
                    [
                        (header::CONTENT_TYPE, "text/xml; charset=utf-8"),
                        (
                            header::CONTENT_DISPOSITION,
                            r#"attachment; filename="snatch.opml""#,
                        ),
                    ],
                    opml,
                )
                    .into_response(),
                Err(_) => internal_error(),
            },
            SourceRoute::ImportOpml => {
                if declared_oversize || body.len() > OPML_BODY_LIMIT {
                    return api_error(StatusCode::PAYLOAD_TOO_LARGE, "OPML is too large");
                }
                if !matches!(
                    media_type(&parts.headers).as_str(),
                    "text/xml" | "application/xml" | "text/x-opml" | "application/x-opml+xml"
                ) {
                    return api_error(
                        StatusCode::UNSUPPORTED_MEDIA_TYPE,
                        "Send an OPML XML document",
                    );
                }
                let Ok(subscriptions) = sources::parse_opml(&body) else {
                    return api_error(StatusCode::BAD_REQUEST, "Invalid OPML document");
                };
                match auth.write_connection().and_then(|mut conn| {
                    Ok(sources::add_subscriptions(
                        &mut conn,
                        tenant_id,
                        &subscriptions,
                    )?)
                }) {
                    Ok(added) => Json(json!({ "imported": added.len() })).into_response(),
                    Err(_) => internal_error(),
                }
            }
            SourceRoute::Patch(id) => {
                let Some(id) = parse_id(&id) else {
                    return not_found();
                };
                let input = is_json(&parts.headers).then(|| parse_json(&body)).flatten();
                let Some(patch) = input.as_ref().and_then(SourcePatch::parse) else {
                    return api_error(StatusCode::BAD_REQUEST, INVALID);
                };
                match auth
                    .write_connection()
                    .and_then(|conn| Ok(sources::patch(&conn, tenant_id, &id, patch)?))
                {
                    Ok(Some(source)) => Json(source).into_response(),
                    Ok(None) => not_found(),
                    Err(_) => internal_error(),
                }
            }
            SourceRoute::Unsubscribe(id) => {
                let Some(id) = parse_id(&id) else {
                    return not_found();
                };
                match auth
                    .write_connection()
                    .and_then(|conn| Ok(sources::unsubscribe(&conn, tenant_id, &id)?))
                {
                    Ok(true) => StatusCode::NO_CONTENT.into_response(),
                    Ok(false) => not_found(),
                    Err(_) => internal_error(),
                }
            }
        }
    })
    .await
    .unwrap_or_else(|_| internal_error())
}

async fn subscribe_feed(
    auth: Auth,
    actor: Actor,
    input: SubscribeInput,
    api_port: u16,
) -> Response {
    let conflict = || api_error(StatusCode::CONFLICT, "Feed is already subscribed");
    let tenant_id = actor.tenant_id().to_owned();
    let address = input.address().to_owned();
    match tokio::task::spawn_blocking({
        let auth = auth.clone();
        let tenant_id = tenant_id.clone();
        move || sources::subscribed(&auth.read_connection()?, &tenant_id, &address)
    })
    .await
    {
        Ok(Ok(true)) => return conflict(),
        Ok(Ok(false)) => {}
        _ => return internal_error(),
    }
    let subscription = match input {
        SubscribeInput::Custom(subscription) => subscription,
        SubscribeInput::Discover(url) => match crate::feed_fetch::discover(url, api_port).await {
            Some(subscription) => subscription,
            None => {
                return api_error(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "Unable to find an RSS or Atom feed at this URL",
                );
            }
        },
    };
    match tokio::task::spawn_blocking(move || {
        auth.write_connection().and_then(|mut conn| {
            Ok(sources::add_subscriptions(&mut conn, &tenant_id, &[subscription])?.pop())
        })
    })
    .await
    {
        Ok(Ok(Some(source))) => (StatusCode::CREATED, Json(source)).into_response(),
        Ok(Ok(None)) => conflict(),
        _ => internal_error(),
    }
}

async fn receive_book(
    auth: Auth,
    storage: Arc<BookStorage>,
    request: Request,
    api_port: u16,
) -> Response {
    let (parts, body) = request.into_parts();
    let headers = parts.headers;
    let (auth, actor, headers) = match tokio::task::spawn_blocking(move || {
        let actor = auth.authenticate(&headers);
        (auth, actor, headers)
    })
    .await
    {
        Ok((auth, Ok(Some(actor)), headers)) => (auth, actor, headers),
        Ok((_, Ok(None), _)) => {
            return api_error(StatusCode::UNAUTHORIZED, "Authentication required");
        }
        _ => return internal_error(),
    };
    if matches!(
        actor,
        Actor::Token {
            scope: Scope::ReadOnly,
            ..
        }
    ) {
        return api_error(StatusCode::FORBIDDEN, "Insufficient permission");
    }
    let Ok(slot) = BOOK_UPLOADS.try_acquire() else {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Book uploads are busy; retry shortly",
        );
    };
    let Some(limit) = book_upload::limit() else {
        return internal_error();
    };
    let (staged, raw_name, source_url) = if parts.uri.path() == "/api/books/import" {
        const INVALID: &str = "Enter an HTTP or HTTPS URL without credentials";
        if !is_json(&headers) {
            return api_error(StatusCode::BAD_REQUEST, INVALID);
        }
        let body = match to_bytes(body, API_BODY_LIMIT).await {
            Ok(body) => body,
            Err(error) => return body_error(&error, INVALID),
        };
        let Some(url) = parse_json(&body).and_then(|value| {
            let object = value.as_object()?;
            let url = crate::items::trim_text(object.get("url")?.as_str()?);
            if object.len() != 1 || url.encode_utf16().count() > 8192 {
                return None;
            }
            crate::feed_fetch::http_url(url, None)
        }) else {
            return api_error(StatusCode::BAD_REQUEST, INVALID);
        };
        let (staged, url) = match StagedBook::download(url, limit, api_port).await {
            Ok(book) => book,
            Err(error) => return upload_error(error),
        };
        let name = url.path().rsplit('/').next().map(str::to_owned);
        (staged, name, String::from(url))
    } else {
        if headers
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok()?.parse::<u64>().ok())
            .is_some_and(|length| length > limit)
        {
            return upload_error(UploadError::TooLarge);
        }
        let staged = match StagedBook::receive(body, limit).await {
            Ok(staged) => staged,
            Err(error) => return upload_error(error),
        };
        let name = headers.get("x-filename").map(|value| {
            value
                .as_bytes()
                .iter()
                .map(|&byte| char::from(byte))
                .collect::<String>()
        });
        (staged, name, String::new())
    };
    let result = tokio::spawn(async move {
        let _slot = slot;
        staged
            .save(
                auth,
                &storage,
                actor.tenant_id().to_owned(),
                raw_name.as_deref(),
                &source_url,
            )
            .await
    })
    .await;
    match result {
        Ok(Ok(id)) => (StatusCode::CREATED, Json(json!({ "id": id }))).into_response(),
        Ok(Err(error)) => upload_error(error),
        Err(_) => internal_error(),
    }
}

fn upload_error(error: UploadError) -> Response {
    match error {
        UploadError::TooLarge => api_error(StatusCode::PAYLOAD_TOO_LARGE, "Book is too large"),
        UploadError::InvalidBook => api_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Expected a valid PDF or EPUB",
        ),
        UploadError::TimedOut => api_error(StatusCode::REQUEST_TIMEOUT, "Upload timed out"),
        UploadError::Download => api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Unable to download book from URL",
        ),
        UploadError::Internal => internal_error(),
    }
}

async fn book_request(
    auth: Auth,
    route: BookRoute,
    storage: Option<Arc<BookStorage>>,
    request: Request,
) -> Response {
    const INVALID: &str = "Invalid book progress";
    let (parts, body) = request.into_parts();
    let body = if matches!(route, BookRoute::Progress(_)) {
        if parts
            .headers
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok()?.parse::<u64>().ok())
            .is_some_and(|length| length > API_BODY_LIMIT as u64)
        {
            return api_error(StatusCode::PAYLOAD_TOO_LARGE, "Request too large");
        }
        match to_bytes(body, API_BODY_LIMIT).await {
            Ok(body) => body,
            Err(error) => return body_error(&error, INVALID),
        }
    } else {
        Default::default()
    };
    tokio::task::spawn_blocking(move || {
        let actor = match auth.authenticate(&parts.headers) {
            Ok(Some(actor)) => actor,
            Ok(None) => return api_error(StatusCode::UNAUTHORIZED, "Authentication required"),
            Err(_) => return internal_error(),
        };
        let tenant_id = actor.tenant_id();
        let not_found = || api_error(StatusCode::NOT_FOUND, "Book not found");
        match route {
            BookRoute::Detail(id) => {
                let Some(id) = parse_id(&id) else {
                    return not_found();
                };
                match auth
                    .read_connection()
                    .and_then(|conn| books::get(&conn, tenant_id, &id))
                {
                    Ok(Some(book)) => Json(book.into_json()).into_response(),
                    Ok(None) => not_found(),
                    Err(_) => internal_error(),
                }
            }
            BookRoute::Asset(id, variant) => {
                let (Some(id), Some(storage)) = (parse_id(&id), storage) else {
                    return not_found();
                };
                let asset = match auth
                    .read_connection()
                    .and_then(|conn| books::get(&conn, tenant_id, &id))
                {
                    Ok(Some(book)) => book.asset(variant),
                    Ok(None) => None,
                    Err(_) => return internal_error(),
                };
                let Some(asset) = asset else {
                    return not_found();
                };
                let (file, length) = match storage.get(tenant_id, &id, &asset) {
                    Ok(Some(file)) => file,
                    Ok(None) => return not_found(),
                    Err(_) => return internal_error(),
                };
                let body = if parts.method == Method::HEAD {
                    Body::empty()
                } else {
                    Body::from_stream(ReaderStream::new(
                        tokio::fs::File::from_std(file).take(length),
                    ))
                };
                let mut response = Response::new(body);
                let headers = response.headers_mut();
                headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(asset.mime));
                headers.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
                headers.insert(
                    header::CONTENT_SECURITY_POLICY,
                    HeaderValue::from_static("sandbox; default-src 'none'"),
                );
                if let Some(attachment) = asset.attachment {
                    let Ok(value) = HeaderValue::from_str(&attachment) else {
                        return internal_error();
                    };
                    headers.insert(header::CONTENT_DISPOSITION, value);
                }
                response
            }
            BookRoute::Progress(id) => {
                if matches!(
                    actor,
                    Actor::Token {
                        scope: Scope::ReadOnly,
                        ..
                    }
                ) {
                    return api_error(StatusCode::FORBIDDEN, "Insufficient permission");
                }
                let Some(id) = parse_id(&id) else {
                    return not_found();
                };
                let progress = is_json(&parts.headers)
                    .then(|| parse_json(&body))
                    .flatten()
                    .and_then(Progress::parse);
                let Some(progress) = progress else {
                    return api_error(StatusCode::BAD_REQUEST, INVALID);
                };
                match auth.write_connection().and_then(|mut conn| {
                    Ok(books::save_progress(&mut conn, tenant_id, &id, progress)?)
                }) {
                    Ok(ProgressUpdate::Saved(position)) => Json(position).into_response(),
                    Ok(ProgressUpdate::Missing) => not_found(),
                    Ok(ProgressUpdate::Mismatch) => {
                        api_error(StatusCode::BAD_REQUEST, "Progress does not match this book")
                    }
                    Err(_) => internal_error(),
                }
            }
        }
    })
    .await
    .unwrap_or_else(|_| internal_error())
}

async fn item_read(auth: Auth, route: ItemRead, request: Request) -> Response {
    let (parts, _) = request.into_parts();
    tokio::task::spawn_blocking(move || {
        let actor = match auth.authenticate(&parts.headers) {
            Ok(Some(actor)) => actor,
            Ok(None) => return api_error(StatusCode::UNAUTHORIZED, "Authentication required"),
            Err(_) => return internal_error(),
        };
        let tenant_id = actor.tenant_id();
        let result = match route {
            ItemRead::List => {
                let Some(query) = ItemQuery::parse(parts.uri.query().unwrap_or_default()) else {
                    return api_error(StatusCode::BAD_REQUEST, "Invalid item filters");
                };
                auth.read_connection()
                    .and_then(|conn| items::list(&conn, tenant_id, query))
                    .map(serde_json::Value::Array)
            }
            ItemRead::Detail(id) => {
                let Some(id) = parse_id(&id) else {
                    return api_error(StatusCode::NOT_FOUND, "Item not found");
                };
                match auth
                    .read_connection()
                    .and_then(|conn| items::get(&conn, tenant_id, &id))
                {
                    Ok(Some(item)) => Ok(item),
                    Ok(None) => return api_error(StatusCode::NOT_FOUND, "Item not found"),
                    Err(error) => Err(error),
                }
            }
            ItemRead::Tags => auth
                .read_connection()
                .and_then(|conn| items::tags(&conn, tenant_id))
                .map(serde_json::Value::Array),
        };
        match result {
            Ok(value) => Json(value).into_response(),
            Err(_) => internal_error(),
        }
    })
    .await
    .unwrap_or_else(|_| internal_error())
}

async fn item_write(auth: Auth, mut route: ItemWrite, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let invalid = route.invalid_input();
    let body = match to_bytes(body, API_BODY_LIMIT).await {
        Ok(body) => body,
        Err(error) => return body_error(&error, invalid),
    };
    tokio::task::spawn_blocking(move || {
        let actor = match auth.authenticate(&parts.headers) {
            Ok(Some(Actor::Token {
                scope: Scope::ReadOnly,
                ..
            })) => {
                return api_error(StatusCode::FORBIDDEN, "Insufficient permission");
            }
            Ok(Some(actor)) => actor,
            Ok(None) => return api_error(StatusCode::UNAUTHORIZED, "Authentication required"),
            Err(_) => return internal_error(),
        };
        match &mut route {
            ItemWrite::Patch(id)
            | ItemWrite::FullContent(id)
            | ItemWrite::Refetch(id)
            | ItemWrite::Paste(id) => {
                let Some(normalized) = parse_id(id) else {
                    return api_error(StatusCode::NOT_FOUND, "Item not found");
                };
                *id = normalized;
            }
            _ => {}
        }
        let invalid_input = || api_error(StatusCode::BAD_REQUEST, invalid);
        let input = || is_json(&parts.headers).then(|| parse_json(&body)).flatten();
        let tenant_id = actor.tenant_id();
        let result = match route {
            ItemWrite::Create => {
                let Some(url) = input().as_ref().and_then(items::submitted_url) else {
                    return invalid_input();
                };
                auth.write_connection()
                    .and_then(|mut conn| Ok(items::create(&mut conn, tenant_id, &url)?))
                    .map(|id| (StatusCode::CREATED, Json(json!({ "id": id }))).into_response())
            }
            ItemWrite::Patch(id) => {
                let input = input();
                let Some(patch) = input.as_ref().and_then(ItemPatch::parse) else {
                    return invalid_input();
                };
                let summary = items::summary_requested(parts.uri.query().unwrap_or_default());
                auth.write_connection()
                    .and_then(|conn| Ok(items::patch(&conn, tenant_id, &id, patch, summary)?))
                    .map(|item| match item {
                        Some(item) => Json(item).into_response(),
                        None => api_error(StatusCode::NOT_FOUND, "Item not found"),
                    })
            }
            ItemWrite::MarkAllRead => {
                let Some(scope) = input().as_ref().and_then(MarkReadScope::parse) else {
                    return invalid_input();
                };
                auth.write_connection()
                    .and_then(|conn| Ok(items::mark_all_read(&conn, tenant_id, scope)?))
                    .map(|count| Json(json!({ "updatedCount": count })).into_response())
            }
            ItemWrite::FullContent(id) => {
                let Some(browser_only) = input().as_ref().and_then(items::browser_only) else {
                    return invalid_input();
                };
                auth.write_connection()
                    .and_then(|mut conn| {
                        Ok(items::full_content(
                            &mut conn,
                            tenant_id,
                            &id,
                            browser_only,
                        )?)
                    })
                    .map(|item| match item {
                        Some(item) => {
                            let status = if item["fullContentStatus"] == "pending" {
                                StatusCode::ACCEPTED
                            } else {
                                StatusCode::OK
                            };
                            (status, Json(item)).into_response()
                        }
                        None => api_error(
                            StatusCode::NOT_FOUND,
                            "RSS article with a valid URL not found",
                        ),
                    })
            }
            ItemWrite::Refetch(id) => auth
                .write_connection()
                .and_then(|mut conn| Ok(items::refetch(&mut conn, tenant_id, &id)?))
                .map(|item| match item {
                    Some(item) => (StatusCode::ACCEPTED, Json(item)).into_response(),
                    None => api_error(StatusCode::NOT_FOUND, "Item not found"),
                }),
            ItemWrite::Paste(id) => {
                let input = input();
                let Some(text) = input.as_ref().and_then(items::pasted_text) else {
                    return invalid_input();
                };
                auth.write_connection()
                    .and_then(|mut conn| Ok(items::paste(&mut conn, tenant_id, &id, text)?))
                    .map(|item| match item {
                        Some(item) => Json(item).into_response(),
                        None => api_error(StatusCode::NOT_FOUND, "Item not found"),
                    })
            }
        };
        result.unwrap_or_else(|_| internal_error())
    })
    .await
    .unwrap_or_else(|_| internal_error())
}

async fn auth_me(auth: Auth, headers: HeaderMap) -> Response {
    let allow_signup = auth.signup_enabled();
    match tokio::task::spawn_blocking(move || auth.authenticate(&headers)).await {
        Ok(Ok(actor)) => {
            let user = match actor {
                Some(Actor::Member(member)) => json!({ "email": member.email }),
                _ => serde_json::Value::Null,
            };
            Json(json!({ "user": user, "allowSignup": allow_signup })).into_response()
        }
        _ => internal_error(),
    }
}

async fn tokens(auth: Auth, route: TokenRoute, request: Request) -> Response {
    const INVALID_TOKEN: &str = "Invalid token name or scope";
    let (parts, body) = request.into_parts();
    let body = match to_bytes(body, API_BODY_LIMIT).await {
        Ok(body) => body,
        Err(error) => return body_error(&error, INVALID_TOKEN),
    };
    tokio::task::spawn_blocking(move || {
        let member = match auth.authenticate(&parts.headers) {
            Ok(Some(Actor::Member(member))) => member,
            Ok(Some(Actor::Token { .. })) => {
                return api_error(StatusCode::FORBIDDEN, "Insufficient permission");
            }
            Ok(None) => return api_error(StatusCode::UNAUTHORIZED, "Authentication required"),
            Err(_) => return internal_error(),
        };
        match route {
            TokenRoute::List => match auth.list_tokens(&member) {
                Ok(summaries) => Json(summaries.into_iter().map(token_summary).collect::<Vec<_>>())
                    .into_response(),
                Err(_) => internal_error(),
            },
            TokenRoute::Create => {
                let input = is_json(&parts.headers).then(|| parse_json(&body)).flatten();
                let Some((name, scope)) = input.as_ref().and_then(token_input) else {
                    return api_error(StatusCode::BAD_REQUEST, INVALID_TOKEN);
                };
                match auth.create_token(&member, name, scope) {
                    Ok((summary, token)) => {
                        let mut response = token_summary(summary);
                        response["token"] = json!(token);
                        (StatusCode::CREATED, Json(response)).into_response()
                    }
                    Err(_) => internal_error(),
                }
            }
            TokenRoute::Revoke(id) => {
                let not_found = || api_error(StatusCode::NOT_FOUND, "Token not found");
                let Some(id) = parse_id(&id) else {
                    return not_found();
                };
                match auth.revoke_token(&member, &id) {
                    Ok(true) => StatusCode::NO_CONTENT.into_response(),
                    Ok(false) => not_found(),
                    Err(_) => internal_error(),
                }
            }
        }
    })
    .await
    .unwrap_or_else(|_| internal_error())
}

async fn outbound_request(
    auth: Auth,
    mut route: OutboundRoute,
    request: Request,
    api_port: u16,
) -> Response {
    const INVALID: &str = "Invalid webhook target";
    let not_found = || api_error(StatusCode::NOT_FOUND, "Webhook target not found");
    let (parts, body) = request.into_parts();
    if declared_body_too_large(&parts.headers) {
        return api_error(StatusCode::PAYLOAD_TOO_LARGE, "Request too large");
    }
    let body = match to_bytes(body, API_BODY_LIMIT).await {
        Ok(body) => body,
        Err(error) => return body_error(&error, INVALID),
    };
    let json_content = is_json(&parts.headers);
    let member = match tokio::task::spawn_blocking({
        let auth = auth.clone();
        move || auth.authenticate(&parts.headers)
    })
    .await
    {
        Ok(Ok(Some(Actor::Member(member)))) => member,
        Ok(Ok(Some(Actor::Token { .. }))) => {
            return api_error(StatusCode::FORBIDDEN, "Insufficient permission");
        }
        Ok(Ok(None)) => return api_error(StatusCode::UNAUTHORIZED, "Authentication required"),
        _ => return internal_error(),
    };
    if let OutboundRoute::Patch(id) | OutboundRoute::Delete(id) | OutboundRoute::Rotate(id) =
        &mut route
    {
        let Some(normalized) = parse_id(id) else {
            return not_found();
        };
        *id = normalized;
    }

    let (changes, url) = if matches!(route, OutboundRoute::Create | OutboundRoute::Patch(_)) {
        let input = json_content.then(|| parse_json(&body)).flatten();
        let Some(changes) = input
            .as_ref()
            .and_then(TargetChanges::parse)
            .filter(|changes| !matches!(route, OutboundRoute::Create) || changes.can_create())
        else {
            return api_error(StatusCode::BAD_REQUEST, INVALID);
        };
        let url = if let Some(raw) = changes.url.as_deref() {
            let invalid_destination =
                || api_error(StatusCode::BAD_REQUEST, "Invalid webhook destination");
            let Some(url) = crate::feed_fetch::feed_url(raw, None) else {
                return invalid_destination();
            };
            if crate::feed_fetch::webhook_destination(&url, api_port)
                .await
                .is_none()
            {
                return invalid_destination();
            }
            Some(url)
        } else {
            None
        };
        (Some(changes), url)
    } else {
        (None, None)
    };

    tokio::task::spawn_blocking(move || {
        let tenant_id = &member.tenant_id;
        let issue_secret = |id: &str| {
            outbound::signing_secret(tenant_id, id).map_err(|error| match error {
                SecretError::InvalidKey => api_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Webhook encryption key is unavailable or invalid",
                ),
                SecretError::GenerationFailed => internal_error(),
            })
        };
        let result = match route {
            OutboundRoute::Targets => {
                return auth
                    .read_connection()
                    .and_then(|conn| outbound::targets(&conn, tenant_id))
                    .map_or_else(|_| internal_error(), |rows| Json(rows).into_response());
            }
            OutboundRoute::Deliveries => {
                return auth
                    .read_connection()
                    .and_then(|conn| outbound::deliveries(&conn, tenant_id))
                    .map_or_else(|_| internal_error(), |rows| Json(rows).into_response());
            }
            OutboundRoute::Create => {
                let id = uuid::Uuid::new_v4().to_string();
                let (secret, sealed) = match issue_secret(&id) {
                    Ok(issued) => issued,
                    Err(response) => return response,
                };
                let changes = changes.expect("validated target");
                auth.write_connection().and_then(|conn| {
                    let mut target = outbound::create(
                        &conn,
                        tenant_id,
                        &id,
                        url.as_ref().expect("validated URL").as_str(),
                        &sealed,
                        changes,
                    )?;
                    target["secret"] = json!(secret);
                    Ok((StatusCode::CREATED, Json(target)).into_response())
                })
            }
            OutboundRoute::Patch(id) => {
                let changes = changes.expect("validated patch");
                auth.write_connection().and_then(|mut conn| {
                    Ok(outbound::patch(
                        &mut conn,
                        tenant_id,
                        &id,
                        url.as_ref().map(Url::as_str),
                        changes,
                    )?
                    .map_or_else(not_found, |target| Json(target).into_response()))
                })
            }
            OutboundRoute::Delete(id) => auth.write_connection().and_then(|mut conn| {
                Ok(if outbound::delete(&mut conn, tenant_id, &id)? {
                    StatusCode::NO_CONTENT.into_response()
                } else {
                    not_found()
                })
            }),
            OutboundRoute::Rotate(id) => {
                let (secret, sealed) = match issue_secret(&id) {
                    Ok(issued) => issued,
                    Err(response) => return response,
                };
                auth.write_connection().and_then(|conn| {
                    Ok(if outbound::rotate(&conn, tenant_id, &id, &sealed)? {
                        Json(json!({ "secret": secret })).into_response()
                    } else {
                        not_found()
                    })
                })
            }
        };
        result.unwrap_or_else(|_| internal_error())
    })
    .await
    .unwrap_or_else(|_| internal_error())
}

async fn ai_request(auth: Auth, route: AiRoute, request: Request, api_port: u16) -> Response {
    const INVALID: &str = "Invalid AI settings";
    let failed = || {
        api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not process AI request",
        )
    };
    let (parts, body) = request.into_parts();
    if declared_body_too_large(&parts.headers) {
        return api_error(StatusCode::PAYLOAD_TOO_LARGE, "Request too large");
    }
    let body = match to_bytes(body, API_BODY_LIMIT).await {
        Ok(body) => body,
        Err(error) => {
            return body_error(
                &error,
                if matches!(route, AiRoute::Ask(_)) {
                    "Enter a question"
                } else {
                    INVALID
                },
            );
        }
    };
    let json_content = is_json(&parts.headers);
    let actor = match tokio::task::spawn_blocking({
        let auth = auth.clone();
        move || auth.authenticate(&parts.headers)
    })
    .await
    {
        Ok(Ok(Some(actor))) => actor,
        Ok(Ok(None)) => return api_error(StatusCode::UNAUTHORIZED, "Authentication required"),
        _ => return internal_error(),
    };
    let allowed = match (&route, &actor) {
        (AiRoute::Config | AiRoute::SaveConfig, _) => matches!(actor, Actor::Member(_)),
        (
            AiRoute::Generate(..) | AiRoute::Ask(_),
            Actor::Token {
                scope: Scope::ReadOnly,
                ..
            },
        ) => false,
        _ => true,
    };
    if !allowed {
        return api_error(StatusCode::FORBIDDEN, "Insufficient permission");
    }

    if let AiRoute::Generate(id, _) | AiRoute::Ask(id) = &route {
        let Some(id) = parse_id(id) else {
            return api_error(StatusCode::NOT_FOUND, "Item not found");
        };
        let action = match route {
            AiRoute::Generate(_, kind) => Action::Generate {
                kind,
                force: matches!(kind, JobKind::Summary)
                    && parse_json(&body)
                        .and_then(|input| input.get("force").and_then(Value::as_bool))
                        == Some(true),
            },
            AiRoute::Ask(_) => {
                let input = json_content.then(|| parse_json(&body)).flatten();
                let Some(action) = input.as_ref().and_then(Action::ask) else {
                    return api_error(StatusCode::BAD_REQUEST, "Enter a question");
                };
                action
            }
            _ => unreachable!(),
        };
        return match ai::run(auth, actor.tenant_id().to_owned(), id, action, api_port).await {
            Ok(value) => Json(value).into_response(),
            Err(error) => api_error(error.status, error.message),
        };
    }

    if matches!(route, AiRoute::SaveConfig) {
        let input = json_content.then(|| parse_json(&body)).flatten();
        let Some(settings) = input.as_ref().and_then(Settings::parse) else {
            return api_error(StatusCode::BAD_REQUEST, INVALID);
        };
        if let Some(url) = &settings.provider
            && (url.as_str().trim_end_matches('/').encode_utf16().count() > 8192
                || crate::feed_fetch::fetch_destination(url, api_port)
                    .await
                    .is_none())
        {
            return api_error(
                StatusCode::BAD_REQUEST,
                "Provider URL is unavailable or disallowed",
            );
        }
        return tokio::task::spawn_blocking(move || {
            let Ok(mut conn) = auth.write_connection() else {
                return failed();
            };
            match ai::save_config(&mut conn, actor.tenant_id(), settings) {
                Ok(config) => Json(config.public()).into_response(),
                Err(SaveError::Encryption) => api_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "AI encryption key is unavailable or invalid",
                ),
                Err(SaveError::OriginChanged) => api_error(
                    StatusCode::CONFLICT,
                    "Provide a new API key or clear the existing key when changing provider origin",
                ),
                Err(SaveError::InsecureTransport) => {
                    api_error(StatusCode::BAD_REQUEST, "Use HTTPS for provider API keys")
                }
                Err(SaveError::Database) => failed(),
            }
        })
        .await
        .unwrap_or_else(|_| failed());
    }

    tokio::task::spawn_blocking(move || {
        let tenant_id = actor.tenant_id();
        match route {
            AiRoute::Config => auth
                .read_connection()
                .and_then(|conn| ai::read_config(&conn, tenant_id))
                .map_or_else(
                    |_| failed(),
                    |config| Json(config.unwrap_or_default().public()).into_response(),
                ),
            AiRoute::Item(id) => {
                let not_found = || api_error(StatusCode::NOT_FOUND, "Item not found");
                let Some(id) = parse_id(&id) else {
                    return not_found();
                };
                match auth
                    .read_connection()
                    .and_then(|conn| ai::read_item(&conn, tenant_id, &id))
                {
                    Ok(Some(item)) => Json(item).into_response(),
                    Ok(None) => not_found(),
                    Err(_) => failed(),
                }
            }
            AiRoute::SaveConfig | AiRoute::Generate(..) | AiRoute::Ask(_) => unreachable!(),
        }
    })
    .await
    .unwrap_or_else(|_| failed())
}

fn token_input(input: &Value) -> Option<(&str, Scope)> {
    let name = filter_text(input.get("name")?.as_str()?, 1, 100)?;
    let scope = Scope::parse(input.get("scope")?.as_str()?)?;
    Some((name, scope))
}

fn token_summary(summary: TokenSummary) -> Value {
    json!({
        "id": summary.id,
        "name": summary.name,
        "scope": summary.scope.as_str(),
        "createdAt": items::timestamp(Some(summary.created_at)),
    })
}

async fn auth_write(auth: Auth, route: AuthWrite, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let secure = is_https(&parts.uri, &parts.headers);
    let body = match to_bytes(body, API_BODY_LIMIT).await {
        Ok(body) => body,
        Err(error) => return body_error(&error, "Invalid credentials"),
    };

    if matches!(route, AuthWrite::Logout) {
        return match tokio::task::spawn_blocking(move || auth.logout(&parts.headers)).await {
            Ok(Ok(())) => with_cookie(StatusCode::NO_CONTENT.into_response(), "", secure),
            _ => internal_error(),
        };
    }
    let signup = matches!(route, AuthWrite::Signup);
    if signup && !auth.signup_enabled() {
        return api_error(StatusCode::FORBIDDEN, "Signup is disabled");
    }
    let Some((email, password)) = is_json(&parts.headers)
        .then(|| credentials(&body))
        .flatten()
    else {
        return api_error(StatusCode::BAD_REQUEST, "Invalid credentials");
    };
    let permit = PASSWORD_WORK
        .acquire()
        .await
        .expect("password semaphore is never closed");
    match tokio::task::spawn_blocking(move || {
        let _permit = permit;
        if signup {
            auth.signup(email, &password)
        } else {
            auth.login(&email, &password)
        }
    })
    .await
    {
        Ok(Ok(Some(session))) => {
            let status = if signup {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            let response =
                (status, Json(json!({ "user": { "email": session.email } }))).into_response();
            with_cookie(response, &session.secret, secure)
        }
        Ok(Ok(None)) if signup => api_error(StatusCode::CONFLICT, "Email is already registered"),
        Ok(Ok(None)) => api_error(StatusCode::UNAUTHORIZED, "Invalid email or password"),
        _ => internal_error(),
    }
}

fn is_json(headers: &HeaderMap) -> bool {
    media_type(headers) == "application/json"
}

fn media_type(headers: &HeaderMap) -> String {
    headers
        .get_all(header::CONTENT_TYPE)
        .iter()
        .map(|value| value.to_str().unwrap_or("invalid"))
        .collect::<Vec<_>>()
        .join(", ")
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

fn body_error(error: &axum::Error, invalid: &str) -> Response {
    if std::error::Error::source(error)
        .is_some_and(|source| source.is::<http_body_util::LengthLimitError>())
    {
        api_error(StatusCode::PAYLOAD_TOO_LARGE, "Request too large")
    } else {
        api_error(StatusCode::BAD_REQUEST, invalid)
    }
}

fn parse_json(body: &[u8]) -> Option<Value> {
    let text = String::from_utf8_lossy(body);
    serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text)).ok()
}

fn credentials(body: &[u8]) -> Option<(String, String)> {
    let input = parse_json(body)?;
    let email = input.get("email")?.as_str()?;
    let password = input.get("password")?.as_str()?;
    Some((validate_credentials(email, password)?, password.to_owned()))
}

fn with_cookie(mut response: Response, value: &str, secure: bool) -> Response {
    let (age, http_only) = if value.is_empty() {
        (0, "")
    } else {
        (SESSION_LIFETIME, "; HttpOnly")
    };
    let secure = if secure { "; Secure" } else { "" };
    let cookie = format!(
        "{SESSION_COOKIE}={value}; Max-Age={age}; Path=/{http_only}{secure}; SameSite=Strict"
    );
    let mut cookie = HeaderValue::from_str(&cookie).expect("session cookie is ASCII");
    cookie.set_sensitive(true);
    response.headers_mut().insert(header::SET_COOKIE, cookie);
    response
}

fn api_error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

fn internal_error() -> Response {
    api_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

fn same_origin(request: &Request) -> bool {
    let headers = request.headers();
    let mut sites = headers.get_all("sec-fetch-site").iter();
    let site = sites.next();
    if sites.next().is_some() {
        return false;
    }
    if let Some(site) = site.filter(|value| !value.is_empty()) {
        return site == "same-origin" || site == "none";
    }
    let mut origins = headers.get_all(header::ORIGIN).iter();
    let origin = origins.next();
    if origins.next().is_some() {
        return false;
    }
    let Some(origin) = origin.filter(|value| !value.is_empty()) else {
        return true;
    };
    let uri = request.uri();
    let host = uri
        .authority()
        .map(|value| value.as_str())
        .or_else(|| headers.get(header::HOST)?.to_str().ok());
    host.and_then(|host| {
        Url::parse(&format!("{}://{host}", uri.scheme_str().unwrap_or("http"))).ok()
    })
    .is_some_and(|mut url| {
        if is_https(uri, headers) && url.set_scheme("https").is_err() {
            return false;
        }
        origin == url.origin().ascii_serialization().as_str()
    })
}

fn is_https(uri: &Uri, headers: &HeaderMap) -> bool {
    let mut protocols = headers.get_all("x-forwarded-proto").iter();
    uri.scheme_str() == Some("https")
        || (protocols.next().is_some_and(|value| value == "https") && protocols.next().is_none())
}

fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn mcp_unavailable() -> Response {
    let body = json!({
        "jsonrpc": "2.0",
        "id": null,
        "error": { "code": -32000, "message": "MCP is not implemented in the Rust API" }
    });
    no_store((StatusCode::NOT_IMPLEMENTED, Json(body)).into_response())
}

fn not_found() -> Response {
    (StatusCode::NOT_FOUND, "404 Not Found").into_response()
}

async fn reader(root: &Path, request: Request) -> Response {
    let path = request.uri().path();
    let relative = path.trim_start_matches('/');
    if !path.contains(['%', '\\'])
        && !path.contains("//")
        && !relative.split('/').any(|part| part == "." || part == "..")
        && let Some(file) = reader_file(root, relative).await
    {
        let hashed = VITE_ASSET.is_match(path);
        return serve_file(file, request, hashed).await;
    }

    let mut response = if request
        .headers()
        .get(header::ACCEPT)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|accept| accept.contains("text/html"))
        && let Some(index) = reader_file(root, "index.html").await
    {
        serve_file(index, request, false).await
    } else {
        not_found()
    };
    response
        .headers_mut()
        .append(header::VARY, HeaderValue::from_static("Accept"));
    response
}

async fn reader_file(root: &Path, relative: &str) -> Option<PathBuf> {
    let mut file = root.join(relative);
    if tokio::fs::metadata(&file).await.ok()?.is_dir() {
        file.push("index.html");
    }
    let canonical = tokio::fs::canonicalize(&file).await.ok()?;
    if canonical.starts_with(root) && tokio::fs::metadata(&canonical).await.ok()?.is_file() {
        Some(canonical)
    } else {
        None
    }
}

async fn serve_file(file: PathBuf, mut request: Request, hashed: bool) -> Response {
    let mime = match file.extension().and_then(|ext| ext.to_str()) {
        Some("html" | "htm") => Some("text/html; charset=utf-8"),
        Some("js" | "mjs") => Some("text/javascript; charset=utf-8"),
        Some("css") => Some("text/css; charset=utf-8"),
        Some("svg") => Some("image/svg+xml; charset=utf-8"),
        Some("txt") => Some("text/plain; charset=utf-8"),
        Some("map") => Some("application/json"),
        Some("webmanifest") => Some("application/manifest+json"),
        _ => None,
    };
    if request.method() == Method::HEAD {
        request.headers_mut().remove(header::RANGE);
    }
    let mut response = ServeFile::new(file)
        .oneshot(request)
        .await
        .unwrap()
        .into_response();
    if !response.status().is_success() {
        return response;
    }
    if let Some(mime) = mime {
        response
            .headers_mut()
            .insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    }
    let cache = if mime.is_some_and(|value| value.starts_with("text/html")) {
        Some("no-cache")
    } else if hashed {
        Some("public, max-age=31536000, immutable")
    } else {
        None
    };
    if let Some(cache) = cache {
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    }
    if response.status() != StatusCode::PARTIAL_CONTENT {
        response.headers_mut().remove(header::ACCEPT_RANGES);
    }
    response
}

fn compressible(_: StatusCode, _: Version, headers: &HeaderMap, _: &Extensions) -> bool {
    if headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .is_some_and(|length| length < 1024)
    {
        return false;
    }
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.split(';').next().unwrap_or_default())
        .is_some_and(|mime| {
            mime.starts_with("text/")
                || mime.ends_with("+json")
                || mime.ends_with("+xml")
                || matches!(
                    mime,
                    "application/json"
                        | "application/wasm"
                        | "application/xml"
                        | "font/otf"
                        | "font/ttf"
                )
        })
}
