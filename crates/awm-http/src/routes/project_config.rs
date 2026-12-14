//! The project-scoped configuration routes of `http/routes/projects.ts`: list / create of templates, milestones,
//! sprints, schedules, custom fields, labels, app types, saved views and webhooks, plus milestones/page, flaky-tests
//! and mentionables. The per-item routes (`/api/<group>/{id}`) live in the group files.

use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::routes::projects::{no_check, query};
use crate::validate::parse_body;
use awm_core::services::app_types::AppTypesService;
use awm_core::services::checks::ChecksService;
use awm_core::services::comments::CommentsService;
use awm_core::services::fields::FieldsService;
use awm_core::services::labels::LabelsService;
use awm_core::services::milestones::MilestonesService;
use awm_core::services::schedules::SchedulesService;
use awm_core::services::sprints::SprintsService;
use awm_core::services::templates::TemplatesService;
use awm_core::services::views::ViewsService;
use awm_core::services::webhooks::WebhooksService;
use awm_shared::helpers::cron::{cron_problem, is_valid_time_zone};
use awm_shared::model_a::*;
use awm_shared::model_b::*;
use awm_shared::model_c::*;
use awm_shared::model_d::*;
use axum::extract::{Path, RawQuery, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch};
use axum::{Json, Router};
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::Arc;

type App = State<Arc<AppState>>;

/// The refinements of zod `CronExpression` / `TimeZoneName` beyond their length (`cronProblem`, `isValidTimeZone`).
pub(crate) fn check_cron_tz(cron: Option<&str>, tz: Option<&str>) -> awm_shared::issues::Check {
    if let Some(p) = cron.and_then(|c| cron_problem(c.trim())) {
        return Err(awm_shared::issues::ValidationError::custom(p).at("cron"));
    }
    if tz.is_some_and(|z| !is_valid_time_zone(z.trim())) {
        return Err(awm_shared::issues::ValidationError::custom(
            "Unknown time zone (use an IANA name such as UTC or Europe/Warsaw)",
        )
        .at("timezone"));
    }
    Ok(())
}

/// Node writes a milestone's `appTypeId` as `null` when unset; the shared type leaves it out (MCP results).
pub(crate) fn milestone_json<T: Serialize>(v: &T) -> Value {
    let mut out = serde_json::to_value(v).unwrap_or(Value::Null);
    if let Some(o) = out.as_object_mut() {
        o.entry("appTypeId").or_insert(Value::Null);
    }
    out
}

/// Node writes a template's `appType` as `null` when unset.
pub(crate) fn template_json<T: Serialize>(v: &T) -> Value {
    let mut out = serde_json::to_value(v).unwrap_or(Value::Null);
    if let Some(o) = out.as_object_mut() {
        o.entry("appType").or_insert(Value::Null);
    }
    out
}

fn plain_json<T: Serialize>(v: &T) -> Value {
    serde_json::to_value(v).unwrap_or(Value::Null)
}

/// `GET /api/projects/{id}/<group>` (list by project) and `POST` (create, 201) for one service; `$map` writes an item.
macro_rules! list_create {
    ($list:ident, $create:ident, $svc:ty, $input:ty, $check:expr) => {
        list_create!($list, $create, $svc, $input, $check, plain_json);
    };
    ($list:ident, $create:ident, $svc:ty, $input:ty, $check:expr, $map:expr) => {
        async fn $list(State(app): App, Path(id): Path<String>) -> Result<Response, ApiError> {
            let rows = app.services.get::<$svc>().list(&id).await?;
            Ok(Json(rows.iter().map($map).collect::<Vec<Value>>()).into_response())
        }

        async fn $create(
            State(app): App,
            ActingAgent(actor): ActingAgent,
            Path(id): Path<String>,
            req: Request,
        ) -> Result<Response, ApiError> {
            let input: $input = parse_body(req, $check).await?;
            let out = app
                .services
                .get::<$svc>()
                .create(&id, input, &actor)
                .await?;
            Ok((StatusCode::CREATED, Json($map(&out))).into_response())
        }
    };
}

list_create!(
    templates,
    create_template,
    TemplatesService,
    CreateTemplateInput,
    validate_create_template_input,
    template_json
);
list_create!(
    milestones,
    create_milestone,
    MilestonesService,
    CreateMilestoneInput,
    validate_create_milestone_input,
    milestone_json
);
list_create!(
    sprints,
    create_sprint,
    SprintsService,
    CreateSprintInput,
    validate_create_sprint_input
);
list_create!(
    schedules,
    create_schedule,
    SchedulesService,
    CreateScheduleInput,
    |v: &CreateScheduleInput| {
        validate_create_schedule_input(v)?;
        check_cron_tz(Some(&v.cron), v.timezone.as_deref())
    }
);
list_create!(
    labels,
    create_label,
    LabelsService,
    CreateLabelInput,
    validate_create_label_input
);
list_create!(
    app_types,
    create_app_type,
    AppTypesService,
    CreateAppTypeInput,
    validate_create_app_type_input
);
list_create!(
    views,
    create_view,
    ViewsService,
    CreateViewInput,
    validate_create_view_input
);

