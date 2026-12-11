//! `/mcp`: the MCP endpoint (any method; see `crate::mcp`).

use crate::AppState;
use axum::Router;
use axum::routing::any;
use std::sync::Arc;

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/mcp", any(crate::mcp::endpoint))
}
