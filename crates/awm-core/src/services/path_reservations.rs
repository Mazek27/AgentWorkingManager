//! Advisory path reservations (`services/path-reservations.ts`; reserve_paths / release_paths): a task's agent
//! announces the paths or globs it will touch. An overlap with another open task's reservation is only a warning
//! (result entry, a note on both tasks, `task.path_conflict` activity); nothing blocks and no status changes. Rows
//! vanish when the task is done, released or trashed ([`PathReservationsService::clear_for_task`]), and with the task
//! (FK cascade). SQL lives in `awm_db::repo::path_reservations`.

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::note_entries::NoteEntriesService;
use super::task_events::emit_task_changed;
use crate::errors::{AwmError, DELETED_TASK_HINT};
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::path_reservations::{self as repo, OpenReservation};
use awm_db::rows::TaskPathReservationsRow;
use awm_db::sqlx::SqliteConnection;
use awm_shared::helpers::path_patterns::{normalize_path_pattern, path_patterns_overlap};
use awm_shared::model_a::ActivityType;
use awm_shared::model_d::{
    PathConflictWarning, PathReservation, ReleasePathsInput, ReservePathsInput, ReservePathsResult,
    ServerEvent,
};
use chrono::DateTime;
use serde_json::{Map, Value, json};
use std::sync::Arc;

#[derive(Clone)]
pub struct PathReservationsService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    note_entries: Arc<NoteEntriesService>,
}

impl Service for PathReservationsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            note_entries: svc.get::<NoteEntriesService>(),
        }
    }
}

fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

fn to_reservation(o: OpenReservation) -> PathReservation {
    PathReservation {
        id: o.row.id,
        task_id: o.row.task_id,
        task_key: o.task_key,
        project_id: o.row.project_id,
        agent_id: o.row.agent_id,
        pattern: o.row.pattern,
        created_at: o.row.created_at,
    }
}

