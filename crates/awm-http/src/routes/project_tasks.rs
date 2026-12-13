//! The project-scoped task routes of `http/routes/projects.ts`: the task list / page / index, bulk create / update /
//! delete, trash, counts, relations and archive-done.

use crate::AppState;
use crate::actor::ActingAgent;
use crate::errors::ApiError;
use crate::routes::projects::{bad, no_check, query};
use crate::routes::tasks::task_json;
use crate::validate::parse_body;
use awm_core::services::model_warning::{unmodelled, with_model_warning};
use awm_core::services::relations::RelationsService;
use awm_core::services::task_queries::TaskListItems;
use awm_core::services::tasks::{ArchiveDoneOptions, TasksService};
use awm_shared::model_a::{FIELD_FILTER_MAX, MAX_FIELD_OPTIONS};
use awm_shared::model_b::*;
use awm_shared::model_c::*;
use axum::extract::{Path, RawQuery, Request, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use std::sync::Arc;

type App = State<Arc<AppState>>;

/// The boolean query params of the task filters (`z.stringbool()`).
const FILTER_BOOLS: [&str; 5] = [
    "includeArchived",
    "deleted",
    "epic",
    "orphaned",
    "needsInput",
];

/// `splitCommaList` + dedupe: non-empty trimmed parts in first-seen order; none = absent.
fn comma_list(v: &str) -> Option<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for p in v.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        if !out.iter().any(|o| o == p) {
            out.push(p.to_string());
        }
    }
    (!out.is_empty()).then_some(out)
}

/// `parseFieldFilters`: `<fieldId>:<expr>[;...]` into the clause JSON of `FieldFilterClause`.
fn parse_field_filters(raw: &str) -> Result<Vec<Value>, String> {
    if raw.chars().count() > FIELD_FILTER_PARAM_MAX {
        return Err(format!(
            "fields filter longer than {FIELD_FILTER_PARAM_MAX} characters"
        ));
    }
    let mut clauses = Vec::new();
    for segment in raw.split(';') {
        let part = segment.trim();
        if part.is_empty() {
            continue;
        }
        let (field_id, expr) = part
            .split_once(':')
            .map_or(("", ""), |(a, b)| (a.trim(), b.trim()));
        if field_id.is_empty() || expr.is_empty() {
            return Err(format!(
                "fields filter \"{part}\": expected <fieldId>:<expr>"
            ));
        }
        if expr == "none" || expr == "any" {
            clauses.push(json!({"fieldId": field_id, "op": expr}));
        } else if expr == "true" || expr == "false" {
            clauses.push(json!({"fieldId": field_id, "op": "bool", "bool": expr == "true"}));
        } else if let Some((min, max)) = expr.split_once("..") {
            let (min, max) = (min.trim(), max.trim());
            if min.is_empty() && max.is_empty() {
                return Err(format!(
                    "fields filter \"{part}\": a range needs a lower or an upper bound"
                ));
            }
            if max.contains("..") {
                return Err(format!("fields filter \"{part}\": invalid range"));
            }
            let mut c = json!({"fieldId": field_id, "op": "range"});
            if !min.is_empty() {
                c["min"] = json!(min);
            }
            if !max.is_empty() {
                c["max"] = json!(max);
            }
            clauses.push(c);
        } else {
            let Some(values) = comma_list(expr) else {
                return Err(format!("fields filter \"{part}\": expected option ids"));
            };
            if values.iter().any(|v| v == "none" || v == "any") {
                return Err(format!(
                    "fields filter \"{part}\": none / any cannot be combined with option ids"
                ));
            }
            if values.len() > MAX_FIELD_OPTIONS {
                return Err(format!(
                    "fields filter \"{part}\": at most {MAX_FIELD_OPTIONS} options"
                ));
            }
            clauses.push(json!({"fieldId": field_id, "op": "in", "values": values}));
        }
        if clauses.len() > FIELD_FILTER_MAX {
            return Err(format!("at most {FIELD_FILTER_MAX} field filters"));
        }
    }
    Ok(clauses)
}

/// `FilterDatetime`: an ISO-8601 datetime with offset, normalised to `toISOString()` (UTC, milliseconds).
fn filter_datetime(v: &str) -> Result<String, String> {
    chrono::DateTime::parse_from_rfc3339(v)
        .map(|d| {
            d.with_timezone(&chrono::Utc)
                .format("%Y-%m-%dT%H:%M:%S%.3fZ")
                .to_string()
        })
        .map_err(|_| "Invalid ISO datetime".to_string())
}

