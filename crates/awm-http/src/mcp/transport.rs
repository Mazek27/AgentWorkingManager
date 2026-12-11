//! The transport-level answers of the Node MCP SDK that rmcp words differently (`mcp-protocol.parity.ts`, "transport"):
//! a request is checked here before rmcp sees it (Accept / Content-Type / body / JSON-RPC shape, then the `params` of
//! `tools/call` and `resources/read` the way the SDK's zod schemas report them), and the one answer rmcp words
//! differently after the fact (`Method not found`) is rewritten. Anything past these checks is rmcp's behaviour.

use axum::body::{Body, to_bytes};
use axum::extract::Request;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::Response;
use serde_json::{Value, json};

/// Largest request body read here (rmcp's own default; the body-limit layer of `lib.rs` is stricter or equal).
const MAX_BODY: usize = 4 * 1024 * 1024;

/// A JSON-RPC error answer: `{jsonrpc, error: {code, message}, id}`.
pub fn rpc_error(status: StatusCode, code: i64, message: &str, id: Value) -> Response {
    let body = json!({"jsonrpc": "2.0", "error": {"code": code, "message": message}, "id": id});
    let mut res = Response::new(Body::from(body.to_string()));
    *res.status_mut() = status;
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    res
}

fn header_text(req: &Request, name: header::HeaderName) -> Option<String> {
    req.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
}

/// The zod `invalid_type` issue list the SDK throws (as `JSON.stringify(issues, null, 2)`) for a bad `params.<field>`.
fn invalid_type(field: &str, expected: &str, received: &str) -> String {
    let issues = json!([{
        "expected": expected,
        "code": "invalid_type",
        "path": ["params", field],
        "message": format!("Invalid input: expected {expected}, received {received}"),
    }]);
    serde_json::to_string_pretty(&issues).unwrap_or_default()
}

fn received(v: Option<&Value>) -> &'static str {
    match v {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

/// A JSON-RPC message: `jsonrpc: "2.0"` and a request / notification (`method`), or a response (`id` + `result` | `error`).
fn is_jsonrpc_message(v: &Value) -> bool {
    let Some(o) = v.as_object() else { return false };
    o.get("jsonrpc") == Some(&json!("2.0"))
        && (o.get("method").is_some_and(Value::is_string)
            || (o.contains_key("id") && (o.contains_key("result") || o.contains_key("error"))))
}

/// The params the SDK's request schemas reject before any handler runs: answered as an internal error with the zod issue
/// list as message (`-32603`).
fn bad_params(msg: &Value) -> Option<String> {
    let method = msg.get("method")?.as_str()?;
    let params = msg.get("params");
    let field = |name: &str| params.and_then(|p| p.get(name));
    match method {
        "tools/call" => {
            if !field("name").is_some_and(Value::is_string) {
                return Some(invalid_type("name", "string", received(field("name"))));
            }
            match field("arguments") {
                None | Some(Value::Object(_)) => None,
                other => Some(invalid_type("arguments", "record", received(other))),
            }
        }
        "resources/read" if !field("uri").is_some_and(Value::is_string) => {
            Some(invalid_type("uri", "string", received(field("uri"))))
        }
        _ => None,
    }
}

/// Checks a POST before rmcp: `Err` is the answer to send, `Ok` the request (body re-attached) for rmcp.
pub async fn check(req: Request) -> Result<Request, Response> {
    let null = Value::Null;
    let accept = header_text(&req, header::ACCEPT).unwrap_or_default();
    if !(accept.contains("application/json") && accept.contains("text/event-stream")) {
        return Err(rpc_error(
            StatusCode::NOT_ACCEPTABLE,
            -32000,
            "Not Acceptable: Client must accept both application/json and text/event-stream",
            null,
        ));
    }
    if !header_text(&req, header::CONTENT_TYPE).is_some_and(|c| c.contains("application/json")) {
        return Err(rpc_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            -32000,
            "Unsupported Media Type: Content-Type must be application/json",
            null,
        ));
    }
    let (parts, body) = req.into_parts();
    let Ok(bytes) = to_bytes(body, MAX_BODY).await else {
        return Err(rpc_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            -32000,
            "Payload too large",
            null,
        ));
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return Err(rpc_error(
            StatusCode::BAD_REQUEST,
            -32700,
            "Parse error: Invalid JSON",
            null,
        ));
    };
    let messages: Vec<&Value> = match &value {
        Value::Array(a) => a.iter().collect(),
        v => vec![v],
    };
    if !messages.iter().all(|m| is_jsonrpc_message(m)) {
        return Err(rpc_error(
            StatusCode::BAD_REQUEST,
            -32700,
            "Parse error: Invalid JSON-RPC message",
            null,
        ));
    }
    if let [msg] = messages.as_slice()
        && let Some(id) = msg.get("id").cloned()
        && let Some(issues) = bad_params(msg)
    {
        return Err(rpc_error(StatusCode::OK, -32603, &issues, id));
    }
    Ok(Request::from_parts(parts, Body::from(bytes)))
}

/// `Method not found` is the whole message in Node (rmcp puts the method name there).
pub async fn rewrite(res: Response) -> Response {
    let json = res
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|c| c.starts_with("application/json"));
    if !json {
        return res;
    }
    let (parts, body) = res.into_parts();
    let Ok(bytes) = to_bytes(body, MAX_BODY).await else {
        return Response::from_parts(parts, Body::empty());
    };
    let fixed = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|mut v| {
            let e = v.get_mut("error")?;
            (e.get("code")? == &json!(-32601)).then(|| e["message"] = json!("Method not found"))?;
            serde_json::to_vec(&v).ok()
        });
    let mut res = Response::from_parts(parts, Body::from(fixed.unwrap_or_else(|| bytes.to_vec())));
    res.headers_mut().remove(header::CONTENT_LENGTH);
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jsonrpc_shapes() {
        assert!(is_jsonrpc_message(
            &json!({"jsonrpc": "2.0", "id": 1, "method": "ping"})
        ));
        assert!(is_jsonrpc_message(
            &json!({"jsonrpc": "2.0", "method": "notifications/initialized"})
        ));
        assert!(is_jsonrpc_message(
            &json!({"jsonrpc": "2.0", "id": 1, "result": {}})
        ));
        assert!(!is_jsonrpc_message(&json!({"hello": 1})));
        assert!(!is_jsonrpc_message(
            &json!({"jsonrpc": "1.0", "id": 1, "method": "ping"})
        ));
    }

    #[test]
    fn bad_tools_call_params_are_reported_like_zod() {
        let msg = bad_params(&json!({"method": "tools/call", "params": {}})).unwrap();
        assert!(
            msg.contains("\"path\": [\n      \"params\",\n      \"name\"\n    ]"),
            "{msg}"
        );
        assert!(msg.contains("Invalid input: expected string, received undefined"));
        assert!(
            bad_params(
                &json!({"method": "tools/call", "params": {"name": "x", "arguments": "nope"}})
            )
            .unwrap()
            .contains("expected record, received string")
        );
        assert!(bad_params(&json!({"method": "tools/call", "params": {"name": "x"}})).is_none());
        assert!(
            bad_params(&json!({"method": "resources/read", "params": {"uri": 5}}))
                .unwrap()
                .contains("expected string, received number")
        );
    }
}
