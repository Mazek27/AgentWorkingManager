//! REST routes of `config` (`http/routes/config.ts`, CONTRACT "Server config"): the board's runtime settings in the
//! service-catalogue shape.

use crate::AppState;
use crate::errors::ApiError;
use crate::validate::parse_body;
use awm_core::services::server_settings::ServerSettingsService;
use awm_shared::model_d::{ServerSettingsPatch, validate_server_settings_patch};
use axum::extract::{Request, State};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{Value, json};
use std::sync::Arc;

async fn view(app: &AppState) -> Result<Json<Value>, ApiError> {
    let v = app.services.get::<ServerSettingsService>().get().await?;
    Ok(Json(json!({
        "service": "awm",
        "fields": [
            {
                "key": "staleAfterMin",
                "label": "Agent stale after (minutes)",
                "type": "number",
                "value": v.stale_after_min,
                "min": 0,
                "max": 10_080,
                "description": "An agent silent for longer is stale and its tasks become claimable; 0 disables.",
                "restartRequired": false,
            },
            {
                "key": "archiveAfterDays",
                "label": "Auto-archive done tasks after (days)",
                "type": "number",
                "value": v.archive_after_days,
                "min": 0,
                "max": 3650,
                "description": "Done tasks untouched for this long are archived hourly; 0 disables.",
                "restartRequired": false,
            },
        ],
    })))
}

async fn get_config(State(app): State<Arc<AppState>>) -> Result<Json<Value>, ApiError> {
    view(&app).await
}

async fn patch_config(
    State(app): State<Arc<AppState>>,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    let patch: ServerSettingsPatch = parse_body(req, validate_server_settings_patch).await?;
    app.services
        .get::<ServerSettingsService>()
        .update(patch)
        .await?;
    view(&app).await
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/config", get(get_config).patch(patch_config))
}
