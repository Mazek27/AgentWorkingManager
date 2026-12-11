//! Port of `packages/server/src/services/checks.ts`: reported checks (test / lint / typecheck runs, AWM-582): one
//! `task_checks` row per run; a test that passed only on a retry counts into the project's flaky-test registry
//! (`flaky_tests`). Recording a check never bumps the task's `updatedAt` (an observation, like a gate check) but emits
//! `task.changed` so the UI refreshes. SQL lives in `awm_db::repo::checks`.
//!
//! STAND-INs (task-queries not ported yet): `mustGetLiveTaskRef` / `assertLiveSubtaskOf` are private helpers below.

use super::activity::{ActivityService, RecordActivityInput};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::projects::ProjectsService;
use super::task_events::emit_task_changed;
use crate::errors::{AwmError, DELETED_SUBTASK_HINT, DELETED_TASK_HINT};
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::checks as repo;
use awm_db::rows::{FlakyTestsRow, TaskChecksRow};
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::ActivityType;
use awm_shared::model_b::{FlakyTest, ReportCheckInput, RetriedPass, TaskCheck};
use awm_shared::model_d::ServerEvent;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::sync::Arc;

/// How many checks the task detail carries (newest first).
pub const TASK_DETAIL_CHECKS_LIMIT: i64 = 20;
/// Default / max page of `list_flaky`.
pub const FLAKY_LIST_DEFAULT: i64 = 50;
pub const FLAKY_LIST_MAX: i64 = 200;

#[derive(Debug, Clone, PartialEq)]
pub struct ReportCheckResult {
    pub check: TaskCheck,
    /// The flaky_tests rows this report touched (one per distinct retried pass), after the update.
    pub flaky: Vec<FlakyTest>,
}

#[derive(Clone)]
pub struct ChecksService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
    projects: Arc<ProjectsService>,
}

impl Service for ChecksService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            projects: svc.get::<ProjectsService>(),
        }
    }
}

macro_rules! enum_str {
    ($v:expr) => {
        serde_json::to_value($v)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default()
    };
}

macro_rules! from_str {
    ($s:expr) => {
        serde_json::from_value(Value::String($s.to_string()))
            .map_err(|e| AwmError::Internal(e.to_string()))?
    };
}

macro_rules! from_json {
    ($s:expr) => {
        serde_json::from_str($s).map_err(|e| AwmError::Internal(e.to_string()))?
    };
}

macro_rules! to_json {
    ($v:expr) => {
        serde_json::to_string($v).map_err(|e| AwmError::Internal(e.to_string()))?
    };
}

fn to_check(r: TaskChecksRow) -> Result<TaskCheck, AwmError> {
    Ok(TaskCheck {
        id: r.id,
        task_id: r.task_id,
        subtask_id: r.subtask_id,
        agent_id: r.agent_id,
        kind: from_str!(&r.kind),
        status: from_str!(&r.status),
        command: r.command,
        duration_ms: r.duration_ms,
        total: r.total,
        failures: from_json!(&r.failures),
        retried_pass: from_json!(&r.retried_pass),
        created_at: r.created_at,
    })
}

fn to_flaky(r: FlakyTestsRow) -> Result<FlakyTest, AwmError> {
    Ok(FlakyTest {
        id: r.id,
        project_id: r.project_id,
        file: r.file,
        name: r.name,
        count: r.count,
        first_seen: r.first_seen,
        last_seen: r.last_seen,
        task_ids: from_json!(&r.task_ids),
    })
}

