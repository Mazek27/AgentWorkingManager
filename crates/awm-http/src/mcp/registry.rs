//! The tool table: every tool of the Node `tools/list` (fixture `contract/mcp-tools.json`) plus the Rust handler a tool
//! group registered for it. A tool without a handler is listed (so `tools/list` is complete) and answers an `isError`
//! "not ported yet" result until its ticket lands.
//!
//! A handler is `async fn(ToolCtx, Args) -> ToolResult` wrapped with [`tool`]; see `docs/plans/rust-mcp-tools.md`.

use super::tools;
use awm_core::errors::AwmError;
use awm_core::services::Services;
use rmcp::model::{CallToolResult, JsonObject, Tool};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, OnceLock};
use tokio_util::sync::CancellationToken;

pub type BoxFuture<T> = std::pin::Pin<Box<dyn Future<Output = T> + Send>>;

/// The arguments of a call after the wrapper normalised, validated and de-aliased them (`agentId` is the plain id).
pub type Args = Map<String, Value>;

/// What a handler needs besides its arguments.
#[derive(Clone)]
pub struct ToolCtx {
    pub services: Arc<Services>,
    /// The tool's name.
    pub tool: String,
    /// The acting agent (`agentId` argument, credential stripped, verified by the wrapper); `None` without one.
    pub agent_id: Option<String>,
    /// Cancelled when the client goes away or the server shuts down: long polls (`wait_for_answer`) stop on it.
    pub cancel: CancellationToken,
}

/// Why a tool failed. The wrapper turns it into the `isError` result Node's `toFailure` gives (`RateLimited` is the one
/// error Node rethrows as a JSON-RPC error).
#[derive(Debug)]
pub enum ToolError {
    /// A domain error: `isError` with the error's message.
    Domain(AwmError),
    /// The arguments are wrong in a way the schema check did not catch (serde): `isError`
    /// `MCP error -32602: Input validation error: Invalid arguments for tool <name>: <message>`.
    Invalid(String),
    /// An `isError` result the handler built itself (e.g. `claim_task` on a held task also carries `nextReady`).
    Result(Box<CallToolResult>),
}

impl From<AwmError> for ToolError {
    fn from(e: AwmError) -> Self {
        Self::Domain(e)
    }
}

/// A failed `validate_*` is the SDK's input validation error: `<message> at <path>` per issue.
impl From<awm_shared::issues::ValidationError> for ToolError {
    fn from(e: awm_shared::issues::ValidationError) -> Self {
        Self::Invalid(awm_shared::errors::mcp_arguments_message(&e.issues))
    }
}

/// The success value is the tool's JSON object: it becomes `structuredContent` and its JSON text as `content[0]`.
pub type ToolResult = Result<Value, ToolError>;
pub type ToolFn = Arc<dyn Fn(ToolCtx, Args) -> BoxFuture<ToolResult> + Send + Sync>;

/// Wraps an `async fn(ToolCtx, Args) -> ToolResult` as a [`ToolFn`].
pub fn tool<F, Fut>(f: F) -> ToolFn
where
    F: Fn(ToolCtx, Args) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = ToolResult> + Send + 'static,
{
    Arc::new(move |c, a| Box::pin(f(c, a)))
}

/// The arguments as the tool's serde input struct: a failure is [`ToolError::Invalid`].
pub fn input<T: DeserializeOwned>(args: &Args) -> Result<T, ToolError> {
    serde_json::from_value(Value::Object(args.clone()))
        .map_err(|e| ToolError::Invalid(e.to_string()))
}

/// One tool: its `tools/list` entry, its handler, and what the wrapper derives from the schema.
pub struct ToolSpec {
    pub tool: Tool,
    pub handler: Option<ToolFn>,
    /// `projectId` is optional in the schema and defaults to the project of `agentId` (its description says so).
    pub defaults_project: bool,
    /// The tool has input properties: the wrapper runs the project guards on them (Node: `config.inputSchema`).
    pub has_input: bool,
}

pub struct Registry {
    /// In `tools/list` order.
    pub order: Vec<Arc<ToolSpec>>,
    by_name: HashMap<String, Arc<ToolSpec>>,
}

impl Registry {
    pub fn get(&self, name: &str) -> Option<&Arc<ToolSpec>> {
        self.by_name.get(name)
    }

    pub fn tools(&self) -> Vec<Tool> {
        self.order.iter().map(|s| s.tool.clone()).collect()
    }
}

/// The `tools/list` result (`contract/mcp-tools.json`, first exported from the Node server; edited by hand now).
const FIXTURE: &str = include_str!("../../contract/mcp-tools.json");
const PROJECT_DEFAULT_TEXT: &str = "Default: the project of agentId.";

/// The process-wide table (handlers are stateless: the services come with each call).
pub fn registry() -> &'static Registry {
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    REGISTRY.get_or_init(|| build(tools::all()))
}

pub fn build(handlers: Vec<(&'static str, ToolFn)>) -> Registry {
    let mut handlers: HashMap<&str, ToolFn> = handlers.into_iter().collect();
    let entries: Vec<Value> =
        serde_json::from_str(FIXTURE).expect("mcp-tools.json is a JSON array");
    let mut order = Vec::with_capacity(entries.len());
    let mut by_name = HashMap::new();
    for entry in entries {
        let tool: Tool = serde_json::from_value(entry).expect("mcp-tools.json entry is a tool");
        let props = tool
            .input_schema
            .get("properties")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let spec = Arc::new(ToolSpec {
            handler: handlers.remove(tool.name.as_ref()),
            defaults_project: props
                .get("projectId")
                .and_then(|p| p.get("description"))
                .and_then(Value::as_str)
                == Some(PROJECT_DEFAULT_TEXT),
            has_input: !props.is_empty(),
            tool,
        });
        by_name.insert(spec.tool.name.to_string(), spec.clone());
        order.push(spec);
    }
    assert!(
        handlers.is_empty(),
        "handlers registered for tools that are not in mcp-tools.json: {:?}",
        handlers.keys().collect::<Vec<_>>()
    );
    Registry { order, by_name }
}

/// The input schema of a tool (JSON Schema object).
pub fn schema_of(spec: &ToolSpec) -> &JsonObject {
    &spec.tool.input_schema
}
