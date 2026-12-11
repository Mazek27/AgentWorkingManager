//! REST routes of `path_reservations`: a route ticket fills this file only (docs/plans/rust-http-routes.md).

use crate::AppState;
use axum::Router;
use std::sync::Arc;

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
}