/// The task filter query (`TaskFilterBaseSchema` + extras) the way zod preprocesses it: comma lists split and
/// deduplicated, `label` / `appType` `none` folded, `fields` parsed into clauses, datetimes normalised, `q` trimmed.
fn task_query<T: DeserializeOwned + schemars::JsonSchema + 'static>(
    raw: Option<&str>,
    ints: &[&str],
) -> Result<T, ApiError> {
    let mut m: Map<String, Value> = query(raw, ints, &FILTER_BOOLS, no_check)?;
    for key in ["status", "priority"] {
        if let Some(Value::String(s)) = m.get(key) {
            match comma_list(s) {
                Some(list) => m.insert(key.into(), json!(list)),
                None => m.remove(key),
            };
        }
    }
    for (key, what) in [("label", "label ids"), ("appType", "app type ids")] {
        if let Some(Value::String(s)) = m.get(key) {
            match comma_list(s) {
                Some(ids) if ids.iter().any(|i| i == "none") && ids.len() > 1 => {
                    return Err(bad(format!("{key} 'none' cannot be combined with {what}")));
                }
                Some(ids) if ids[0] == "none" => m.insert(key.into(), json!("none")),
                Some(ids) => m.insert(key.into(), json!(ids)),
                None => m.remove(key),
            };
        }
    }
    if let Some(Value::String(s)) = m.get("fields") {
        let clauses = parse_field_filters(s).map_err(bad)?;
        if clauses.is_empty() {
            m.remove("fields");
        } else {
            m.insert("fields".into(), Value::Array(clauses));
        }
    }
    for key in ["updatedFrom", "updatedTo"] {
        if let Some(Value::String(s)) = m.get(key) {
            let v = filter_datetime(s).map_err(bad)?;
            m.insert(key.into(), Value::String(v));
        }
    }
    if let Some(Value::String(s)) = m.get("q") {
        let t = s.trim().to_string();
        m.insert("q".into(), Value::String(t));
    }
    awm_shared::check::parse_checked_query(Value::Object(m), no_check)
        .map_err(|e| ApiError::Validation(e.issues))
}

/// Task list items as Node writes them: `appType`, `appTypeId` and `budgetUsd` are `null` when unset.
fn items_json(items: &TaskListItems) -> Value {
    match items {
        TaskListItems::Full(v) => Value::Array(v.iter().map(task_json).collect()),
        TaskListItems::Card(v) => Value::Array(v.iter().map(task_json).collect()),
        TaskListItems::Graph(v) => serde_json::to_value(v).unwrap_or(Value::Null),
    }
}

