use std::error::Error;

use axum::{
    Json,
    body::to_bytes,
    extract::Request,
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use rusqlite::Connection;
use serde_json::{Map, Value, json};
use snatch_api::auth::{Actor, Auth, Scope};

use crate::{http, items, sources};

const BODY_LIMIT: usize = 65_536;
const BATCH_LIMIT: usize = 100;
const VERSIONS: &[&str] = &[
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];

pub async fn handle(auth: Option<Auth>, api_port: u16, request: Request) -> Response {
    if request.uri().path() != "/mcp" {
        return http_error(StatusCode::NOT_FOUND, "MCP endpoint not found");
    }
    let Some(auth) = auth else {
        return http_error(
            StatusCode::NOT_IMPLEMENTED,
            "MCP requires a configured database",
        );
    };
    if !http::origin_matches(&request, false) {
        return http_error(StatusCode::FORBIDDEN, "Invalid Origin");
    }
    let (parts, body) = request.into_parts();
    let headers = parts.headers;
    if !headers.contains_key(header::AUTHORIZATION) {
        return unauthorized();
    }
    let Ok((auth, headers, actor)) = tokio::task::spawn_blocking(move || {
        let actor = auth.authenticate(&headers);
        (auth, headers, actor)
    })
    .await
    else {
        return internal_error();
    };
    let (tenant_id, scope) = match actor {
        Ok(Some(Actor::Token { tenant_id, scope })) => (tenant_id, scope),
        Ok(_) => return unauthorized(),
        Err(_) => return internal_error(),
    };
    if parts.method != Method::POST {
        return with_header(
            http_error(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed"),
            header::ALLOW,
            "POST",
        );
    }
    if !accepts_post(&headers) {
        return http_error(
            StatusCode::NOT_ACCEPTABLE,
            "Not Acceptable: Client must accept both application/json and text/event-stream",
        );
    }
    if headers.get_all(header::CONTENT_TYPE).iter().count() != 1 || !http::is_json(&headers) {
        return http_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Unsupported Media Type: Content-Type must be application/json",
        );
    }
    let parsed = match to_bytes(body, BODY_LIMIT).await {
        Ok(body) => serde_json::from_slice::<Value>(&body).ok(),
        Err(error)
            if error
                .source()
                .is_some_and(|source| source.is::<http_body_util::LengthLimitError>()) =>
        {
            return http_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Request body exceeds 65536 bytes",
            );
        }
        Err(_) => None,
    };
    let Some(parsed) = parsed else {
        return bad_request(-32700, "Parse error: Invalid JSON");
    };
    let messages = match &parsed {
        Value::Array(messages) if messages.is_empty() || messages.len() > BATCH_LIMIT => {
            return bad_request(-32600, "Invalid Request: Expected 1 to 100 messages");
        }
        Value::Array(messages) => messages.as_slice(),
        _ => std::slice::from_ref(&parsed),
    };
    let Some(messages) = messages
        .iter()
        .map(Message::parse)
        .collect::<Option<Vec<_>>>()
    else {
        return bad_request(-32700, "Parse error: Invalid JSON-RPC message");
    };
    if messages.iter().any(|msg| {
        matches!(
            msg,
            Message::Request {
                method: "initialize",
                ..
            }
        )
    }) {
        if messages.len() != 1 {
            return bad_request(
                -32600,
                "Invalid Request: Only one initialization request is allowed",
            );
        }
    } else {
        let mut versions = headers.get_all("mcp-protocol-version").iter();
        if versions.next().is_some_and(|value| {
            !value
                .to_str()
                .is_ok_and(|version| VERSIONS.contains(&version))
        }) || versions.next().is_some()
        {
            return http_error(
                StatusCode::BAD_REQUEST,
                "Bad Request: Unsupported protocol version",
            );
        }
    }
    let requests: Vec<_> = messages
        .into_iter()
        .filter_map(|msg| match msg {
            Message::Request { id, method, params } => {
                Some((id.clone(), method.to_owned(), params.cloned()))
            }
            Message::OneWay => None,
        })
        .collect();
    if requests.is_empty() {
        return StatusCode::ACCEPTED.into_response();
    }
    let session = ToolSession {
        auth,
        tenant_id,
        scope,
        api_port,
    };
    let mut responses = Vec::with_capacity(requests.len());
    for (id, method, params) in requests {
        responses.push(match dispatch(&session, &method, params.as_ref()).await {
            Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
            Err((code, message)) => rpc_error(id, code, message),
        });
    }
    if responses.len() == 1 {
        Json(responses.remove(0)).into_response()
    } else {
        Json(responses).into_response()
    }
}