async fn webhooks(State(app): App, Path(id): Path<String>) -> Result<Response, ApiError> {
    Ok(Json(app.services.get::<WebhooksService>().list(&id).await?).into_response())
}

/// zod trims the name and dedupes the lists before checking the limits.
async fn create_webhook(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    let mut input: CreateWebhookInput = parse_body(req, no_check).await?;
    normalize_create_webhook(&mut input);
    validate_create_webhook(&input).map_err(crate::routes::projects::bad)?;
    let out = app
        .services
        .get::<WebhooksService>()
        .create(&id, input, &actor)
        .await?;
    Ok((StatusCode::CREATED, Json(out)).into_response())
}

/// `GET /api/projects/{id}/fields?includeArchived=`: definitions in position order.
async fn fields(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Response, ApiError> {
    let q: ListFieldsQuery = query(q.as_deref(), &[], &["includeArchived"], no_check)?;
    let out = app
        .services
        .get::<FieldsService>()
        .list(&id, q.include_archived == Some(true))
        .await?;
    Ok(Json(out).into_response())
}

async fn create_field(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    let input: CreateFieldInput = parse_body(req, validate_create_field_input).await?;
    let out = app
        .services
        .get::<FieldsService>()
        .create(&id, input, &actor)
        .await?;
    Ok((StatusCode::CREATED, Json(out)).into_response())
}

/// `GET /api/projects/{id}/milestones/page` (MilestonesPage, CONTRACT "Pagination").
async fn milestones_page(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<Value>, ApiError> {
    let q: MilestonesPageQuery = query(
        q.as_deref(),
        &["limit", "offset"],
        &[],
        validate_milestones_page_query,
    )?;
    let page = app
        .services
        .get::<MilestonesService>()
        .page(&id, &q, None)
        .await?;
    let items: Vec<Value> = page.items.iter().map(milestone_json).collect();
    Ok(Json(json!({ "items": items, "total": page.total })))
}

/// `GET /api/projects/{id}/flaky-tests?limit=` (1..200, default 50), most retried first.
async fn flaky_tests(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Response, ApiError> {
    let q: ListFlakyTestsQuery = query(
        q.as_deref(),
        &["limit"],
        &[],
        validate_list_flaky_tests_query,
    )?;
    let out = app
        .services
        .get::<ChecksService>()
        .list_flaky(&id, q.limit)
        .await?;
    Ok(Json(out).into_response())
}

/// `GET /api/projects/{id}/mentionables`: who can be @mentioned (CONTRACT "Comments").
async fn mentionables(State(app): App, Path(id): Path<String>) -> Result<Response, ApiError> {
    Ok(Json(
        app.services
            .get::<CommentsService>()
            .mentionables(&id)
            .await?,
    )
    .into_response())
}

async fn update_view(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path((id, view_id)): Path<(String, String)>,
    req: Request,
) -> Result<Response, ApiError> {
    let input: UpdateViewInput = parse_body(req, validate_update_view_input).await?;
    let out = app
        .services
        .get::<ViewsService>()
        .update(&id, &view_id, input, &actor)
        .await?;
    Ok(Json(out).into_response())
}

async fn delete_view(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path((id, view_id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    app.services
        .get::<ViewsService>()
        .delete(&id, &view_id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/api/projects/{id}/templates",
            get(templates).post(create_template),
        )
        .route(
            "/api/projects/{id}/milestones",
            get(milestones).post(create_milestone),
        )
        .route("/api/projects/{id}/milestones/page", get(milestones_page))
        .route(
            "/api/projects/{id}/sprints",
            get(sprints).post(create_sprint),
        )
        .route(
            "/api/projects/{id}/schedules",
            get(schedules).post(create_schedule),
        )
        .route("/api/projects/{id}/fields", get(fields).post(create_field))
        .route("/api/projects/{id}/labels", get(labels).post(create_label))
        .route(
            "/api/projects/{id}/app-types",
            get(app_types).post(create_app_type),
        )
        .route("/api/projects/{id}/flaky-tests", get(flaky_tests))
        .route("/api/projects/{id}/mentionables", get(mentionables))
        .route("/api/projects/{id}/views", get(views).post(create_view))
        .route(
            "/api/projects/{id}/views/{view_id}",
            patch(update_view).delete(delete_view),
        )
        .route(
            "/api/projects/{id}/webhooks",
            get(webhooks).post(create_webhook),
        )
}