/// `GET /api/projects/{id}/tasks`: the filtered list (CONTRACT "Task list filters"), `view=card|graph` slims items.
async fn list(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<Value>, ApiError> {
    let q: TaskListQuery = task_query(q.as_deref(), &[])?;
    validate_task_list_query(&q).map_err(bad)?;
    let items = app
        .services
        .get::<TasksService>()
        .list(&id, &q.filter, q.view)
        .await?;
    Ok(Json(items_json(&items)))
}

/// `GET /api/projects/{id}/tasks/page` (TaskPage, CONTRACT "Pagination"); 400 bad query / cursor.
async fn page(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<Value>, ApiError> {
    let q: TaskPageQuery = task_query(q.as_deref(), &["limit"])?;
    validate_task_filter(&q.filter).map_err(bad)?;
    validate_task_page_query(&q).map_err(bad)?;
    q.sort.validate().map_err(bad)?;
    let p = app.services.get::<TasksService>().page(&id, &q).await?;
    Ok(Json(json!({
        "items": items_json(&p.items),
        "nextCursor": p.next_cursor,
        "total": p.total,
    })))
}

/// `GET /api/projects/{id}/tasks/index?includeArchived=` (TaskIndex).
async fn index(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Json<TaskIndex>, ApiError> {
    let q: TaskIndexQuery = query(q.as_deref(), &[], &["includeArchived"], no_check)?;
    Ok(Json(
        app.services
            .get::<TasksService>()
            .index(&id, q.include_archived == Some(true))
            .await?,
    ))
}

/// `POST /api/projects/{id}/tasks/bulk` (CONTRACT "Bulk create"): only a verified agent header assigns the tasks.
async fn bulk_create(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let body: CreateTasksBody = parse_body(req, validate_create_tasks_body).await?;
    let titles: Vec<String> = body
        .tasks
        .iter()
        .flat_map(|t| unmodelled(t.task.subtasks.as_deref()))
        .collect();
    let input = CreateTasksInput {
        project_id: id,
        agent_id: actor.agent_id.clone(),
        tasks: body.tasks,
    };
    let result = app
        .services
        .get::<TasksService>()
        .create_many(input, &actor, None)
        .await?;
    let mut out = serde_json::to_value(&result).unwrap_or(Value::Null);
    if let (Some(w), Some(o)) = (with_model_warning(&titles), out.as_object_mut()) {
        o.insert("modelWarning".into(), Value::String(w));
    }
    Ok((StatusCode::CREATED, Json(out)))
}

/// `PATCH /api/projects/{id}/tasks/bulk` (CONTRACT "Bulk update"): `{ids, patch}`, all or nothing.
async fn bulk_update(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<BulkTasksResult>, ApiError> {
    let input: BulkUpdateTasksInput = parse_body(req, validate_bulk_update_tasks_input).await?;
    Ok(Json(
        app.services
            .get::<TasksService>()
            .bulk_update(&id, input, &actor)
            .await?,
    ))
}

/// `POST /api/projects/{id}/tasks/bulk-delete`: `{ids}` to the trash, all or nothing.
async fn bulk_delete(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<BulkTasksResult>, ApiError> {
    let input: BulkDeleteTasksInput = parse_body(req, validate_bulk_delete_tasks_input).await?;
    Ok(Json(
        app.services
            .get::<TasksService>()
            .bulk_delete(&id, &input, &actor)
            .await?,
    ))
}

/// `GET /api/projects/{id}/trash` (CONTRACT "Soft delete"): deleted tasks and deleted subtasks, newest first.
async fn trash(State(app): App, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    let t = app.services.get::<TasksService>().trash(&id).await?;
    Ok(Json(json!({
        "tasks": t.tasks.iter().map(task_json).collect::<Vec<_>>(),
        "subtasks": t.subtasks,
    })))
}

/// `GET /api/projects/{id}/counts`: trash, archived and live tasks per status.
async fn counts(State(app): App, Path(id): Path<String>) -> Result<Json<ProjectCounts>, ApiError> {
    Ok(Json(app.services.get::<TasksService>().counts(&id).await?))
}

/// `GET /api/projects/{id}/relations`: relations between live tasks, oldest first.
async fn relations(State(app): App, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    let edges = app
        .services
        .get::<RelationsService>()
        .for_project(&id)
        .await?;
    Ok(Json(serde_json::to_value(edges).unwrap_or(Value::Null)))
}

/// `POST /api/projects/{id}/archive-done`: `{olderThanDays}` -> `{archived}`.
async fn archive_done(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    let input: ArchiveDoneInput = parse_body(req, validate_archive_done_input).await?;
    let opts = ArchiveDoneOptions {
        project_id: Some(id),
        older_than_days: input.older_than_days as f64,
        auto: false,
    };
    let archived = app
        .services
        .get::<TasksService>()
        .archive_done(&opts, &actor)
        .await?;
    Ok(Json(json!({ "archived": archived })))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/projects/{id}/tasks", get(list))
        .route("/api/projects/{id}/tasks/page", get(page))
        .route("/api/projects/{id}/tasks/index", get(index))
        .route(
            "/api/projects/{id}/tasks/bulk",
            post(bulk_create).patch(bulk_update),
        )
        .route("/api/projects/{id}/tasks/bulk-delete", post(bulk_delete))
        .route("/api/projects/{id}/trash", get(trash))
        .route("/api/projects/{id}/counts", get(counts))
        .route("/api/projects/{id}/relations", get(relations))
        .route("/api/projects/{id}/archive-done", post(archive_done))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn field_filters_parse_like_zod() {
        let c = parse_field_filters("f1:none; f2:true ;f3:1..;f4:a,b,a;;").unwrap();
        assert_eq!(
            Value::Array(c),
            json!([
                {"fieldId":"f1","op":"none"},
                {"fieldId":"f2","op":"bool","bool":true},
                {"fieldId":"f3","op":"range","min":"1"},
                {"fieldId":"f4","op":"in","values":["a","b"]},
            ])
        );
        assert!(parse_field_filters("f1").is_err());
        assert!(parse_field_filters("f1:..").is_err());
        assert!(parse_field_filters("f1:a,none").is_err());
        assert!(parse_field_filters("a:1;b:1;c:1;d:1;e:1;f:1").is_err());
    }

    #[test]
    fn task_query_folds_lists_and_dates() {
        let q: TaskListQuery = task_query(
            Some("status=todo,%20done,todo&label=none&updatedFrom=2026-01-01T01:00:00%2B01:00&q=%20x%20&view=card"),
            &[],
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(&q.filter.status).unwrap(),
            json!(["todo", "done"])
        );
        assert_eq!(q.filter.label, Some(NoneOrIds::None(NoneTag::None)));
        assert_eq!(
            q.filter.updated_from.as_deref(),
            Some("2026-01-01T00:00:00.000Z")
        );
        assert_eq!(q.filter.q.as_deref(), Some("x"));
        assert!(task_query::<TaskListQuery>(Some("label=none,l1"), &[]).is_err());
        assert!(task_query::<TaskListQuery>(Some("status=nonsense"), &[]).is_err());
        let p: TaskPageQuery = task_query(Some("limit=2&orphaned=true"), &["limit"]).unwrap();
        assert_eq!((p.limit, p.orphaned), (2, Some(true)));
    }
}
