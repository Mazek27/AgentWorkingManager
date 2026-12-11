//! Port of `packages/server/src/services/trash.ts`: hard delete of soft-deleted rows (CONTRACT "Soft delete",
//! `awm purge`). The only path that removes tasks or subtasks for good; not exposed over REST or MCP.

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::container::{Service, Services};
use super::context::ServiceContext;
use super::projects::ProjectsService;
use crate::errors::AwmError;
use crate::util::iso;
use awm_db::repo::trash as repo;
use awm_shared::model_a::ActivityType;
use awm_shared::model_d::{ServerEvent, ServerEventType};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;

/// Ids per `IN (...)` list of the purge (well below SQLite's bound-parameter limit).
pub const PURGE_CHUNK: usize = 500;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Default)]
pub struct PurgeOptions {
    /// Only rows deleted at least this many days ago; `None` = every deleted row (`--all`).
    pub older_than_days: Option<i64>,
    /// Limit to one project (NotFound when unknown).
    pub project_id: Option<String>,
    /// Count only; nothing is written.
    pub dry_run: bool,
    /// Clock for tests (ms since the epoch); default the system clock.
    pub now_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PurgeProjectResult {
    pub project_id: String,
    pub project_name: String,
    /// Deleted tasks removed.
    pub tasks: i64,
    /// Subtasks removed: deleted subtasks of live tasks plus every subtask of the removed tasks.
    pub subtasks: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PurgeResult {
    pub dry_run: bool,
    /// Affected projects by name; empty when the trash had nothing old enough.
    pub projects: Vec<PurgeProjectResult>,
}

impl PurgeResult {
    /// The JSON of the CLI / Node result: `{dryRun, projects: [{projectId, projectName, tasks, subtasks}]}`.
    pub fn to_json(&self) -> Value {
        json!({
            "dryRun": self.dry_run,
            "projects": self.projects.iter().map(|p| json!({
                "projectId": p.project_id, "projectName": p.project_name, "tasks": p.tasks, "subtasks": p.subtasks,
            })).collect::<Vec<_>>(),
        })
    }
}

#[derive(Clone)]
pub struct TrashService {
    ctx: ServiceContext,
    activity: Arc<super::activity::ActivityService>,
    projects: Arc<ProjectsService>,
}

impl Service for TrashService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            projects: svc.get::<ProjectsService>(),
        }
    }
}

/// What a purge found: per project `(tasks, subtasks)` plus the ids to delete.
struct Found {
    per_project: Vec<(String, i64, i64)>,
    task_ids: Vec<String>,
    subtask_ids: Vec<String>,
}

async fn collect(
    conn: &mut awm_db::sqlx::SqliteConnection,
    project_id: Option<&str>,
    cutoff: Option<&str>,
) -> Result<Found, AwmError> {
    let tasks = repo::trashed_tasks(conn, project_id, cutoff).await?;
    let subtasks = repo::trashed_subtasks(conn, project_id, cutoff).await?;
    // First-seen order of the projects; the result is sorted by name later.
    let mut per: Vec<(String, i64, i64)> = Vec::new();
    let mut bump = |project: &str, t: i64, s: i64| match per.iter_mut().find(|p| p.0 == project) {
        Some(p) => {
            p.1 += t;
            p.2 += s;
        }
        None => per.push((project.to_string(), t, s)),
    };
    for (_, p) in &tasks {
        bump(p, 1, 0);
    }
    for (_, p) in &subtasks {
        bump(p, 0, 1);
    }
    let task_ids: Vec<String> = tasks.into_iter().map(|t| t.0).collect();
    for ids in task_ids.chunks(PURGE_CHUNK) {
        for (p, n) in repo::subtask_counts(conn, ids).await? {
            bump(&p, 0, n);
        }
    }
    Ok(Found {
        per_project: per,
        task_ids,
        subtask_ids: subtasks.into_iter().map(|s| s.0).collect(),
    })
}

