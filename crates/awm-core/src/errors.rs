//! Domain errors (`packages/server/src/errors.ts`) and their HTTP / MCP mapping
//! (`http/errors.ts`, `mcp/tools.ts` `toFailure`). Messages are the agent-visible texts of the Node server.

use awm_shared::errors::{Issue, mcp_invalid_input_text, validation_body};
use awm_shared::issues::ValidationError;
use serde_json::{Value, json};
use std::fmt;

/// Hint of the NotFound error for a task in the trash (CONTRACT "Soft delete").
pub const DELETED_TASK_HINT: &str = "deleted; restore_task to undo";
/// Hint of the NotFound error for a subtask in the trash.
pub const DELETED_SUBTASK_HINT: &str = "deleted; restore_task with subtaskId to undo";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AwmError {
    /// `Task not found: <id>` or `Task not found: <id> (hint)`; 404.
    NotFound(String),
    /// Input that passed schema validation but breaks a domain rule; 400.
    InvalidInput(String),
    /// Input that failed a `validate_*` of `awm-shared`: zod's issue list; 400. REST answers it like a body that failed
    /// validation (`details`), MCP as `Invalid input:\n<prettifyError>`.
    Validation(Vec<Issue>),
    /// The caller may not do this; 403.
    Forbidden(String),
    Conflict(String),
    /// Too soon; 429 with `Retry-After` (seconds, >= 1).
    RateLimited {
        message: String,
        retry_after_sec: u64,
    },
    /// An external service failed (502) or is disabled / not configured (503).
    Upstream {
        message: String,
        status: u16,
    },
    /// A bug or a database failure; 500 with the generic text `Internal server error` (the detail is for the log).
    Internal(String),
}

impl AwmError {
    pub fn not_found(entity: &str, id: &str, hint: Option<&str>) -> Self {
        Self::NotFound(match hint {
            Some(h) => format!("{entity} not found: {id} ({h})"),
            None => format!("{entity} not found: {id}"),
        })
    }

    /// 502 upstream error.
    pub fn upstream(message: impl Into<String>) -> Self {
        Self::Upstream {
            message: message.into(),
            status: 502,
        }
    }

    /// 503: the integration is disabled or not configured.
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::Upstream {
            message: message.into(),
            status: 503,
        }
    }

    pub fn status(&self) -> u16 {
        match self {
            Self::NotFound(_) => 404,
            Self::InvalidInput(_) | Self::Validation(_) => 400,
            Self::Forbidden(_) => 403,
            Self::Conflict(_) => 409,
            Self::RateLimited { .. } => 429,
            Self::Upstream { status, .. } => *status,
            Self::Internal(_) => 500,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::NotFound(m) | Self::InvalidInput(m) | Self::Forbidden(m) | Self::Conflict(m) => m,
            Self::RateLimited { message, .. } | Self::Upstream { message, .. } => message,
            Self::Validation(issues) => issues
                .first()
                .map_or("Validation failed", |i| i.message.as_str()),
            Self::Internal(_) => "Internal server error",
        }
    }

    /// REST body `{ "error": message }`.
    pub fn body(&self) -> Value {
        if let Self::Validation(issues) = self {
            return validation_body(issues);
        }
        json!({ "error": self.message() })
    }

    /// MCP tool result. `None` for `RateLimited`: the Node tools rethrow it (a JSON-RPC error), they never answer it as an
    /// `isError` result.
    pub fn mcp_failure(&self) -> Option<Value> {
        match self {
            Self::RateLimited { .. } => None,
            Self::Validation(issues) => Some(mcp_fail(&mcp_invalid_input_text(issues))),
            _ => Some(mcp_fail(self.message())),
        }
    }
}

/// `{ isError: true, content: [{ type: "text", text }] }`.
pub fn mcp_fail(message: &str) -> Value {
    json!({ "isError": true, "content": [{ "type": "text", "text": message }] })
}

impl fmt::Display for AwmError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for AwmError {}

impl From<ValidationError> for AwmError {
    fn from(e: ValidationError) -> Self {
        Self::Validation(e.issues)
    }
}

/// A database failure inside a service: `mutate` and the repositories return `sqlx::Error`.
impl From<awm_db::sqlx::Error> for AwmError {
    fn from(e: awm_db::sqlx::Error) -> Self {
        Self::Internal(e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn not_found_message_and_status() {
        let e = AwmError::not_found("Task", "abc", None);
        assert_eq!((e.status(), e.message()), (404, "Task not found: abc"));
        let e = AwmError::not_found("Task", "abc", Some(DELETED_TASK_HINT));
        assert_eq!(
            e.message(),
            "Task not found: abc (deleted; restore_task to undo)"
        );
    }

    #[test]
    fn statuses() {
        assert_eq!(AwmError::InvalidInput("x".into()).status(), 400);
        assert_eq!(AwmError::Forbidden("x".into()).status(), 403);
        assert_eq!(AwmError::Conflict("x".into()).status(), 409);
        assert_eq!(AwmError::upstream("x").status(), 502);
        assert_eq!(AwmError::unavailable("x").status(), 503);
        let r = AwmError::RateLimited {
            message: "slow".into(),
            retry_after_sec: 3,
        };
        assert_eq!(r.status(), 429);
    }

    #[test]
    fn mcp_mapping() {
        let v = AwmError::Conflict("taken".into()).mcp_failure().unwrap();
        assert_eq!(
            v,
            json!({"isError": true, "content": [{"type": "text", "text": "taken"}]})
        );
        assert!(
            AwmError::RateLimited {
                message: "x".into(),
                retry_after_sec: 1
            }
            .mcp_failure()
            .is_none()
        );
        assert_eq!(
            AwmError::Conflict("taken".into()).body(),
            json!({"error": "taken"})
        );
    }
}