fn accepts_post(headers: &HeaderMap) -> bool {
    let accepts = |media| {
        headers
            .get_all(header::ACCEPT)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(','))
            .any(|entry| {
                entry
                    .split(';')
                    .next()
                    .is_some_and(|essence| essence.trim().eq_ignore_ascii_case(media))
            })
    };
    accepts("application/json") && accepts("text/event-stream")
}

enum Message<'a> {
    Request {
        id: &'a Value,
        method: &'a str,
        params: Option<&'a Value>,
    },
    OneWay,
}

impl<'a> Message<'a> {
    fn parse(value: &'a Value) -> Option<Self> {
        let object = value.as_object()?;
        if object.get("jsonrpc")?.as_str()? != "2.0" {
            return None;
        }
        let id = object.get("id");
        if id.is_some_and(|value| !value.is_string() && !is_integer(value)) {
            return None;
        }
        if let Some(method) = object.get("method") {
            let method = method.as_str()?;
            let params = object.get("params");
            if params.is_some_and(|value| !value.is_object())
                || !object
                    .keys()
                    .all(|key| matches!(key.as_str(), "jsonrpc" | "id" | "method" | "params"))
            {
                return None;
            }
            return Some(id.map_or(Self::OneWay, |id| Self::Request { id, method, params }));
        }
        if id.is_some() && object.get("result").is_some_and(Value::is_object) && object.len() == 3 {
            return Some(Self::OneWay);
        }
        let error = object.get("error")?.as_object()?;
        (object.len() == 2 + usize::from(id.is_some())
            && is_integer(error.get("code")?)
            && error.get("message")?.is_string())
        .then_some(Self::OneWay)
    }
}

fn is_integer(value: &Value) -> bool {
    value
        .as_f64()
        .is_some_and(|number| number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0)
}

