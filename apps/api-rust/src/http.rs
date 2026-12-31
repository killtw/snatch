use std::{
    path::{Path, PathBuf},
    sync::LazyLock,
};

use axum::{
    Json, Router,
    body::Body,
    extract::{Request, State},
    http::{Extensions, HeaderMap, HeaderValue, Method, StatusCode, Version, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use regex::Regex;
use serde_json::json;
use snatch_api::auth::{Actor, Auth};
use tower::ServiceExt;
use tower_http::{compression::CompressionLayer, services::ServeFile};
use url::Url;

static VITE_ASSET: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/assets/[^/]+-[A-Za-z0-9_-]{8}\.[^/.]+$").unwrap());

#[derive(Clone)]
struct AppState {
    root: PathBuf,
    auth: Option<Auth>,
}

pub fn app(root: PathBuf, auth: Option<Auth>) -> Router {
    Router::new()
        .fallback(dispatch)
        .with_state(AppState { root, auth })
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
        Some("api") => api(state.auth, request).await,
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

async fn api(auth: Option<Auth>, request: Request) -> Response {
    let response = if !matches!(
        *request.method(),
        Method::GET | Method::HEAD | Method::OPTIONS
    ) && !same_origin(request.headers())
    {
        (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Cross-origin request" })),
        )
            .into_response()
    } else if request.uri().path() == "/api/health"
        && matches!(*request.method(), Method::GET | Method::HEAD)
    {
        Json(json!({ "status": "ok" })).into_response()
    } else if request.uri().path() == "/api/auth/me"
        && matches!(*request.method(), Method::GET | Method::HEAD)
        && let Some(auth) = auth
    {
        auth_me(auth, request.headers().clone()).await
    } else {
        (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "API endpoint not found" })),
        )
            .into_response()
    };
    no_store(response)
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
        _ => (StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error").into_response(),
    }
}

fn same_origin(headers: &HeaderMap) -> bool {
    if let Some(site) = headers.get("sec-fetch-site") {
        return site == "same-origin" || site == "none";
    }
    let Some(origin) = headers.get(header::ORIGIN) else {
        return true;
    };
    let scheme = if headers
        .get("x-forwarded-proto")
        .is_some_and(|value| value == "https")
    {
        "https"
    } else {
        "http"
    };
    headers
        .get(header::HOST)
        .and_then(|host| host.to_str().ok())
        .and_then(|host| Url::parse(&format!("{scheme}://{host}")).ok())
        .is_some_and(|url| origin == url.origin().ascii_serialization().as_str())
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