/// `(project_id, status)` of a live task; NotFound (with the restore hint for a trashed one) otherwise.
async fn must_get_live_task(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> Result<(String, String), AwmError> {
    match repo::task_ref(conn, task_id).await? {
        None => Err(AwmError::not_found("Task", task_id, None)),
        Some((_, Some(_), _)) => Err(AwmError::not_found(
            "Task",
            task_id,
            Some(DELETED_TASK_HINT),
        )),
        Some((project_id, None, status)) => Ok((project_id, status)),
    }
}

/// Whole minutes, hours or days from `created_at` to `now` ("0m" for an unreadable stamp or clock skew).
fn age(created_at: &str, now: &str) -> String {
    let parse = |s: &str| DateTime::parse_from_rfc3339(s).ok();
    let min = match (parse(created_at), parse(now)) {
        (Some(a), Some(b)) => (b - a).num_minutes().max(0),
        _ => 0,
    };
    match min {
        0..=59 => format!("{min}m"),
        60..=1439 => format!("{}h", min / 60),
        _ => format!("{}d", min / 1440),
    }
}

fn dedupe(items: impl Iterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for p in items {
        if !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

impl PathReservationsService {
    fn input(
        project_id: &str,
        task_id: &str,
        actor: &Actor,
        kind: ActivityType,
        payload: Value,
    ) -> RecordActivityInput {
        let mut i = RecordActivityInput::new(project_id.to_string(), kind, obj(payload));
        i.task_id = Some(task_id.to_string());
        i.agent_id = actor.agent_id.clone();
        i
    }

    async fn record(
        &self,
        tx: &mut Tx<ServerEvent>,
        input: RecordActivityInput,
    ) -> Result<(), AwmError> {
        self.activity
            .record(tx, input, RecordActivityOptions::default())
            .await
            .map(|_| ())
    }

    async fn note_on(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        project_id: &str,
        text: &str,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let entry = self
            .note_entries
            .add(tx, task_id, text, None, actor, None)
            .await?;
        let payload = json!({"text": text, "subtaskId": null, "entryId": entry.id});
        let input = Self::input(project_id, task_id, actor, ActivityType::NoteAdded, payload);
        self.record(tx, input).await?;
        emit_task_changed(tx, project_id, task_id, None, None).await
    }

    /// Reservations of a live task (empty once it is done). NotFound for an unknown or trashed task.
    pub async fn list_for_task(&self, task_id: &str) -> Result<Vec<PathReservation>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let (project_id, _) = must_get_live_task(&mut c, task_id).await?;
        Ok(repo::open_rows(&mut c, &project_id, None)
            .await?
            .into_iter()
            .filter(|o| o.row.task_id == task_id)
            .map(to_reservation)
            .collect())
    }

    /// Reservations of every open task of the project (`exclude_task_id` leaves one task out).
    pub async fn list_for_project(
        &self,
        project_id: &str,
        exclude_task_id: Option<&str>,
    ) -> Result<Vec<PathReservation>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(repo::open_rows(&mut c, project_id, exclude_task_id)
            .await?
            .into_iter()
            .map(to_reservation)
            .collect())
    }

    /// Adds the patterns (normalised, idempotent per task+pattern) and checks them against the reservations of the
    /// project's other open tasks that have a live assignee or are `in_review`. Overlaps never fail: each yields a warning, a note on both tasks and
    /// `task.path_conflict`. A done task -> Conflict.
    pub async fn reserve(
        &self,
        task_id: &str,
        input: ReservePathsInput,
        actor: &Actor,
    ) -> Result<ReservePathsResult, AwmError> {
        let (this, task_id, actor) = (self.clone(), task_id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move { this.reserve_in(tx, &task_id, input, &actor).await })
            })
            .await
    }

    async fn reserve_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        input: ReservePathsInput,
        actor: &Actor,
    ) -> Result<ReservePathsResult, AwmError> {
        let (project_id, status) = must_get_live_task(tx.conn(), task_id).await?;
        if status == "done" {
            return Err(AwmError::Conflict("Task is done".into()));
        }
        let patterns = dedupe(
            input
                .paths
                .iter()
                .map(|p| normalize_path_pattern(p))
                .filter(|p| !p.is_empty()),
        );
        let existing: Vec<String> = repo::rows_of_task(tx.conn(), task_id)
            .await?
            .into_iter()
            .map(|r| r.pattern)
            .collect();
        let fresh: Vec<String> = patterns
            .iter()
            .filter(|p| !existing.contains(p))
            .cloned()
            .collect();
        let ts = now();
        for pattern in &fresh {
            let row = TaskPathReservationsRow {
                id: new_id(),
                task_id: task_id.to_string(),
                project_id: project_id.clone(),
                agent_id: actor.agent_id.clone(),
                pattern: pattern.clone(),
                created_at: ts.clone(),
            };
            repo::insert(tx.conn(), &row).await?;
        }
        if !fresh.is_empty() {
            let i = Self::input(
                &project_id,
                task_id,
                actor,
                ActivityType::TaskPathsReserved,
                json!({"patterns": fresh}),
            );
            self.record(tx, i).await?;
            emit_task_changed(tx, &project_id, task_id, None, None).await?;
        }

        let key = repo::task_key(tx.conn(), task_id).await?;
        let others = repo::open_rows(tx.conn(), &project_id, Some(task_id)).await?;
        let mut warnings: Vec<PathConflictWarning> = Vec::new();
        for pattern in &patterns {
            // Abandoned tasks stay listed but do not warn.
            for o in others.iter().filter(|o| o.live) {
                let other_pattern = &o.row.pattern;
                if !path_patterns_overlap(pattern, other_pattern) {
                    continue;
                }
                let other_task_id = &o.row.task_id;
                let other_label = o.task_key.as_deref().unwrap_or(other_task_id);
                let suffix = if other_pattern == pattern {
                    String::new()
                } else {
                    format!(" ({other_pattern})")
                };
                let held = others
                    .iter()
                    .filter(|x| x.row.task_id == *other_task_id)
                    .count();
                let s = if held == 1 { "" } else { "s" };
                let message = format!(
                    "path {pattern} reserved by {other_label}{suffix} [{held} path{s}, {} old]",
                    age(&o.row.created_at, &ts)
                );
                warnings.push(PathConflictWarning {
                    pattern: pattern.clone(),
                    other_task_id: other_task_id.clone(),
                    other_task_key: o.task_key.clone(),
                    other_pattern: other_pattern.clone(),
                    message: message.clone(),
                });
                // Notes and activity only for a pattern that is new to this task: a repeated call stays quiet.
                if !fresh.contains(pattern) {
                    continue;
                }
                self.note_on(tx, task_id, &project_id, &format!("warn: {message}"), actor)
                    .await?;
                let mine = key.as_deref().unwrap_or(task_id);
                let text =
                    format!("warn: path {other_pattern} overlaps {pattern} reserved by {mine}");
                self.note_on(tx, other_task_id, &project_id, &text, actor)
                    .await?;
                let i = Self::input(
                    &project_id,
                    task_id,
                    actor,
                    ActivityType::TaskPathConflict,
                    json!({"pattern": pattern, "otherTaskId": other_task_id,
                           "otherTaskKey": o.task_key, "otherPattern": other_pattern}),
                );
                self.record(tx, i).await?;
            }
        }
        let reservations = repo::open_rows(tx.conn(), &project_id, None)
            .await?
            .into_iter()
            .filter(|o| o.row.task_id == task_id)
            .map(to_reservation)
            .collect();
        Ok(ReservePathsResult {
            reservations,
            warnings,
        })
    }

    /// Deletes the given patterns (all when omitted) of the task; returns how many went.
    pub async fn release(
        &self,
        task_id: &str,
        input: ReleasePathsInput,
        actor: &Actor,
    ) -> Result<usize, AwmError> {
        let (this, task_id, actor) = (self.clone(), task_id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let (project_id, _) = must_get_live_task(tx.conn(), &task_id).await?;
                    let wanted = input
                        .paths
                        .as_ref()
                        .map(|ps| dedupe(ps.iter().map(|p| normalize_path_pattern(p))));
                    let mut released = Vec::new();
                    for r in repo::rows_of_task(tx.conn(), &task_id).await? {
                        if wanted.as_ref().is_none_or(|w| w.contains(&r.pattern)) {
                            repo::delete_by_id(tx.conn(), &r.id).await?;
                            released.push(r.pattern);
                        }
                    }
                    if !released.is_empty() {
                        let i = Self::input(
                            &project_id,
                            &task_id,
                            &actor,
                            ActivityType::TaskPathsReleased,
                            json!({"patterns": released}),
                        );
                        this.record(tx, i).await?;
                        emit_task_changed(tx, &project_id, &task_id, None, None).await?;
                    }
                    Ok(released.len())
                })
            })
            .await
    }

    /// Drops every reservation of a task that is done, released, unassigned or trashed (`reason`: `task_done`,
    /// `task_released`, `task_unassigned` or `task_deleted`); call inside the caller's transaction. Records `task.paths_released`, emits nothing.
    pub async fn clear_for_task(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        project_id: &str,
        reason: &str,
        actor: &Actor,
    ) -> Result<usize, AwmError> {
        let rows = repo::rows_of_task(tx.conn(), task_id).await?;
        if rows.is_empty() {
            return Ok(0);
        }
        let mut patterns = Vec::new();
        for r in rows {
            repo::delete_by_id(tx.conn(), &r.id).await?;
            patterns.push(r.pattern);
        }
        let i = Self::input(
            project_id,
            task_id,
            actor,
            ActivityType::TaskPathsReleased,
            json!({"patterns": patterns, "reason": reason}),
        );
        self.record(tx, i).await?;
        Ok(patterns.len())
    }
}

#[cfg(test)]
mod tests;