impl TrashService {
    /// Removes deleted tasks (with all their subtasks, questions, note versions and dependency edges, by FK
    /// cascade) and deleted subtasks of live tasks, whose `deletedAt` is at least `older_than_days` old (all with no
    /// age). Activity rows are kept but detached (`task_id` / `subtask_id` set to NULL). Records one `trash.purged
    /// {tasks, subtasks, olderThanDays}` per affected project (no task, no agent) and emits `task.changed
    /// {projectId}` for it. One IMMEDIATE transaction; `dry_run` only counts.
    pub async fn purge(&self, opts: PurgeOptions) -> Result<PurgeResult, AwmError> {
        if let Some(p) = &opts.project_id {
            self.projects.must_get(p).await?;
        }
        let now_ms = opts
            .now_ms
            .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
        let cutoff = opts.older_than_days.map(|d| {
            let at =
                chrono::DateTime::from_timestamp_millis(now_ms - d * DAY_MS).unwrap_or_default();
            iso(at)
        });
        let dry_run = opts.dry_run;
        let projects = if dry_run {
            // shortcut: plain reads on one connection, not one read transaction; a concurrent write can skew the
            // counts of a dry run, which writes nothing anyway.
            let mut conn = self.ctx.db.pool().acquire().await?;
            let found = collect(&mut conn, opts.project_id.as_deref(), cutoff.as_deref()).await?;
            Self::summarize(&mut conn, found.per_project).await?
        } else {
            let this = self.clone();
            self.ctx
                .mutate(|tx| {
                    Box::pin(async move {
                        let found =
                            collect(tx.conn(), opts.project_id.as_deref(), cutoff.as_deref())
                                .await?;
                        for ids in found.task_ids.chunks(PURGE_CHUNK) {
                            repo::detach_activity_of_tasks(tx.conn(), ids).await?;
                        }
                        for ids in found.subtask_ids.chunks(PURGE_CHUNK) {
                            repo::detach_activity_of_subtasks(tx.conn(), ids).await?;
                        }
                        for ids in found.subtask_ids.chunks(PURGE_CHUNK) {
                            repo::delete_subtasks(tx.conn(), ids).await?;
                        }
                        for ids in found.task_ids.chunks(PURGE_CHUNK) {
                            repo::delete_tasks(tx.conn(), ids).await?;
                        }
                        for (project_id, tasks, subtasks) in &found.per_project {
                            let mut payload = Map::new();
                            payload.insert("tasks".into(), json!(tasks));
                            payload.insert("subtasks".into(), json!(subtasks));
                            payload.insert(
                                "olderThanDays".into(),
                                opts.older_than_days.map_or(Value::Null, Value::from),
                            );
                            this.activity
                                .record(
                                    tx,
                                    RecordActivityInput::new(
                                        project_id.clone(),
                                        ActivityType::TrashPurged,
                                        payload,
                                    ),
                                    RecordActivityOptions::default(),
                                )
                                .await?;
                            tx.emit(ServerEvent::new(
                                ServerEventType::TaskChanged,
                                project_id.clone(),
                            ));
                        }
                        Self::summarize(tx.conn(), found.per_project).await
                    })
                })
                .await?
        };
        Ok(PurgeResult { dry_run, projects })
    }

    /// Names the projects and sorts by name (JS `localeCompare` approximated by a case-insensitive compare).
    async fn summarize(
        conn: &mut awm_db::sqlx::SqliteConnection,
        per_project: Vec<(String, i64, i64)>,
    ) -> Result<Vec<PurgeProjectResult>, AwmError> {
        let names: HashMap<String, String> = repo::project_names(conn).await?.into_iter().collect();
        let mut out: Vec<PurgeProjectResult> = per_project
            .into_iter()
            .map(|(project_id, tasks, subtasks)| PurgeProjectResult {
                project_name: names
                    .get(&project_id)
                    .cloned()
                    .unwrap_or_else(|| project_id.clone()),
                project_id,
                tasks,
                subtasks,
            })
            .collect();
        out.sort_by_cached_key(|p| (p.project_name.to_lowercase(), p.project_name.clone()));
        Ok(out)
    }
}

#[cfg(test)]
mod tests;