type RpcResult = Result<Value, (i32, &'static str)>;
const INVALID_PARAMS: (i32, &str) = (-32602, "Invalid params");
const INVALID: &str = "Invalid tool arguments";
const INTERNAL: &str = "Internal server error";
type ToolResult = Result<Value, &'static str>;

struct ToolSession {
    auth: Auth,
    tenant_id: String,
    scope: Scope,
    api_port: u16,
}

impl ToolSession {
    fn tools(&self) -> impl Iterator<Item = Tool> {
        Tool::ALL
            .into_iter()
            .filter(|tool| self.auth.can_write() || tool.destructive().is_none())
    }
}

async fn dispatch(session: &ToolSession, method: &str, params: Option<&Value>) -> RpcResult {
    let empty = json!({});
    let params = params.unwrap_or(&empty);
    match method {
        "initialize" => {
            let requested = params["protocolVersion"].as_str().ok_or(INVALID_PARAMS)?;
            if !params["capabilities"].is_object()
                || !params["clientInfo"]["name"].is_string()
                || !params["clientInfo"]["version"].is_string()
            {
                return Err(INVALID_PARAMS);
            }
            let version = if VERSIONS.contains(&requested) {
                requested
            } else {
                VERSIONS[0]
            };
            Ok(
                json!({"protocolVersion": version, "capabilities": {"tools": {"listChanged": true}},
                      "serverInfo": {"name": "snatch", "version": env!("CARGO_PKG_VERSION")}}),
            )
        }
        "ping" => Ok(empty),
        "tools/list" => {
            if params
                .get("cursor")
                .is_some_and(|cursor| !cursor.is_string())
            {
                return Err(INVALID_PARAMS);
            }
            Ok(json!({"tools": session.tools().map(Tool::definition).collect::<Vec<_>>()}))
        }
        "tools/call" => {
            let name = params["name"].as_str().ok_or(INVALID_PARAMS)?;
            let args = params.get("arguments").unwrap_or(&empty);
            if !args.is_object() {
                return Err(INVALID_PARAMS);
            }
            let tool = session.tools().find(|tool| tool.name() == name);
            let result = match tool {
                Some(tool) => tool.call(session, args).await,
                None => Err("Tool not found"),
            };
            Ok(match result {
                Ok(data) => {
                    json!({"content": [{"type": "text", "text": data.to_string()}], "structuredContent": data})
                }
                Err(message) => {
                    json!({"content": [{"type": "text", "text": message}], "isError": true})
                }
            })
        }
        _ => Err((-32601, "Method not found")),
    }
}

#[derive(Clone, Copy)]
enum Tool {
    SearchItems,
    ListItems,
    GetItem,
    ListTags,
    ListFeeds,
    SaveUrl,
    UpdateItem,
    DeleteItem,
    SubscribeFeed,
    UnsubscribeFeed,
}

impl Tool {
    const ALL: [Self; 10] = [
        Self::SearchItems,
        Self::ListItems,
        Self::GetItem,
        Self::ListTags,
        Self::ListFeeds,
        Self::SaveUrl,
        Self::UpdateItem,
        Self::DeleteItem,
        Self::SubscribeFeed,
        Self::UnsubscribeFeed,
    ];

    fn name(self) -> &'static str {
        match self {
            Self::SearchItems => "search_items",
            Self::ListItems => "list_items",
            Self::GetItem => "get_item",
            Self::ListTags => "list_tags",
            Self::ListFeeds => "list_feeds",
            Self::SaveUrl => "save_url",
            Self::UpdateItem => "update_item",
            Self::DeleteItem => "delete_item",
            Self::SubscribeFeed => "subscribe_feed",
            Self::UnsubscribeFeed => "unsubscribe_feed",
        }
    }

    fn destructive(self) -> Option<bool> {
        match self {
            Self::SaveUrl | Self::SubscribeFeed => Some(false),
            Self::UpdateItem | Self::DeleteItem | Self::UnsubscribeFeed => Some(true),
            _ => None,
        }
    }

    fn definition(self) -> Value {
        let (description, properties, required) = self.input();
        let annotations = match self.destructive() {
            None => json!({"readOnlyHint": true}),
            Some(destructive) => json!({"readOnlyHint": false, "destructiveHint": destructive}),
        };
        json!({"name": self.name(), "description": description,
            "inputSchema": {"type": "object", "properties": properties, "required": required, "additionalProperties": false},
            "annotations": annotations})
    }

    fn input(self) -> (&'static str, Map<String, Value>, &'static [&'static str]) {
        let (offset, limit) = self.page_fields();
        let mut properties = if self.destructive().is_none() {
            Map::from_iter([
                ("offset".into(), offset.schema()),
                ("limit".into(), limit.schema()),
            ])
        } else {
            Map::new()
        };
        let id = || ("id".into(), json!({"type": "string", "format": "uuid"}));
        let url = || ("url".into(), json!({"type": "string", "maxLength": 8192}));
        if matches!(self, Self::SearchItems | Self::ListItems) {
            properties.extend([
                ("location".into(), json!({"type": "string", "enum": ["inbox", "later", "archive", "feed"], "description": "Inbox contains unread items from inbox and feed. Feed contains all items in feed."})),
                ("tag".into(), json!({"type": "string", "minLength": 1, "maxLength": 100})),
                ("sourceId".into(), json!({"type": "string", "format": "uuid"})),
            ]);
        }
        let (description, required): (_, &[_]) = match self {
            Self::SearchItems => {
                properties.insert(
                    "q".into(),
                    json!({"type": "string", "minLength": 1, "maxLength": 400}),
                );
                (
                    "Search saved items by a case-insensitive substring of the title, URL, or ebook author, with optional filters.",
                    &["q"],
                )
            }
            Self::ListItems => {
                properties.insert(
                    "sort".into(),
                    json!({"type": "string", "enum": ["newest", "oldest", "title"]}),
                );
                (
                    "List saved items with optional filters and sort. Defaults to newest.",
                    &[],
                )
            }
            Self::GetItem => {
                properties.extend([id()]);
                (
                    "Read item metadata and a bounded Markdown chunk. Pass nextOffset to read the next chunk.",
                    &["id"],
                )
            }
            Self::ListTags => ("List saved item tags in alphabetical order.", &[]),
            Self::ListFeeds => ("List RSS subscriptions in title order.", &[]),
            Self::SaveUrl => {
                properties.extend([url()]);
                properties["url"]["format"] = json!("uri");
                (
                    "Save an HTTP or HTTPS URL to the inbox and schedule extraction.",
                    &["url"],
                )
            }
            Self::UpdateItem => {
                let tags = || json!({"type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 100}, "maxItems": 100});
                properties.extend([
                    id(),
                    (
                        "location".into(),
                        json!({"type": "string", "enum": ["inbox", "later", "archive", "feed"]}),
                    ),
                    ("isRead".into(), json!({"type": "boolean"})),
                    ("addTags".into(), tags()),
                    ("removeTags".into(), tags()),
                ]);
                (
                    "Set an item location or read state, and add or remove tags. Removal wins if a tag is in both lists.",
                    &["id"],
                )
            }
            Self::DeleteItem => {
                properties.extend([id()]);
                (
                    "Permanently delete an item and any original or cover files stored for it.",
                    &["id"],
                )
            }
            Self::SubscribeFeed => {
                properties.extend([
                    url(),
                    (
                        "title".into(),
                        json!({"type": "string", "minLength": 1, "maxLength": 512}),
                    ),
                ]);
                (
                    "Subscribe to an RSS or Atom feed and schedule polling.",
                    &["url"],
                )
            }
            Self::UnsubscribeFeed => {
                properties.extend([id()]);
                ("Unsubscribe from an RSS or Atom feed.", &["id"])
            }
        };
        (description, properties, required)
    }

    fn page_fields(self) -> (Field, Field) {
        match self {
            Self::GetItem => (
                Field {
                    min: 0,
                    max: 2_147_483_646,
                    default: 0,
                },
                Field {
                    min: 1,
                    max: 16_000,
                    default: 8_000,
                },
            ),
            _ => (
                Field {
                    min: 0,
                    max: MAX_OFFSET,
                    default: 0,
                },
                Field {
                    min: 1,
                    max: 100,
                    default: 25,
                },
            ),
        }
    }

    async fn call(self, session: &ToolSession, args: &Value) -> ToolResult {
        let writes = self.destructive().is_some();
        if writes && session.scope != Scope::ReadWrite {
            return Err("This tool requires a read_write PAT");
        }
        let (_, properties, required) = self.input();
        let object = args.as_object().ok_or(INVALID)?;
        if object.keys().any(|key| !properties.contains_key(key))
            || required.iter().any(|key| !object.contains_key(*key))
        {
            return Err(INVALID);
        }
        if matches!(self, Self::SubscribeFeed) {
            let input = sources::SubscribeInput::parse(args)
                .ok_or("Enter an HTTP or HTTPS feed URL without credentials")?;
            return sources::subscribe(&session.auth, &session.tenant_id, input, session.api_port)
                .await
                .map_err(|error| match error {
                    sources::SubscribeError::Duplicate => "Feed is already subscribed",
                    sources::SubscribeError::Unavailable => {
                        "Unable to find an RSS or Atom feed at this URL"
                    }
                    sources::SubscribeError::Internal => INTERNAL,
                });
        }
        let auth = session.auth.clone();
        let tenant_id = session.tenant_id.clone();
        let args = args.clone();
        tokio::task::spawn_blocking(move || {
            if writes {
                self.write(&auth, &tenant_id, &args)
            } else {
                let conn = auth.read_connection().map_err(|_| INTERNAL)?;
                self.read(&conn, &tenant_id, &args)
            }
        })
        .await
        .map_err(|_| INTERNAL)?
    }

    fn read(self, conn: &Connection, tenant_id: &str, args: &Value) -> ToolResult {
        let (offset, limit) = self.page_fields();
        let offset = offset.parse(args.get("offset")).ok_or(INVALID)?;
        let limit = limit.parse(args.get("limit")).ok_or(INVALID)?;
        let (key, rows) = match self {
            Self::SearchItems | Self::ListItems => {
                let search = if matches!(self, Self::SearchItems) {
                    Some(
                        items::mcp_filter_text(args["q"].as_str().ok_or(INVALID)?, 400)
                            .ok_or(INVALID)?
                            .to_owned(),
                    )
                } else {
                    None
                };
                let query =
                    items::ItemQuery::mcp(args, search, limit + 1, offset).ok_or(INVALID)?;
                ("items", items::list(conn, tenant_id, query))
            }
            Self::GetItem => {
                let id = items::parse_id(args["id"].as_str().ok_or(INVALID)?).ok_or(INVALID)?;
                return items::read_chunk(conn, tenant_id, &id, offset, limit)
                    .map_err(|_| INTERNAL)?
                    .ok_or("Item not found");
            }
            Self::ListTags => (
                "tags",
                items::tags(conn, tenant_id, i64::from(limit) + 1, offset),
            ),
            Self::ListFeeds => (
                "feeds",
                sources::list_page(conn, tenant_id, Some("rss"), i64::from(limit) + 1, offset),
            ),
            _ => unreachable!(),
        };
        let mut rows = rows.map_err(|_| INTERNAL)?;
        let end = offset + limit;
        let next = (rows.len() > limit as usize && end <= MAX_OFFSET).then_some(end);
        rows.truncate(limit as usize);
        Ok(json!({key: rows, "nextOffset": next}))
    }

    fn write(self, auth: &Auth, tenant_id: &str, args: &Value) -> ToolResult {
        let id = || items::parse_id(args["id"].as_str().ok_or(INVALID)?).ok_or(INVALID);
        let mut conn = auth.write_connection().map_err(|_| INTERNAL)?;
        match self {
            Self::SaveUrl => {
                let raw = items::mcp_filter_text(args["url"].as_str().ok_or(INVALID)?, 8192)
                    .ok_or(INVALID)?;
                let url = items::article_url(raw)
                    .ok_or("Enter an HTTP or HTTPS URL without credentials")?;
                let id = items::create(&mut conn, tenant_id, &url).map_err(|_| INTERNAL)?;
                Ok(json!({"id": id}))
            }
            Self::UpdateItem => {
                let id = id()?;
                let patch = items::TagPatch::parse(args).ok_or(INVALID)?;
                match items::patch_tags(&mut conn, tenant_id, &id, patch).map_err(|_| INTERNAL)? {
                    items::TagPatchResult::Updated(item) => Ok(item),
                    items::TagPatchResult::Missing => Err("Item not found"),
                    items::TagPatchResult::TooManyTags => Err("An item may have at most 100 tags"),
                }
            }
            Self::DeleteItem => {
                let id = id()?;
                items::delete(&mut conn, tenant_id, &id)
                    .map_err(|_| INTERNAL)?
                    .then(|| json!({"id": id}))
                    .ok_or("Item not found")
            }
            Self::UnsubscribeFeed => {
                let id = id()?;
                sources::unsubscribe(&conn, tenant_id, &id)
                    .map_err(|_| INTERNAL)?
                    .then(|| json!({"id": id}))
                    .ok_or("Feed not found")
            }
            _ => unreachable!(),
        }
    }
}

const MAX_OFFSET: u32 = 1_000_000;

struct Field {
    min: u32,
    max: u32,
    default: u32,
}

impl Field {
    fn schema(&self) -> Value {
        json!({"type": "integer", "minimum": self.min, "maximum": self.max, "default": self.default})
    }

    fn parse(&self, value: Option<&Value>) -> Option<u32> {
        let Some(value) = value else {
            return Some(self.default);
        };
        let value = value.as_f64()?;
        (value.fract() == 0.0 && (f64::from(self.min)..=f64::from(self.max)).contains(&value))
            .then_some(value as u32)
    }
}

fn rpc_error(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

fn http_error(status: StatusCode, message: &str) -> Response {
    (status, Json(rpc_error(Value::Null, -32000, message))).into_response()
}

fn bad_request(code: i32, message: &str) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(rpc_error(Value::Null, code, message)),
    )
        .into_response()
}

fn with_header(mut response: Response, name: header::HeaderName, value: &'static str) -> Response {
    response
        .headers_mut()
        .insert(name, header::HeaderValue::from_static(value));
    response
}

fn unauthorized() -> Response {
    with_header(
        http_error(StatusCode::UNAUTHORIZED, "A valid PAT is required"),
        header::WWW_AUTHENTICATE,
        "Bearer",
    )
}

fn internal_error() -> Response {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(rpc_error(Value::Null, -32603, "Internal server error")),
    )
        .into_response()
}
