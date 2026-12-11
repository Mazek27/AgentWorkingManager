//! Port of `services/handoff-feedback.ts`: the caller's rating of the latest handoff of a task (CONTRACT "Handoff
//! feedback"): one row per (task, handoff `createdAt`, rater), so a new handoff starts unrated and an old rating
//! stays in the aggregate. No activity row; `task.changed` refreshes the task page and the metrics.

use super::container::{Service, Services};
use super::context::ServiceContext;
use super::request_user::current_user;
use super::task_events::emit_task_changed;
use crate::errors::{AwmError, DELETED_TASK_HINT};
use crate::util::{new_id, now};
use awm_db::repo::handoff_feedback as repo;
use awm_db::rows::HandoffFeedbackRow;
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_b::{
    HandoffFeedback, HandoffFeedbackKind, HandoffFeedbackReason, HandoffFeedbackStats,
    HandoffReasonCount, SetHandoffFeedbackInput, TaskSummary,
};
use serde_json::Value;
use std::collections::BTreeMap;

fn parse_kind(s: &str) -> Option<HandoffFeedbackKind> {
    serde_json::from_value(Value::String(s.to_string())).ok()
}

fn parse_reason(s: &str) -> Option<HandoffFeedbackReason> {
    serde_json::from_value(Value::String(s.to_string())).ok()
}

fn to_feedback(r: HandoffFeedbackRow) -> HandoffFeedback {
    HandoffFeedback {
        task_id: r.task_id,
        handoff_created_at: r.handoff_created_at,
        // the column only ever holds 'up' / 'down'
        kind: parse_kind(&r.kind).unwrap_or(HandoffFeedbackKind::Up),
        reason: r.reason.as_deref().and_then(parse_reason),
        comment: r.comment,
        user_id: r.user_id,
        created_at: r.created_at,
        updated_at: r.updated_at,
    }
}

// STAND-IN (AWM-727): `summaryOf` of task-queries (parseSummary: corrupt JSON is `None`, never an error).
async fn summary_of(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> Result<Option<TaskSummary>, AwmError> {
    let raw = repo::raw_summary(conn, task_id).await?.flatten();
    Ok(raw.and_then(|r| serde_json::from_str(&r).ok()))
}

// STAND-IN (AWM-727): `mustGetLiveTaskRef` of task-queries; returns the project id.
async fn live_task_project(conn: &mut SqliteConnection, task_id: &str) -> Result<String, AwmError> {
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

/// The rater's rating of the task's latest handoff; `None` without a handoff or a rating.
pub async fn current_handoff_feedback(
    conn: &mut SqliteConnection,
    task_id: &str,
    user_id: Option<&str>,
) -> Result<Option<HandoffFeedback>, AwmError> {
    let Some(summary) = summary_of(conn, task_id).await? else {
        return Ok(None);
    };
    let row = repo::find(conn, task_id, &summary.created_at, user_id).await?;
    Ok(row.map(to_feedback))
}

/// Aggregate of the ratings updated in `[from_iso, to_iso]` on live tasks of the project
/// (`ProjectMetrics.handoffFeedback`).
pub async fn handoff_feedback_stats(
    conn: &mut SqliteConnection,
    project_id: &str,
    from_iso: &str,
    to_iso: &str,
) -> Result<HandoffFeedbackStats, AwmError> {
    let (mut up, mut down) = (0, 0);
    let mut reasons: BTreeMap<String, i64> = BTreeMap::new();
    for (kind, reason) in repo::stats_rows(conn, project_id, from_iso, to_iso).await? {
        match kind.as_str() {
            "up" => up += 1,
            "down" => {
                down += 1;
                if let Some(r) = reason.filter(|r| parse_reason(r).is_some()) {
                    *reasons.entry(r).or_default() += 1;
                }
            }
            _ => {}
        }
    }
    let mut top_reasons: Vec<(String, i64)> = reasons.into_iter().collect();
    // count desc, then reason name (BTreeMap order is already by name; the sort is stable)
    top_reasons.sort_by_key(|a| std::cmp::Reverse(a.1));
    Ok(HandoffFeedbackStats {
        up,
        down,
        top_reasons: top_reasons
            .into_iter()
            .filter_map(|(r, count)| {
                Some(HandoffReasonCount {
                    reason: parse_reason(&r)?,
                    count,
                })
            })
            .collect(),
    })
}

fn rater_id() -> Option<String> {
    current_user().map(|u| u.id)
}

#[derive(Clone)]
pub struct HandoffFeedbackService {
    ctx: ServiceContext,
}

impl Service for HandoffFeedbackService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
        }
    }
}

