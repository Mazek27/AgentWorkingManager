//! Validation errors in the shape the Node API answers today.
//! REST: `400 {"error":"Validation failed","details":[<zod issue>...]}` (`packages/server/src/http/errors.ts`);
//! MCP: `isError` text `Invalid input:\n<prettifyError>`; WS: `{type:"error",code:"invalid_message",message:<prettifyError>}`;
//! CLI: `z.prettifyError` lines. `prettify_error` is a port of zod 4.6.7 `z.prettifyError` / `toDotPath`.
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

/// One path segment of an issue: an object key or an array index.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum PathSeg {
    Index(u64),
    Key(String),
}

impl From<&str> for PathSeg {
    fn from(s: &str) -> Self {
        PathSeg::Key(s.to_string())
    }
}

impl From<u64> for PathSeg {
    fn from(i: u64) -> Self {
        PathSeg::Index(i)
    }
}

/// A zod issue as serialised in `details`: `code`, `path`, `message` plus code specific extras
/// (`origin`, `minimum`, `expected`, ...), which are kept verbatim in `extra`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Issue {
    pub code: String,
    pub path: Vec<PathSeg>,
    pub message: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Issue {
    /// A `custom` issue, like the one the server raises for malformed JSON.
    pub fn custom(path: Vec<PathSeg>, message: impl Into<String>) -> Self {
        Issue {
            code: "custom".into(),
            path,
            message: message.into(),
            extra: Map::new(),
        }
    }
}

/// Exactly the JSON the server sends for malformed JSON bodies (`validate.ts`).
pub fn invalid_json_issue() -> Issue {
    Issue::custom(vec![], "Request body must be valid JSON")
}

/// zod `toDotPath`: `a.b[0]`, keys with non-word characters become `["x y"]`.
pub fn to_dot_path(path: &[PathSeg]) -> String {
    let mut out = String::new();
    for seg in path {
        match seg {
            PathSeg::Index(i) => out.push_str(&format!("[{i}]")),
            PathSeg::Key(k)
                if k.chars()
                    .any(|c| !(c.is_ascii_alphanumeric() || c == '_' || c == '$')) =>
            {
                out.push_str(&format!("[{}]", Value::String(k.clone())));
            }
            PathSeg::Key(k) => {
                if !out.is_empty() {
                    out.push('.');
                }
                out.push_str(k);
            }
        }
    }
    out
}

/// zod `prettifyError`: issues stably sorted by path length, `✖ message` and `  → at path`.
pub fn prettify_error(issues: &[Issue]) -> String {
    let mut sorted: Vec<&Issue> = issues.iter().collect();
    sorted.sort_by_key(|i| i.path.len());
    let mut lines = Vec::new();
    for i in sorted {
        lines.push(format!("✖ {}", i.message));
        if !i.path.is_empty() {
            lines.push(format!("  → at {}", to_dot_path(&i.path)));
        }
    }
    lines.join("\n")
}

/// REST body of a failed validation (status 400).
pub fn validation_body(issues: &[Issue]) -> Value {
    json!({ "error": "Validation failed", "details": issues })
}

/// MCP `isError` text of a failed tool input (`mcp/tools.ts`).
pub fn mcp_invalid_input_text(issues: &[Issue]) -> String {
    format!("Invalid input:\n{}", prettify_error(issues))
}

