//! The project-scoped report and settings routes of `http/routes/projects.ts`: metrics, timeline, time travel /
//! restore, changelog and task export, import (local / remote), digest (report, changes, settings, notice, send),
//! tips and board review (report, settings, run).

use crate::AppState;
use crate::actor::ActingAgent;
use crate::auth::can_admin_request;
use crate::client_ip::ClientInfo;
use crate::errors::ApiError;
use crate::routes::documents::content_disposition;
use crate::routes::project_config::check_cron_tz;
use crate::routes::projects::{bad, no_check, query};
use crate::validate::parse_body;
use awm_core::errors::AwmError;
use awm_core::services::changelog::{ChangelogOptions, ChangelogService, resolve_changelog_range};
use awm_core::services::changelog_markdown::render_changelog_markdown;
use awm_core::services::digest::{DigestService, DigestWindow};
use awm_core::services::digest_markdown::render_digest_markdown;
use awm_core::services::metrics::{MetricsOptions, MetricsService};
use awm_core::services::project_export::{ProjectExportOptions, ProjectExportService};
use awm_core::services::project_import::ProjectImportService;
use awm_core::services::review::{ReviewService, ThresholdOverrides};
use awm_core::services::review_markdown::render_review_markdown;
use awm_core::services::time_travel::{RestoreOptions, TimeTravelService};
use awm_core::services::timeline::{TimelineService, TimelineWindow};
use awm_core::services::tips::TipsService;
use awm_shared::model_b::{validate_cron_expression, validate_time_zone_name};
use awm_shared::model_c::*;
use awm_shared::model_d::*;
use axum::body::Body;
use axum::extract::{Extension, Path, RawQuery, Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::sync::Arc;

type App = State<Arc<AppState>>;

const NO_STORE: (header::HeaderName, &str) = (header::CACHE_CONTROL, "no-store");
const MARKDOWN: (header::HeaderName, &str) = (header::CONTENT_TYPE, "text/markdown; charset=utf-8");

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_default()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

/// `FilterDatetime`: an ISO-8601 datetime with offset, normalised to `toISOString()`.
fn filter_datetime(v: &str) -> Result<String, ApiError> {
    chrono::DateTime::parse_from_rfc3339(v)
        .map(|d| iso(d.timestamp_millis()))
        .map_err(|_| bad("Invalid ISO datetime"))
}

/// `z.iso.datetime({offset: true})` without the normalisation.
fn check_datetime(v: &Option<String>) -> Result<(), ApiError> {
    match v {
        Some(s) if chrono::DateTime::parse_from_rfc3339(s).is_err() => {
            Err(bad("Invalid ISO datetime"))
        }
        _ => Ok(()),
    }
}

/// `DateOrDatetime` for `since` / `until` plus the "since must not be after until" refinement.
fn check_range(since: &Option<String>, until: &Option<String>) -> Result<(), ApiError> {
    for v in [since, until].into_iter().flatten() {
        let date = v.len() == 10 && chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d").is_ok();
        if !date && chrono::DateTime::parse_from_rfc3339(v).is_err() {
            return Err(bad("Invalid input"));
        }
    }
    if let Ok((Some(s), Some(u))) = resolve_changelog_range(since.as_deref(), until.as_deref())
        && s > u
    {
        return Err(bad("since must not be after until"));
    }
    Ok(())
}

/// `resolveMetricsWindow` / `resolveTimelineWindow`: `to` defaults to now, `from` to `to - default_ms`.
fn resolve_window(
    from: Option<&str>,
    to: Option<&str>,
    now: i64,
    default_ms: u64,
    max_ms: u64,
    max_label: &str,
) -> Result<(String, String), String> {
    let ms = |v: &str| chrono::DateTime::parse_from_rfc3339(v).map(|d| d.timestamp_millis());
    let to_ms = to.map_or(Ok(now), ms).map_err(|e| e.to_string())?;
    let from_ms = from
        .map_or(Ok(to_ms - default_ms as i64), ms)
        .map_err(|e| e.to_string())?;
    if from_ms >= to_ms {
        return Err("from must be before to".into());
    }
    if (to_ms - from_ms) as u64 > max_ms {
        return Err(format!("window must not exceed {max_label}"));
    }
    Ok((iso(from_ms), iso(to_ms)))
}

/// `?from=&to=` normalised like `FilterDatetime`.
fn window_query(m: &mut Map<String, Value>) -> Result<(), ApiError> {
    for key in ["from", "to"] {
        if let Some(Value::String(s)) = m.get(key) {
            let v = filter_datetime(s)?;
            m.insert(key.into(), Value::String(v));
        }
    }
    Ok(())
}

fn from_map<T: serde::de::DeserializeOwned>(m: Map<String, Value>) -> Result<T, ApiError> {
    serde_json::from_value(Value::Object(m)).map_err(|e| bad(e.to_string()))
}

fn json_no_store<T: Serialize>(v: &T) -> Response {
    ([NO_STORE], Json(v)).into_response()
}

/// `GET /api/projects/{id}/metrics` (CONTRACT "Metrics"); 400 bad window / weeks.
async fn metrics(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Response, ApiError> {
    let mut m: Map<String, Value> = query(
        q.as_deref(),
        &["weeks"],
        &["includeSubtasks", "includeArchived"],
        no_check,
    )?;
    window_query(&mut m)?;
    let q: MetricsQuery = from_map(m)?;
    validate_metrics_query(&q).map_err(bad)?;
    let now = now_ms();
    let (from, to) = resolve_window(
        q.from.as_deref(),
        q.to.as_deref(),
        now,
        METRICS_DEFAULT_WINDOW_MS,
        METRICS_MAX_WINDOW_MS,
        "366 days",
    )
    .map_err(bad)?;
    let opts = MetricsOptions {
        from,
        to,
        include_subtasks: q.include_subtasks == Some(true),
        include_archived: q.include_archived == Some(true),
        weeks: q.weeks,
    };
    let out = app
        .services
        .get::<MetricsService>()
        .for_project_at(&id, &opts, now)
        .await?;
    Ok(Json(out).into_response())
}

/// `GET /api/projects/{id}/timeline` (CONTRACT "Session timeline"); 400 bad window / gapMin.
async fn timeline(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Response, ApiError> {
    let mut m: Map<String, Value> = query(q.as_deref(), &["gapMin"], &[], no_check)?;
    window_query(&mut m)?;
    let q: TimelineQuery = from_map(m)?;
    validate_timeline_query(&q).map_err(bad)?;
    let now = now_ms();
    let (from, to) = resolve_window(
        q.from.as_deref(),
        q.to.as_deref(),
        now,
        TIMELINE_DEFAULT_WINDOW_MS,
        TIMELINE_MAX_WINDOW_MS,
        "31 days",
    )
    .map_err(bad)?;
    let gap_ms = q.gap_min.map_or(SESSION_GAP_MS as i64, |g| g * 60_000);
    let window = TimelineWindow { from, to, gap_ms };
    let out = app
        .services
        .get::<TimelineService>()
        .get(&id, &window, Some(now))
        .await?;
    Ok(Json(out).into_response())
}

/// The required `?at=` of the time travel routes, normalised to UTC.
fn at_query(raw: Option<&str>) -> Result<String, ApiError> {
    let q: TimeTravelQuery = query(raw, &[], &[], no_check)?;
    filter_datetime(&q.at)
}

/// `GET /api/projects/{id}/time-travel?at=` (CONTRACT "Time travel"); read-only.
async fn time_travel(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Response, ApiError> {
    let at = at_query(q.as_deref())?;
    let out = app
        .services
        .get::<TimeTravelService>()
        .board(&id, &at)
        .await?;
    Ok(Json(out).into_response())
}

/// `POST /api/projects/{id}/restore?at=`: body `{token}` from the preview; stale token / nothing to restore = 409.
async fn restore(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
    req: Request,
) -> Result<Response, ApiError> {
    let at = at_query(q.as_deref())?;
    let input: RestoreBoardInput = parse_body(req, validate_restore_board_input).await?;
    let out = app
        .services
        .get::<TimeTravelService>()
        .restore(&id, &at, &input.token, RestoreOptions::default())
        .await?;
    Ok(Json(out).into_response())
}

/// `GET /api/projects/{id}/export` (CONTRACT "Changelog export"): JSON or `format=md`, never cached.
async fn export_changelog(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Response, ApiError> {
    let q: ExportQuery = query(
        q.as_deref(),
        &[],
        &["includeSubtasks", "includeArchived"],
        no_check,
    )?;
    check_range(&q.since, &q.until)?;
    let opts = ChangelogOptions {
        since: q.since,
        until: q.until,
        include_subtasks: q.include_subtasks == Some(true),
        include_archived: q.include_archived,
    };
    let changelog = app
        .services
        .get::<ChangelogService>()
        .build_changelog(&id, &opts)
        .await?;
    Ok(match q.format {
        ExportFormat::Md => {
            ([MARKDOWN, NO_STORE], render_changelog_markdown(&changelog)).into_response()
        }
        ExportFormat::Json => json_no_store(&changelog),
    })
}

/// The file name slug of a project name (`[^\p{L}\p{N}._-]+` -> `-`, trimmed; `project` when empty).
fn slug(name: &str) -> String {
    let (mut out, mut in_run) = (String::new(), false);
    for c in name.chars() {
        let keep = c.is_alphanumeric() || matches!(c, '.' | '_' | '-');
        if keep {
            out.push(c);
        } else if !in_run {
            out.push('-');
        }
        in_run = !keep;
    }
    let s = out.trim_matches('-');
    if s.is_empty() {
        "project".into()
    } else {
        s.into()
    }
}

/// `GET /api/projects/{id}/export/tasks` (CONTRACT "Export and import"): streamed; 404 before any byte is sent.
async fn export_tasks(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Response, ApiError> {
    let q: ExportTasksQuery = query(
        q.as_deref(),
        &[],
        &["includeArchived", "documents"],
        no_check,
    )?;
    let opts = ProjectExportOptions {
        scope: q.scope,
        include_archived: q.include_archived,
        documents: q.documents,
    };
    let svc = app.services.get::<ProjectExportService>();
    let refs = svc.refs(&id, &opts).await?;
    let (ext, content_type) = match q.format {
        ExportTaskFormat::Csv => ("csv", "text/csv; charset=utf-8"),
        ExportTaskFormat::Json => ("json", "application/json; charset=utf-8"),
    };
    let scope = serde_json::to_value(q.scope)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default();
    let day = &iso(now_ms())[..10];
    let file = format!("{}-{scope}-{day}.{ext}", slug(&refs.project.name));
    let project_id = refs.project.id.clone();
    let stream = svc
        .chunks(&project_id, q.format, &opts, Some(refs), None)
        .await?;
    let body = futures_util::stream::unfold(Some(stream), |s| async move {
        let mut s: awm_core::services::project_export::ExportStream = s?;
        match s.next_chunk().await {
            Ok(Some(piece)) => Some((Ok::<_, AwmError>(piece), Some(s))),
            Ok(None) => None,
            // A failure after the head was sent can only end the response early (Node aborts the stream).
            Err(e) => Some((Err(e), None)),
        }
    });
    Ok((
        [
            (header::CONTENT_TYPE, content_type.to_string()),
            (header::CONTENT_DISPOSITION, content_disposition(&file)),
            (header::CACHE_CONTROL, "no-store".to_string()),
        ],
        Body::from_stream(body),
    )
        .into_response())
}

/// `POST /api/projects/{id}/import`: 200 `ImportResult` for a dry run and a real run.
async fn import(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    let input: ImportRequest = parse_body(req, validate_import_request).await?;
    let out = app
        .services
        .get::<ProjectImportService>()
        .run(&id, &input, &actor)
        .await?;
    Ok(Json(out).into_response())
}

/// `POST /api/projects/{id}/import/remote`: admin (or the local owner with auth off) only, the server fetches a URL.
async fn import_remote(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    req: Request,
) -> Result<Response, ApiError> {
    if !can_admin_request(&headers, &client) {
        return Err(
            AwmError::Forbidden("Forbidden: only an admin can run a remote import".into()).into(),
        );
    }
    let input: RemoteImportRequest = parse_body(req, validate_remote_import_request).await?;
    let out = app
        .services
        .get::<ProjectImportService>()
        .run_remote(&id, &input, &actor)
        .await?;
    Ok(Json(out).into_response())
}

/// `GET /api/projects/{id}/digest` (CONTRACT "Project digest"): JSON or `format=md`, never cached.
async fn digest(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Response, ApiError> {
    let q: DigestQuery = query(q.as_deref(), &[], &[], no_check)?;
    check_range(&q.since, &q.until)?;
    let window = DigestWindow {
        since: q.since,
        until: q.until,
    };
    let d = app
        .services
        .get::<DigestService>()
        .build(&id, &window, None)
        .await?;
    Ok(match q.format {
        ExportFormat::Md => ([NO_STORE, MARKDOWN], render_digest_markdown(&d)).into_response(),
        ExportFormat::Json => json_no_store(&d),
    })
}

/// `GET /api/projects/{id}/changes?since=` (CONTRACT "Change summary"); never cached.
async fn changes(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Response, ApiError> {
    let q: ChangesQuery = query(q.as_deref(), &[], &[], no_check)?;
    check_datetime(&q.since)?;
    let out = app
        .services
        .get::<DigestService>()
        .changes(&id, q.since.as_deref(), None)
        .await?;
    Ok(json_no_store(&out))
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
struct TipsQuery {
    days: Option<i64>,
}

/// `GET /api/projects/{id}/tips?days=`: the project's Features tips reports, newest day first.
async fn tips(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Response, ApiError> {
    let q: TipsQuery = query(q.as_deref(), &["days"], &[], |q: &TipsQuery| match q.days {
        Some(d) => awm_shared::issues::int_range(d, 1, 90).map_err(|e| e.at("days")),
        None => Ok(()),
    })?;
    let reports = app
        .services
        .get::<TipsService>()
        .list(Some(&id), q.days)
        .await?;
    Ok(Json(json!({ "reports": reports })).into_response())
}

async fn digest_settings(State(app): App, Path(id): Path<String>) -> Result<Response, ApiError> {
    Ok(Json(
        app.services
            .get::<DigestService>()
            .get_settings(&id)
            .await?,
    )
    .into_response())
}

async fn set_digest_settings(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    let input: SetProjectDigestInput = parse_body(req, |v: &SetProjectDigestInput| {
        validate_cron_expression(&v.cron)?;
        v.timezone
            .as_deref()
            .map_or(Ok(()), validate_time_zone_name)?;
        check_cron_tz(Some(&v.cron), v.timezone.as_deref())
    })
    .await?;
    let out = app
        .services
        .get::<DigestService>()
        .set_settings(&id, &input, &actor)
        .await?;
    Ok(Json(out).into_response())
}

async fn clear_digest_settings(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    app.services
        .get::<DigestService>()
        .clear_settings(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn digest_notice(State(app): App, Path(id): Path<String>) -> Result<Response, ApiError> {
    Ok(Json(app.services.get::<DigestService>().get_notice(&id).await?).into_response())
}

async fn dismiss_digest_notice(
    State(app): App,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    app.services
        .get::<DigestService>()
        .dismiss_notice(&id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/projects/{id}/digest/send`: 202 with the queued delivery; 409 without a usable webhook.
async fn send_digest(
    State(app): App,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    let input: SendDigestInput = parse_body(req, |v: &SendDigestInput| {
        for d in [&v.since, &v.until].into_iter().flatten() {
            let date = d.len() == 10 && chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").is_ok();
            if !date && chrono::DateTime::parse_from_rfc3339(d).is_err() {
                return Err("Invalid input".to_string().into());
            }
        }
        Ok(())
    })
    .await?;
    let out = app
        .services
        .get::<DigestService>()
        .send_now(&id, &input)
        .await?;
    Ok((StatusCode::ACCEPTED, Json(out)).into_response())
}

/// `GET /api/projects/{id}/review` (CONTRACT "Board review"): query thresholds override the stored ones.
async fn review(
    State(app): App,
    Path(id): Path<String>,
    RawQuery(q): RawQuery,
) -> Result<Response, ApiError> {
    let mut m: Map<String, Value> = query(q.as_deref(), &[], &[], no_check)?;
    for key in [
        "staleDays",
        "questionDays",
        "minSteps",
        "duplicateThreshold",
    ] {
        if let Some(Value::String(s)) = m.get(key)
            && let Ok(n) = s.trim().parse::<f64>()
        {
            m.insert(key.into(), json!(n));
        }
    }
    let q: ReviewQuery = from_map(m)?;
    validate_review_query(&q).map_err(bad)?;
    let overrides = ThresholdOverrides {
        stale_days: q.stale_days.map(|n| n as u32),
        question_days: q.question_days.map(|n| n as u32),
        min_steps: q.min_steps.map(|n| n as u32),
        duplicate_threshold: q.duplicate_threshold,
    };
    let report = app
        .services
        .get::<ReviewService>()
        .build(&id, overrides, None)
        .await?;
    Ok(match q.format {
        ExportFormat::Md => ([NO_STORE, MARKDOWN], render_review_markdown(&report)).into_response(),
        ExportFormat::Json => json_no_store(&report),
    })
}

async fn review_settings(State(app): App, Path(id): Path<String>) -> Result<Response, ApiError> {
    Ok(Json(
        app.services
            .get::<ReviewService>()
            .get_settings(&id)
            .await?,
    )
    .into_response())
}

async fn set_review_settings(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    let input: SetReviewSettingsInput = parse_body(req, |v: &SetReviewSettingsInput| {
        validate_set_review_settings(v)?;
        validate_cron_expression(&v.cron)?;
        v.timezone
            .as_deref()
            .map_or(Ok(()), validate_time_zone_name)?;
        check_cron_tz(Some(&v.cron), v.timezone.as_deref())
    })
    .await?;
    let out = app
        .services
        .get::<ReviewService>()
        .set_settings(&id, &input, &actor)
        .await?;
    Ok(Json(out).into_response())
}

async fn clear_review_settings(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    app.services
        .get::<ReviewService>()
        .clear_settings(&id, &actor)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/projects/{id}/review/run`: `{report, messageId}`.
async fn run_review(
    State(app): App,
    ActingAgent(actor): ActingAgent,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let out = app
        .services
        .get::<ReviewService>()
        .run_now(&id, &actor)
        .await?;
    Ok(Json(out).into_response())
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/projects/{id}/metrics", get(metrics))
        .route("/api/projects/{id}/timeline", get(timeline))
        .route("/api/projects/{id}/time-travel", get(time_travel))
        .route("/api/projects/{id}/restore", post(restore))
        .route("/api/projects/{id}/export", get(export_changelog))
        .route("/api/projects/{id}/export/tasks", get(export_tasks))
        .route("/api/projects/{id}/import", post(import))
        .route("/api/projects/{id}/import/remote", post(import_remote))
        .route("/api/projects/{id}/digest", get(digest))
        .route("/api/projects/{id}/changes", get(changes))
        .route("/api/projects/{id}/tips", get(tips))
        .route(
            "/api/projects/{id}/digest-settings",
            get(digest_settings)
                .put(set_digest_settings)
                .delete(clear_digest_settings),
        )
        .route(
            "/api/projects/{id}/digest-notice",
            get(digest_notice).delete(dismiss_digest_notice),
        )
        .route("/api/projects/{id}/digest/send", post(send_digest))
        .route("/api/projects/{id}/review", get(review))
        .route(
            "/api/projects/{id}/review-settings",
            get(review_settings)
                .put(set_review_settings)
                .delete(clear_review_settings),
        )
        .route("/api/projects/{id}/review/run", post(run_review))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_resolve_like_node() {
        let now = 1_767_225_600_000; // 2026-01-01T00:00:00Z
        let (f, t) =
            resolve_window(None, None, now, 86_400_000, 31 * 86_400_000, "31 days").unwrap();
        assert_eq!(
            (f.as_str(), t.as_str()),
            ("2025-12-31T00:00:00.000Z", "2026-01-01T00:00:00.000Z")
        );
        let err = resolve_window(
            Some("2020-01-02T00:00:00Z"),
            Some("2020-01-01T00:00:00Z"),
            now,
            1,
            10,
            "x",
        );
        assert_eq!(err.unwrap_err(), "from must be before to");
        let err = resolve_window(Some("2020-01-01T00:00:00Z"), None, now, 1, 10, "31 days");
        assert_eq!(err.unwrap_err(), "window must not exceed 31 days");
    }

    #[test]
    fn export_slug() {
        assert_eq!(slug("My project / v2"), "My-project-v2");
        assert_eq!(slug("  "), "project");
        assert_eq!(slug("a- b"), "a--b");
        assert_eq!(slug("Zażółć.x_y"), "Zażółć.x_y");
    }
}