impl HandoffFeedbackService {
    /// The caller's rating of the task's latest handoff; `None` without a handoff or a rating.
    pub async fn for_task(&self, task_id: &str) -> Result<Option<HandoffFeedback>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        current_handoff_feedback(&mut conn, task_id, rater_id().as_deref()).await
    }

    /// Sets (replaces) the caller's rating of the latest handoff; no handoff -> Conflict.
    pub async fn set(
        &self,
        task_id: &str,
        input: SetHandoffFeedbackInput,
    ) -> Result<HandoffFeedback, AwmError> {
        let task_id = task_id.to_string();
        let user_id = rater_id();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let project_id = live_task_project(tx.conn(), &task_id).await?;
                    let summary = summary_of(tx.conn(), &task_id).await?.ok_or_else(|| {
                        AwmError::Conflict("Task has no handoff to rate".to_string())
                    })?;
                    let down = input.kind == HandoffFeedbackKind::Down;
                    let text = |v: Option<String>| v.filter(|s| !s.is_empty());
                    let kind = if down { "down" } else { "up" };
                    let reason = if down {
                        input
                            .reason
                            .and_then(|r| serde_json::to_value(r).ok())
                            .and_then(|v| v.as_str().map(str::to_string))
                    } else {
                        None
                    };
                    let comment = if down { text(input.comment) } else { None };
                    let at = now();
                    let existing =
                        repo::find(tx.conn(), &task_id, &summary.created_at, user_id.as_deref())
                            .await?;
                    match existing {
                        Some(e) => {
                            repo::update(
                                tx.conn(),
                                &e.id,
                                kind,
                                reason.as_deref(),
                                comment.as_deref(),
                                &at,
                            )
                            .await?
                        }
                        None => {
                            let row = HandoffFeedbackRow {
                                id: new_id(),
                                task_id: task_id.clone(),
                                project_id: project_id.clone(),
                                handoff_created_at: summary.created_at.clone(),
                                kind: kind.to_string(),
                                reason,
                                comment,
                                user_id: user_id.clone(),
                                created_at: at.clone(),
                                updated_at: at,
                            };
                            repo::insert(tx.conn(), &row).await?
                        }
                    }
                    emit_task_changed(tx, &project_id, &task_id, None, None).await?;
                    Ok(
                        current_handoff_feedback(tx.conn(), &task_id, user_id.as_deref())
                            .await?
                            .expect("the rating was just written"),
                    )
                })
            })
            .await
    }

    /// Removes the caller's rating of the latest handoff (idempotent).
    pub async fn clear(&self, task_id: &str) -> Result<(), AwmError> {
        let task_id = task_id.to_string();
        let user_id = rater_id();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let project_id = live_task_project(tx.conn(), &task_id).await?;
                    let Some(summary) = summary_of(tx.conn(), &task_id).await? else {
                        return Ok(());
                    };
                    let removed =
                        repo::delete(tx.conn(), &task_id, &summary.created_at, user_id.as_deref())
                            .await?;
                    if removed > 0 {
                        emit_task_changed(tx, &project_id, &task_id, None, None).await?;
                    }
                    Ok(())
                })
            })
            .await
    }
}

#[cfg(test)]
mod tests;