/// Message of an MCP SDK input validation error (`getParseErrorMessage` of `@modelcontextprotocol/sdk`): one line per
/// issue, `<message> at <path>` (`a.b[0]`), the bare message for an issue at the root.
pub fn mcp_arguments_message(issues: &[Issue]) -> String {
    issues
        .iter()
        .map(|i| {
            if i.path.is_empty() {
                return i.message.clone();
            }
            let mut p = String::new();
            for (n, seg) in i.path.iter().enumerate() {
                match seg {
                    PathSeg::Index(x) if n > 0 => p.push_str(&format!("[{x}]")),
                    PathSeg::Index(x) => p.push_str(&x.to_string()),
                    PathSeg::Key(k) if n > 0 => p.push_str(&format!(".{k}")),
                    PathSeg::Key(k) => p.push_str(k),
                }
            }
            format!("{} at {p}", i.message)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// WebSocket `error` frame of an unparseable client message (`http/ws.ts`).
pub fn ws_invalid_message(issues: &[Issue]) -> Value {
    json!({ "type": "error", "code": "invalid_message", "message": prettify_error(issues) })
}

/// Domain errors and the REST status + body the Node `createOnError` maps them to.
#[derive(Debug, Clone, PartialEq)]
pub enum ApiError {
    Validation(Vec<Issue>),
    UnsupportedMediaType,
    InvalidInput(String),
    Forbidden(String),
    NotFound(String),
    Conflict(String),
    Upstream { status: u16, message: String },
    RateLimited { retry_after_sec: u64 },
}

impl ApiError {
    pub fn status(&self) -> u16 {
        match self {
            ApiError::Validation(_) | ApiError::InvalidInput(_) => 400,
            ApiError::UnsupportedMediaType => 415,
            ApiError::Forbidden(_) => 403,
            ApiError::NotFound(_) => 404,
            ApiError::Conflict(_) => 409,
            ApiError::Upstream { status, .. } => *status,
            ApiError::RateLimited { .. } => 429,
        }
    }

    pub fn body(&self) -> Value {
        match self {
            ApiError::Validation(issues) => validation_body(issues),
            ApiError::UnsupportedMediaType => json!({ "error": "Expected application/json" }),
            ApiError::InvalidInput(m)
            | ApiError::Forbidden(m)
            | ApiError::NotFound(m)
            | ApiError::Conflict(m) => json!({ "error": m }),
            ApiError::Upstream { message, .. } => json!({ "error": message }),
            ApiError::RateLimited { .. } => json!({ "error": "Too many requests" }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn issue(path: Vec<PathSeg>, message: &str) -> Issue {
        Issue::custom(path, message)
    }

    #[test]
    fn dot_path_matches_zod() {
        let p = vec![
            PathSeg::from("items"),
            PathSeg::from(2),
            PathSeg::from("name"),
        ];
        assert_eq!(to_dot_path(&p), "items[2].name");
        let p = vec![PathSeg::from("a b"), PathSeg::from("c")];
        assert_eq!(to_dot_path(&p), "[\"a b\"].c");
        assert_eq!(to_dot_path(&[PathSeg::from("$x_1")]), "$x_1");
        assert_eq!(
            to_dot_path(&[PathSeg::from(0), PathSeg::from("k")]),
            "[0].k"
        );
    }

    #[test]
    fn prettify_sorts_by_path_length_stably() {
        let issues = vec![
            issue(vec![PathSeg::from("a"), PathSeg::from("b")], "deep"),
            issue(vec![], "root"),
            issue(vec![PathSeg::from("z")], "one"),
            issue(vec![PathSeg::from("y")], "one too"),
        ];
        assert_eq!(
            prettify_error(&issues),
            "✖ root\n✖ one\n  → at z\n✖ one too\n  → at y\n✖ deep\n  → at a.b"
        );
    }

    #[test]
    fn issue_json_keeps_zod_extras() {
        let raw = json!({"origin":"string","code":"too_small","minimum":1,"inclusive":true,
            "path":["name"],"message":"Too small: expected string to have >=1 characters"});
        let i: Issue = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(i.code, "too_small");
        assert_eq!(i.extra["minimum"], 1);
        assert_eq!(serde_json::to_value(&i).unwrap(), raw);
    }

    #[test]
    fn prettify_matches_real_zod_output() {
        // issues and text captured from zod 4.6.7 (`z.prettifyError`)
        let issues: Vec<Issue> = serde_json::from_str(r#"[{"origin":"string","code":"too_small","minimum":1,"inclusive":true,"path":["a","b c"],"message":"Too small: expected string to have >=1 characters"},{"expected":"number","code":"invalid_type","path":["items",0,"n"],"message":"Invalid input: expected number, received string"}]"#).unwrap();
        assert_eq!(
            prettify_error(&issues),
            "✖ Too small: expected string to have >=1 characters\n  → at a[\"b c\"]\n✖ Invalid input: expected number, received string\n  → at items[0].n"
        );
    }

    #[test]
    fn bodies_and_statuses() {
        let e = ApiError::Validation(vec![invalid_json_issue()]);
        assert_eq!(e.status(), 400);
        assert_eq!(
            e.body(),
            json!({"error":"Validation failed","details":[{"code":"custom","path":[],"message":"Request body must be valid JSON"}]})
        );
        assert_eq!(ApiError::UnsupportedMediaType.status(), 415);
        assert_eq!(ApiError::Conflict("x".into()).body(), json!({"error":"x"}));
        assert_eq!(ApiError::RateLimited { retry_after_sec: 3 }.status(), 429);
        assert_eq!(
            mcp_invalid_input_text(&[issue(
                vec![PathSeg::from("note")],
                "Invalid input: expected string, received undefined"
            )]),
            "Invalid input:\n✖ Invalid input: expected string, received undefined\n  → at note"
        );
        assert_eq!(
            ws_invalid_message(&[issue(vec![], "bad")])["code"],
            "invalid_message"
        );
    }
}