/// STAND-IN (task-queries): `mustGetLiveTaskRef`; the project id of the live task.
pub(super) async fn must_get_live_task_ref(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> Result<String, AwmError> {
    match repo::task_ref(conn, task_id).await? {
        None => Err(AwmError::not_found("Task", task_id, None)),
        Some((_, Some(_))) => Err(AwmError::not_found(
            "Task",
            task_id,
            Some(DELETED_TASK_HINT),
        )),
        Some((project_id, None)) => Ok(project_id),
    }
}

/// STAND-IN (task-queries): `assertLiveSubtaskOf`.
async fn assert_live_subtask_of(
    conn: &mut SqliteConnection,
    task_id: &str,
    subtask_id: &str,
) -> Result<(), AwmError> {
    match repo::subtask_ref(conn, subtask_id).await? {
        Some((t, _)) if t != task_id => Err(AwmError::not_found("Subtask", subtask_id, None)),
        None => Err(AwmError::not_found("Subtask", subtask_id, None)),
        Some((_, Some(_))) => Err(AwmError::not_found(
            "Subtask",
            subtask_id,
            Some(DELETED_SUBTASK_HINT),
        )),
        Some((_, None)) => Ok(()),
    }
}

/// The task's checks, newest first (at most `limit`).
pub async fn checks_of(
    conn: &mut SqliteConnection,
    task_id: &str,
    limit: Option<i64>,
) -> Result<Vec<TaskCheck>, AwmError> {
    repo::checks_of(conn, task_id, limit)
        .await?
        .into_iter()
        .map(to_check)
        .collect()
}

/// The status of the task's newest check of `kind` (`test` / `lint` / `typecheck` / `check`); `None` when none was
/// reported.
pub async fn latest_check_status(
    conn: &mut SqliteConnection,
    task_id: &str,
    kind: &str,
) -> Result<Option<String>, AwmError> {
    Ok(repo::latest_check_status(conn, task_id, kind).await?)
}

/// `TESTS_GREEN_DOD_RE` (`/typecheck.*tests?.*green|tests?.*typecheck.*green/i`; `.` stops at a line break): the text
/// of the Definition-of-Done item a green test + typecheck run confirms ("Typecheck and related tests green", ...).
pub fn is_tests_green_item(text: &str) -> bool {
    let after = |s: &str, words: &[&str]| -> bool {
        let mut rest = s;
        for w in words {
            match rest.find(w) {
                Some(i) => rest = &rest[i + w.len()..],
                None => return false,
            }
        }
        true
    };
    text.to_lowercase()
        .split(['\n', '\r', '\u{2028}', '\u{2029}'])
        .any(|line| {
            after(line, &["typecheck", "test", "green"])
                || after(line, &["test", "typecheck", "green"])
        })
}

/// DoD item ids the reported checks confirm on their own: the `(id, text)` items matching TESTS_GREEN_DOD_RE, when the
/// task's newest `test` check AND newest `typecheck` check both exist and passed. Empty otherwise (never on a missing
/// or failed check).
pub async fn auto_confirmable_dod_ids(
    conn: &mut SqliteConnection,
    task_id: &str,
    items: &[(String, String)],
) -> Result<Vec<String>, AwmError> {
    let matching: Vec<String> = items
        .iter()
        .filter(|(_, t)| is_tests_green_item(t))
        .map(|(id, _)| id.clone())
        .collect();
    if matching.is_empty() {
        return Ok(Vec::new());
    }
    for kind in ["test", "typecheck"] {
        if latest_check_status(conn, task_id, kind).await?.as_deref() != Some("passed") {
            return Ok(Vec::new());
        }
    }
    Ok(matching)
}

/// Distinct retried passes (same file + name once).
fn distinct_passes(passes: &[RetriedPass]) -> Vec<&RetriedPass> {
    let mut seen = HashSet::new();
    passes
        .iter()
        .filter(|p| seen.insert((p.file.as_str(), p.name.as_str())))
        .collect()
}

impl ChecksService {
    /// Stores the check (NotFound for an unknown / deleted task or a `subtask_id` that is not a live subtask of it;
    /// nothing written), upserts every distinct retried pass into flaky_tests (count + 1, lastSeen now, taskId appended
    /// once), records `task.check_reported` and emits `task.changed`, all in one transaction.
    pub async fn report(
        &self,
        task_id: &str,
        input: ReportCheckInput,
        actor: &Actor,
    ) -> Result<ReportCheckResult, AwmError> {
        let (this, task_id_c, actor_c) = (self.clone(), task_id.to_string(), actor.clone());
        let result = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move { this.report_in(tx, &task_id_c, input, &actor_c).await })
            })
            .await?;
        // A replayed hook write must not make its agent look live.
        if let Some(id) = &actor.agent_id
            && !actor.replayed
        {
            self.agents.touch(id).await?;
        }
        Ok(result)
    }

    async fn report_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        input: ReportCheckInput,
        actor: &Actor,
    ) -> Result<ReportCheckResult, AwmError> {
        let project_id = must_get_live_task_ref(tx.conn(), task_id).await?;
        if let Some(sid) = input.subtask_id.as_deref().filter(|s| !s.is_empty()) {
            assert_live_subtask_of(tx.conn(), task_id, sid).await?;
        }
        let ts = now();
        let agent_id = match &actor.agent_id {
            Some(id) if repo::agent_exists(tx.conn(), id).await? => Some(id.clone()),
            _ => None,
        };
        let row = TaskChecksRow {
            id: new_id(),
            task_id: task_id.to_string(),
            subtask_id: input.subtask_id.clone(),
            agent_id,
            kind: enum_str!(input.kind),
            status: enum_str!(input.status),
            command: input.command.clone(),
            duration_ms: input.duration_ms,
            total: input.total,
            failures: to_json!(&input.failures),
            retried_pass: to_json!(&input.retried_pass),
            created_at: ts.clone(),
        };
        repo::insert_check(tx.conn(), &row).await?;
        let check = to_check(row)?;

        let mut flaky = Vec::new();
        for p in distinct_passes(&input.retried_pass) {
            let existing = repo::find_flaky(tx.conn(), &project_id, &p.file, &p.name).await?;
            let row = match existing {
                None => {
                    let r = FlakyTestsRow {
                        id: new_id(),
                        project_id: project_id.clone(),
                        file: p.file.clone(),
                        name: p.name.clone(),
                        count: 1,
                        first_seen: ts.clone(),
                        last_seen: ts.clone(),
                        task_ids: to_json!(&[task_id]),
                    };
                    repo::insert_flaky(tx.conn(), &r).await?;
                    r
                }
                Some(mut r) => {
                    let mut ids: Vec<String> = from_json!(&r.task_ids);
                    if !ids.iter().any(|i| i == task_id) {
                        ids.push(task_id.to_string());
                    }
                    r.count += 1;
                    r.last_seen = ts.clone();
                    r.task_ids = to_json!(&ids);
                    repo::update_flaky(tx.conn(), &r.id, r.count, &r.last_seen, &r.task_ids)
                        .await?;
                    r
                }
            };
            flaky.push(to_flaky(row)?);
        }

        let mut payload: Map<String, Value> = Map::new();
        payload.insert("checkId".into(), json!(check.id));
        payload.insert("kind".into(), json!(enum_str!(check.kind)));
        payload.insert("status".into(), json!(enum_str!(check.status)));
        payload.insert("failures".into(), json!(check.failures.len()));
        payload.insert("retriedPass".into(), json!(check.retried_pass.len()));
        if let Some(sid) = &check.subtask_id {
            payload.insert("subtaskId".into(), json!(sid));
        }
        self.activity
            .record(
                tx,
                RecordActivityInput {
                    task_id: Some(task_id.to_string()),
                    subtask_id: check.subtask_id.clone(),
                    agent_id: actor.agent_id.clone(),
                    ..RecordActivityInput::new(
                        project_id.clone(),
                        ActivityType::TaskCheckReported,
                        payload,
                    )
                },
                Default::default(),
            )
            .await?;
        emit_task_changed(tx, &project_id, task_id, None, None).await?;
        Ok(ReportCheckResult { check, flaky })
    }

    /// The live task's checks, newest first (NotFound for an unknown / deleted task).
    pub async fn list(&self, task_id: &str) -> Result<Vec<TaskCheck>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_live_task_ref(&mut c, task_id).await?;
        checks_of(&mut c, task_id, None).await
    }

    /// The project's flaky tests, most retried first (then most recently seen); NotFound for an unknown project.
    /// `limit` defaults to `FLAKY_LIST_DEFAULT` and is clamped to `1..=FLAKY_LIST_MAX`.
    pub async fn list_flaky(
        &self,
        project_id: &str,
        limit: Option<i64>,
    ) -> Result<Vec<FlakyTest>, AwmError> {
        self.projects.must_get(project_id).await?;
        let limit = limit.unwrap_or(FLAKY_LIST_DEFAULT).clamp(1, FLAKY_LIST_MAX);
        let mut c = self.ctx.db.pool().acquire().await?;
        repo::list_flaky(&mut c, project_id, limit)
            .await?
            .into_iter()
            .map(to_flaky)
            .collect()
    }
}

#[cfg(test)]
mod tests;
