//! REST routes of `tasks` (`http/routes/tasks.ts`): `/api/tasks/{id}` and everything below it (detail, writes, claim /
//! release, notes, links, relations, documents, comments, checks, gates, path reservations, watchers, handoff feedback).

use crate::AppState;
use crate::actor::{AGENT_HEADER, ActingAgent};
use crate::errors::ApiError;
use crate::original_time::original_timestamp;
use crate::validate::{parse_body, percent_decode};
use awm_core::services::checks::ChecksService;
use awm_core::services::comments::CommentsService;
use awm_core::services::criteria::CriteriaService;
use awm_core::services::documents::DocumentsService;
use awm_core::services::gates::GatesService;
use awm_core::services::handoff_feedback::HandoffFeedbackService;
use awm_core::services::model_warning::{unmodelled, with_model_warning};
use awm_core::services::note_entries::NoteEntriesService;
use awm_core::services::note_versions::NoteVersionsService;
use awm_core::services::path_reservations::PathReservationsService;
use awm_core::services::relations::RelationsService;
use awm_core::services::subtasks::{SubtaskOpts, SubtasksService};
use awm_core::services::tasks::{AddLinksOptions, CreateOpts, GetTaskOptions, TasksService};
use awm_core::services::watchers::WatchersService;
use awm_shared::check::parse_checked_query;
use awm_shared::helpers::notify::TaskWatchers;
use awm_shared::issues::Check;
use awm_shared::model_a::*;
use awm_shared::model_b::*;
use awm_shared::model_c::*;
use awm_shared::model_d::*;
use axum::extract::{Path, RawQuery, Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use schemars::JsonSchema;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::sync::Arc;

type App = State<Arc<AppState>>;

/// Validator for an input without constraints beyond its shape.
pub(crate) fn no_check<T>(_: &T) -> Check {
    Ok(())
}

fn bad(e: impl Into<awm_shared::issues::ValidationError>) -> ApiError {
    ApiError::Validation(e.into().issues)
}

/// `?a=1&b=2` as a `T` the way zod does it over `c.req.query()`: the first value of a key wins, an empty value is
/// absent, `ints` are coerced to numbers and `bools` through `z.stringbool()`.
///
/// shortcut: a failure is one `custom` issue with serde's message, not zod's issue list; the status matches Node.
pub(crate) fn query<T: DeserializeOwned + JsonSchema + 'static>(
    raw: Option<&str>,
    ints: &[&str],
    bools: &[&str],
    check: impl FnOnce(&T) -> Check,
) -> Result<T, ApiError> {
    let mut map = Map::new();
    for pair in raw.unwrap_or("").split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let (k, v) = (percent_decode(k, true), percent_decode(v, true));
        if v.trim().is_empty() || map.contains_key(&k) {
            continue;
        }
        let value = if ints.contains(&k.as_str()) {
            let t = v.trim();
            t.parse::<i64>().map(Value::from).unwrap_or_else(|_| {
                t.parse::<f64>()
                    .ok()
                    .and_then(serde_json::Number::from_f64)
                    .map_or_else(|| Value::String(v.clone()), Value::Number)
            })
        } else if bools.contains(&k.as_str()) {
            match v.trim().to_ascii_lowercase().as_str() {
                "true" | "1" | "yes" | "on" | "y" | "enabled" => Value::Bool(true),
                "false" | "0" | "no" | "off" | "n" | "disabled" => Value::Bool(false),
                _ => Value::String(v),
            }
        } else {
            Value::String(v)
        };
        map.insert(k, value);
    }
    parse_checked_query(Value::Object(map), check).map_err(|e| ApiError::Validation(e.issues))
}

/// A request that carries a content type has a body to parse (Node's optional bodies).
fn has_body(req: &Request) -> bool {
    req.headers().contains_key(header::CONTENT_TYPE)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Serializes `v` and adds `modelWarning` when `titles` is not empty (`{...detail, ...withModelWarning(titles)}`).
fn with_warning<T: Serialize>(v: &T, titles: &[String]) -> Value {
    let mut out = task_json(v);
    if let (Some(w), Some(obj)) = (with_model_warning(titles), out.as_object_mut()) {
        obj.insert("modelWarning".into(), Value::String(w));
    }
    out
}

/// Node writes `appType`, `appTypeId` and `budgetUsd` as `null` on a REST task; the shared types leave them out when
/// unset (MCP results omit them), so the REST layer adds them back.
/// shortcut: top-level task bodies only; move into awm-shared once the MCP layer strips them itself.
pub(crate) fn task_json<T: Serialize>(v: &T) -> Value {
    let mut out = serde_json::to_value(v).unwrap_or(Value::Null);
    if let Some(o) = out.as_object_mut() {
        for k in ["appType", "appTypeId", "budgetUsd"] {
            o.entry(k).or_insert(Value::Null);
        }
    }
    out
}

fn no_content() -> Response {
    StatusCode::NO_CONTENT.into_response()
}

/// The `:id` path param as a task id: a task key (`AWM-12`, any case) resolves to its id (CONTRACT "Task keys").
async fn task_id(app: &AppState, reference: &str) -> Result<String, ApiError> {
    Ok(app
        .services
        .get::<TasksService>()
        .resolve_ref(reference)
        .await?)
}

async fn create(
    State(app): App,
    ActingAgent(mut actor): ActingAgent,
    req: Request,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut input: CreateTaskInput = parse_body(req, validate_create_task_input).await?;
    actor.agent_request |= input.agent_id.is_some();
    // The body may not assign an agent (UI); only a verified x-awm-agent-id header does.
    input.agent_id = actor.agent_id.clone();
    {
        let mut conn = app
            .services
            .ctx()
            .db
            .pool()
            .acquire()
            .await
            .map_err(awm_core::errors::AwmError::from)?;
        app.services
            .get::<awm_core::services::access::AccessService>()
            .assert_project(&mut conn, &input.project_id, None)
            .await?;
    }
    let titles = unmodelled(input.task.subtasks.as_deref());
    let detail = app
        .services
        .get::<TasksService>()
        .create(input, &actor, CreateOpts::default())
        .await?;
    Ok((StatusCode::CREATED, Json(with_warning(&detail, &titles))))
}

/// `GET /api/tasks/{id}/worker-runs`: the task's worker runs (CONTRACT "Workers").
async fn worker_runs(State(app): App, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    let id = task_id(&app, &id).await?;
    let runs = app
        .services
        .get::<awm_core::services::workers::WorkersService>()
        .runs_of(&id)
        .await?;
    Ok(Json(serde_json::to_value(runs).unwrap_or_default()))
}

/// `GET /api/tasks/{id}/trace` (CONTRACT "Task trace"): read-only; 404 unknown or deleted task.
async fn trace(State(app): App, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    let id = task_id(&app, &id).await?;
    let t = app
        .services
        .get::<awm_core::services::trace::TraceService>()
        .get(&id, None)
        .await?;
    Ok(Json(serde_json::to_value(t).unwrap_or_default()))
}

/// A deleted task is a 404 unless `?includeDeleted=true`; `?activityLimit=0..50` caps `activity`.
async fn get_one(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<Value>, ApiError> {
    let q: GetTaskQuery = query(
        q.as_deref(),
        &["activityLimit"],
        &["includeDeleted"],
        validate_get_task_query,
    )?;
    let tasks = app.services.get::<TasksService>();
    let id = tasks.resolve_ref(&id).await?;
    let detail = tasks
        .must_get(
            &id,
            GetTaskOptions {
                include_deleted: q.include_deleted.unwrap_or(false),
                activity_limit: q.activity_limit,
            },
        )
        .await?;
    let warnings = if detail.task.deleted_at.is_some() {
        Vec::new()
    } else {
        tasks
            .overlap_warnings(&detail.task.id, &detail.task.project_id)
            .await?
    };
    Ok(Json(task_json(&TaskDetailWithWarnings {
        detail,
        warnings: (!warnings.is_empty()).then_some(warnings),
    })))
}

async fn activity(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<Vec<Activity>>, ApiError> {
    let q: TaskActivityQuery = query(
        q.as_deref(),
        &["limit"],
        &["includeDeleted"],
        validate_task_activity_query,
    )?;
    let id = task_id(&app, &id).await?;
    Ok(Json(
        app.services.get::<TasksService>().activity(&id, &q).await?,
    ))
}

async fn handoffs(State(app): App, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    let id = task_id(&app, &id).await?;
    let h = app
        .services
        .get::<TasksService>()
        .handoff_history(&id)
        .await?;
    Ok(Json(serde_json::to_value(h).unwrap_or(Value::Null)))
}

async fn update(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    let input: UpdateTaskInput = parse_body(req, validate_update_task_input).await?;
    let id = task_id(&app, &id).await?;
    Ok(Json(task_json(
        &app.services
            .get::<TasksService>()
            .update(&id, input, &actor)
            .await?,
    )))
}

/// Reorders (and with `status` re-statuses) the task; CONTRACT "Reordering".
async fn move_task(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    let input: MoveTaskInput = parse_body(req, validate_move_task_input).await?;
    let id = task_id(&app, &id).await?;
    Ok(Json(task_json(
        &app.services
            .get::<TasksService>()
            .move_task(&id, input, &actor)
            .await?,
    )))
}

fn no_agent() -> ApiError {
    ApiError::Domain(awm_core::errors::AwmError::InvalidInput(format!(
        "Claiming requires a registered agent: send {AGENT_HEADER}"
    )))
}

/// Claim over REST (CONTRACT "Claiming"): the agent is the `x-awm-agent-id` header and must be registered (400).
async fn claim(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let agent_id = actor.agent_id.ok_or_else(no_agent)?;
    let tasks = app.services.get::<TasksService>();
    let id = tasks.resolve_ref(&id).await?;
    let mut out = tasks.claim_with_warnings(&id, &agent_id).await?;
    // In a claim result `parked` is what the claim removed, not the detail's own list.
    out.task.parked = (!out.parked.is_empty()).then_some(out.parked);
    // After the claim committed: the WIP limit only warns, it never blocks.
    let wip_warning = tasks.wip_warning(&agent_id).await?;
    Ok(Json(task_json(&ClaimTaskResult {
        detail: out.task,
        wip_warning,
        warnings: (!out.warnings.is_empty()).then_some(out.warnings),
    })))
}

async fn release(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    let agent_id = actor.agent_id.ok_or_else(no_agent)?;
    // The body is optional (`{note?}`); without a content type it is `{}`.
    let input: ReleaseTaskBody = if has_body(&req) {
        parse_body(req, validate_release_task_body).await?
    } else {
        ReleaseTaskBody { note: None }
    };
    let tasks = app.services.get::<TasksService>();
    let id = tasks.resolve_ref(&id).await?;
    tasks.release(&id, &agent_id, input.note.as_deref()).await?;
    Ok(Json(task_json(
        &tasks.must_get(&id, GetTaskOptions::default()).await?,
    )))
}

async fn handoff_feedback_get(
    State(app): App,
    Path(id): Path<String>,
) -> Result<Json<Option<HandoffFeedback>>, ApiError> {
    let id = task_id(&app, &id).await?;
    Ok(Json(
        app.services
            .get::<HandoffFeedbackService>()
            .for_task(&id)
            .await?,
    ))
}

async fn handoff_feedback_set(
    State(app): App,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<HandoffFeedback>, ApiError> {
    let input: SetHandoffFeedbackInput =
        parse_body(req, validate_set_handoff_feedback_input).await?;
    let id = task_id(&app, &id).await?;
    Ok(Json(
        app.services
            .get::<HandoffFeedbackService>()
            .set(&id, input)
            .await?,
    ))
}

async fn handoff_feedback_clear(
    State(app): App,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let id = task_id(&app, &id).await?;
    app.services
        .get::<HandoffFeedbackService>()
        .clear(&id)
        .await?;
    Ok(no_content())
}

async fn paths_list(
    State(app): App,
    Path(id): Path<String>,
) -> Result<Json<Vec<PathReservation>>, ApiError> {
    let id = task_id(&app, &id).await?;
    Ok(Json(
        app.services
            .get::<PathReservationsService>()
            .list_for_task(&id)
            .await?,
    ))
}

async fn paths_reserve(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<ReservePathsResult>, ApiError> {
    let input: ReservePathsInput = parse_body(req, validate_reserve_paths).await?;
    let id = task_id(&app, &id).await?;
    Ok(Json(
        app.services
            .get::<PathReservationsService>()
            .reserve(&id, input, &actor)
            .await?,
    ))
}

async fn paths_release(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    // The body is optional (`{paths?}`); without a content type every reservation of the task goes.
    let input: ReleasePathsInput = if has_body(&req) {
        parse_body(req, validate_release_paths).await?
    } else {
        ReleasePathsInput { paths: None }
    };
    let id = task_id(&app, &id).await?;
    let released = app
        .services
        .get::<PathReservationsService>()
        .release(&id, input, &actor)
        .await?;
    Ok(Json(json!({ "released": released })))
}

/// Sends a task in review back to `in_progress` with a comment (CONTRACT "Review gate").
async fn return_task(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    let input: ReturnTaskInput = parse_body(req, validate_return_task_input).await?;
    let id = task_id(&app, &id).await?;
    Ok(Json(task_json(
        &app.services
            .get::<TasksService>()
            .return_from_review(&id, input, &actor)
            .await?,
    )))
}

/// Moves the task to the trash (CONTRACT "Soft delete").
async fn delete_task(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let id = task_id(&app, &id).await?;
    app.services
        .get::<TasksService>()
        .delete(&id, &actor)
        .await?;
    Ok(no_content())
}

/// Copies the task as a new `todo` task (CONTRACT "Cloning"); body optional.
async fn clone_task(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let input: CloneTaskInput = if has_body(&req) {
        parse_body(req, validate_clone_task_input).await?
    } else {
        serde_json::from_value(json!({})).map_err(|e| bad(e.to_string()))?
    };
    let id = task_id(&app, &id).await?;
    Ok((
        StatusCode::CREATED,
        Json(task_json(
            &app.services
                .get::<TasksService>()
                .clone_task(&id, &input, &actor)
                .await?,
        )),
    ))
}

async fn restore(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let id = task_id(&app, &id).await?;
    Ok(Json(task_json(
        &app.services
            .get::<TasksService>()
            .restore(&id, &actor)
            .await?,
    )))
}

async fn watchers(State(app): App, Path(id): Path<String>) -> Result<Json<TaskWatchers>, ApiError> {
    let id = task_id(&app, &id).await?;
    Ok(Json(app.services.get::<WatchersService>().list(&id).await?))
}

async fn watch(State(app): App, Path(id): Path<String>) -> Result<Json<TaskWatchers>, ApiError> {
    let id = task_id(&app, &id).await?;
    Ok(Json(
        app.services.get::<WatchersService>().watch(&id).await?,
    ))
}

async fn unwatch(State(app): App, Path(id): Path<String>) -> Result<Json<TaskWatchers>, ApiError> {
    let id = task_id(&app, &id).await?;
    Ok(Json(
        app.services.get::<WatchersService>().unwatch(&id).await?,
    ))
}

async fn subtasks_add(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<(StatusCode, Json<Vec<Subtask>>), ApiError> {
    let input: AddSubtasksInput = parse_body(req, validate_add_subtasks_input).await?;
    let id = task_id(&app, &id).await?;
    Ok((
        StatusCode::CREATED,
        Json(
            app.services
                .get::<SubtasksService>()
                .add(&id, input, &actor)
                .await?,
        ),
    ))
}

/// Appends acceptance criteria (CONTRACT "Acceptance criteria"); 201, 409 over the cap. The id is passed as given.
async fn criteria_add(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<(StatusCode, Json<Vec<Criterion>>), ApiError> {
    let input: AddCriteriaInput = parse_body(req, validate_add_criteria_input).await?;
    Ok((
        StatusCode::CREATED,
        Json(
            app.services
                .get::<CriteriaService>()
                .add(&id, input, &actor)
                .await?,
        ),
    ))
}

async fn subtasks_sync(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    headers: HeaderMap,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    let input: SyncSubtasksInput = parse_body(req, validate_sync_subtasks_input).await?;
    let tasks = app.services.get::<TasksService>();
    let id = tasks.resolve_ref(&id).await?;
    let before: HashSet<String> = tasks
        .must_get(&id, GetTaskOptions::default())
        .await?
        .subtasks
        .into_iter()
        .map(|s| s.id)
        .collect();
    let detail = app
        .services
        .get::<SubtasksService>()
        .sync(
            &id,
            input,
            &actor,
            SubtaskOpts {
                at: original_timestamp(&headers, now_ms()),
            },
        )
        .await?;
    // New steps (not there before the sync) that still have no model.
    let created: Vec<String> = detail
        .subtasks
        .iter()
        .filter(|s| !before.contains(&s.id) && s.model.is_none())
        .map(|s| s.title.clone())
        .collect();
    Ok(Json(with_warning(&detail, &created)))
}

async fn comments_list(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<CommentsPage>, ApiError> {
    let q: ListCommentsQuery = query(q.as_deref(), &["limit"], &[], validate_list_comments_query)?;
    let id = task_id(&app, &id).await?;
    Ok(Json(
        app.services
            .get::<CommentsService>()
            .list(&id, &q, &actor)
            .await?,
    ))
}

async fn comments_add(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<(StatusCode, Json<Comment>), ApiError> {
    let input: AddCommentInput = parse_body(req, validate_add_comment_input).await?;
    let id = task_id(&app, &id).await?;
    let out = app
        .services
        .get::<CommentsService>()
        .add(&id, &input, &actor)
        .await?;
    Ok((StatusCode::CREATED, Json(out.comment)))
}

async fn notes_add(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    headers: HeaderMap,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    let input: AddNoteInput = parse_body(req, validate_add_note_input).await?;
    let id = task_id(&app, &id).await?;
    let at = original_timestamp(&headers, now_ms());
    Ok(Json(task_json(
        &app.services
            .get::<TasksService>()
            .add_note(&id, &input, &actor, at.as_deref())
            .await?,
    )))
}

fn gate_json(r: awm_core::services::gates::RecordGateCheckResult) -> Value {
    json!({ "gateCheck": r.gate_check, "unchanged": r.unchanged, "noteEntryId": r.note_entry_id })
}

/// Records a gate check (CONTRACT "Gates"); the id is passed as given.
async fn gate_check(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    let input: RecordGateCheckInput = parse_body(req, validate_record_gate_check_input).await?;
    let r = app
        .services
        .get::<GatesService>()
        .record_check(&id, input, &actor)
        .await?;
    Ok(Json(gate_json(r)))
}

/// Records a second-model review (CONTRACT "Gates", "Second-model review"); the id is passed as given.
async fn review_record(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    let input: ReviewRecordInput = parse_body(req, validate_review_record_input).await?;
    let r = app
        .services
        .get::<GatesService>()
        .record_review(&id, input, &actor)
        .await?;
    Ok(Json(gate_json(r)))
}

/// Records a test / lint / typecheck run (AWM-582): 201 `{check, flaky}`.
async fn checks_report(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let input: ReportCheckInput = parse_body(req, validate_report_check_input).await?;
    let id = task_id(&app, &id).await?;
    let r = app
        .services
        .get::<ChecksService>()
        .report(&id, input, &actor)
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "check": r.check, "flaky": r.flaky })),
    ))
}

async fn checks_list(
    State(app): App,
    Path(id): Path<String>,
) -> Result<Json<Vec<TaskCheck>>, ApiError> {
    let id = task_id(&app, &id).await?;
    Ok(Json(app.services.get::<ChecksService>().list(&id).await?))
}

async fn note_versions(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<Vec<NoteVersion>>, ApiError> {
    let q: ListNoteVersionsQuery = query(q.as_deref(), &[], &[], no_check)?;
    let id = task_id(&app, &id).await?;
    Ok(Json(
        app.services
            .get::<NoteVersionsService>()
            .list(&id, q.subtask_id.as_deref(), None)
            .await?,
    ))
}

async fn note_entries(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<NoteEntriesPage>, ApiError> {
    let q: ListNoteEntriesQuery = query(
        q.as_deref(),
        &["limit"],
        &[],
        validate_list_note_entries_query,
    )?;
    let id = task_id(&app, &id).await?;
    Ok(Json(
        app.services
            .get::<NoteEntriesService>()
            .list(&id, &q)
            .await?,
    ))
}

async fn documents_list(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<Vec<DocumentMeta>>, ApiError> {
    let q: ListDocumentsQuery = query(q.as_deref(), &[], &[], no_check)?;
    let id = task_id(&app, &id).await?;
    Ok(Json(
        app.services
            .get::<DocumentsService>()
            .list(&id, q.subtask_id.as_deref())
            .await?,
    ))
}

/// Attaches a Markdown document: 201 for a new document or version, 200 with `unchanged: true` for identical content.
async fn documents_attach(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<(StatusCode, Json<AttachDocumentResult>), ApiError> {
    let input: AttachDocumentInput = parse_body(req, validate_attach_document_input).await?;
    let id = task_id(&app, &id).await?;
    let r = app
        .services
        .get::<DocumentsService>()
        .attach(&id, input, &actor)
        .await?;
    let status = if r.unchanged {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok((status, Json(r)))
}

/// Appends linked files/commits to the task or one of its subtasks; returns the TaskDetail.
async fn links_add(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    headers: HeaderMap,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    let input: AddLinksInput = parse_body(req, |v: &AddLinksInput| {
        // zod checks the elements (FilePath, CommitSha, PrUrl) before the object refinements.
        let mut acc = awm_shared::issues::Acc::new();
        for (key, a, f) in [
            ("files", &v.files, validate_file_path as fn(&str) -> Check),
            ("commits", &v.commits, validate_commit_sha),
            ("prs", &v.prs, validate_pr_url),
        ] {
            for (i, x) in a.iter().flatten().enumerate() {
                acc.add(key, awm_shared::issues::At::at(f(x), i as u64));
            }
        }
        acc.finish()?;
        validate_add_links_input(v)
    })
    .await?;
    let tasks = app.services.get::<TasksService>();
    let id = tasks.resolve_ref(&id).await?;
    let opts = AddLinksOptions {
        at: original_timestamp(&headers, now_ms()),
        commit_meta_source: Some(CommitMetaSource::Plugin),
        ..Default::default()
    };
    let r = tasks.add_links(&id, &input, &actor, &opts).await?;
    let detail = tasks.must_get(&id, GetTaskOptions::default()).await?;
    Ok(Json(task_json(&TaskDetailWithWarnings {
        detail,
        warnings: r.warnings.filter(|w| !w.is_empty()),
    })))
}

/// Relates the task to targets (CONTRACT "Task relations"); the id is passed as given.
async fn relations_link(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<LinkTasksResult>, ApiError> {
    let input: LinkTasksInput = parse_body(req, validate_link_tasks_input).await?;
    Ok(Json(
        app.services
            .get::<RelationsService>()
            .link(&id, input, &actor)
            .await?,
    ))
}

/// Removes the relation with `otherId` (any kind, either direction).
async fn relations_unlink(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path((id, other)): Path<(String, String)>,
) -> Result<Json<LinkTasksResult>, ApiError> {
    Ok(Json(
        app.services
            .get::<RelationsService>()
            .unlink(
                &id,
                UnlinkTasksInput {
                    targets: vec![other],
                },
                &actor,
            )
            .await?,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/tasks", post(create))
        .route(
            "/api/tasks/{id}",
            get(get_one).patch(update).delete(delete_task),
        )
        .route("/api/tasks/{id}/activity", get(activity))
        .route("/api/tasks/{id}/worker-runs", get(worker_runs))
        .route("/api/tasks/{id}/trace", get(trace))
        .route("/api/tasks/{id}/handoffs", get(handoffs))
        .route("/api/tasks/{id}/move", post(move_task))
        .route("/api/tasks/{id}/claim", post(claim))
        .route("/api/tasks/{id}/release", post(release))
        .route(
            "/api/tasks/{id}/handoff-feedback",
            get(handoff_feedback_get)
                .put(handoff_feedback_set)
                .delete(handoff_feedback_clear),
        )
        .route(
            "/api/tasks/{id}/paths",
            get(paths_list).post(paths_reserve).delete(paths_release),
        )
        .route("/api/tasks/{id}/return", post(return_task))
        .route("/api/tasks/{id}/clone", post(clone_task))
        .route("/api/tasks/{id}/watchers", get(watchers))
        .route(
            "/api/tasks/{id}/watch",
            axum::routing::put(watch).delete(unwatch),
        )
        .route("/api/tasks/{id}/restore", post(restore))
        .route("/api/tasks/{id}/subtasks", post(subtasks_add))
        .route(
            "/api/tasks/{id}/subtasks/sync",
            axum::routing::put(subtasks_sync),
        )
        .route("/api/tasks/{id}/criteria", post(criteria_add))
        .route(
            "/api/tasks/{id}/comments",
            get(comments_list).post(comments_add),
        )
        .route("/api/tasks/{id}/notes", post(notes_add))
        .route("/api/tasks/{id}/gate-check", post(gate_check))
        .route("/api/tasks/{id}/review-record", post(review_record))
        .route(
            "/api/tasks/{id}/checks",
            get(checks_list).post(checks_report),
        )
        .route("/api/tasks/{id}/note-versions", get(note_versions))
        .route("/api/tasks/{id}/note-entries", get(note_entries))
        .route(
            "/api/tasks/{id}/documents",
            get(documents_list).post(documents_attach),
        )
        .route("/api/tasks/{id}/links", post(links_add))
        .route("/api/tasks/{id}/relations", post(relations_link))
        .route(
            "/api/tasks/{id}/relations/{other}",
            delete(relations_unlink),
        )
}

#[cfg(test)]
mod tests;
