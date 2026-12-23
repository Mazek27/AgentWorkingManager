//! Port of `packages/server/src/services/overview.ts`: the cross-project attention list (CONTRACT "Global overview").
//! A pure read: no activity, no events. SQL in `awm_db::repo::overview`.
//!
//! Differences from Node: the at-risk milestones are read after the read transaction ends (Node: inside it), because
//! `MilestonesService::at_risk` opens its own connection; agents are `awm_shared` `Agent`s (no `secretHash`).

use super::container::{Service, Services};
use super::context::ServiceContext;
use super::milestones::MilestonesService;
use super::task_queries::{TaskListItems, query_task_list};
use super::throughput::{compute_daily_throughput, compute_throughput, throughput_span_start};
use crate::errors::AwmError;
use crate::services::access::VisibleProjects;
use awm_db::repo::overview as repo;
use awm_db::repo::task_fields::{Bind, SqlFrag};
use awm_db::rows::AgentsRow;
use awm_db::sqlx::Acquire;
use awm_shared::model_a::{Agent, Status, TaskAgentRef};
use awm_shared::model_c::{
    METRICS_THROUGHPUT_WEEKS_DEFAULT, OVERVIEW_GROUPS, OVERVIEW_STATUSES, OVERVIEW_THROUGHPUT_DAYS,
    Overview, OverviewAgent, OverviewCounts, OverviewGroup, OverviewSummary, OverviewSummaryTask,
    OverviewTask,
};
use awm_shared::model_d::AGENT_LIVE_WINDOW_MS;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

#[derive(Clone)]
pub struct OverviewService {
    ctx: ServiceContext,
    milestones: Arc<MilestonesService>,
}

impl Service for OverviewService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            milestones: svc.get::<MilestonesService>(),
        }
    }
}

fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        .unwrap_or_default()
}

fn status_str(s: Status) -> String {
    serde_json::to_value(s)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

/// `overviewGroupOf`: `needs_input` with open questions, else the status when it is an overview status.
pub fn overview_group_of(status: Status, open_questions: i64) -> Option<OverviewGroup> {
    if open_questions > 0 {
        return Some(OverviewGroup::NeedsInput);
    }
    match status_str(status).as_str() {
        "in_review" => Some(OverviewGroup::InReview),
        "blocked" => Some(OverviewGroup::Blocked),
        "in_progress" => Some(OverviewGroup::InProgress),
        _ => None,
    }
}

fn group_name(g: OverviewGroup) -> &'static str {
    match g {
        OverviewGroup::NeedsInput => "needs_input",
        OverviewGroup::InReview => "in_review",
        OverviewGroup::Blocked => "blocked",
        OverviewGroup::InProgress => "in_progress",
    }
}

fn rank(t: &OverviewTask) -> usize {
    let g = overview_group_of(t.task.status, t.task.open_questions)
        .unwrap_or(OverviewGroup::InProgress);
    OVERVIEW_GROUPS
        .iter()
        .position(|n| *n == group_name(g))
        .unwrap_or(0)
}

/// Whether a task goes into the `view=summary` `tasks`: unassigned `blocked` tasks without an open question are left
/// out (`counts` still count them).
pub fn in_overview_summary(t: &OverviewTask) -> bool {
    t.task.open_questions > 0
        || status_str(t.task.status) != "blocked"
        || t.task.orphaned
        || t.task.assigned_agent_id.is_some()
}

/// `view=summary`: project the full overview to the slim payload; pure. `claimed` = `OverviewService::claimed_at`.
pub fn summarize_overview(o: &Overview, claimed: &HashMap<String, String>) -> OverviewSummary {
    let mut counts = OverviewCounts {
        needs_input: 0,
        in_review: 0,
        blocked: 0,
        in_progress: 0,
    };
    for t in &o.tasks {
        match overview_group_of(t.task.status, t.task.open_questions) {
            Some(OverviewGroup::NeedsInput) => counts.needs_input += 1,
            Some(OverviewGroup::InReview) => counts.in_review += 1,
            Some(OverviewGroup::Blocked) => counts.blocked += 1,
            Some(OverviewGroup::InProgress) => counts.in_progress += 1,
            None => {}
        }
    }
    OverviewSummary {
        at_risk_milestones: o.at_risk_milestones.clone(),
        agents: o.agents.clone(),
        counts,
        tasks: o
            .tasks
            .iter()
            .filter(|t| in_overview_summary(t))
            .map(|t| OverviewSummaryTask {
                id: t.task.id.clone(),
                key: t.task.key.clone().map(Some),
                project_id: t.task.project_id.clone(),
                project_name: t.project_name.clone(),
                title: t.task.title.clone(),
                status: t.task.status,
                assigned_agent_id: t.task.assigned_agent_id.clone(),
                assigned_agent: t.task.assigned_agent.as_ref().map(|a| TaskAgentRef {
                    id: a.id.clone(),
                    name: a.name.clone(),
                    last_seen_at: a.last_seen_at.clone(),
                    stale_at: a.stale_at.clone(),
                }),
                open_questions: t.task.open_questions.max(0) as u64,
                orphaned: t.task.orphaned,
                updated_at: t.task.updated_at.clone(),
                claimed_at: t
                    .task
                    .assigned_agent_id
                    .as_ref()
                    .and_then(|_| claimed.get(&t.task.id).cloned()),
                subtask_counts: t.task.subtask_counts,
            })
            .collect(),
    }
}

fn to_agent(r: AgentsRow) -> Agent {
    Agent {
        id: r.id,
        name: r.name,
        project_id: r.project_id,
        session_label: r.session_label,
        role: r
            .role
            .and_then(|s| serde_json::from_value(Value::String(s)).ok()),
        description: r.description,
        registered_at: r.registered_at,
        last_seen_at: r.last_seen_at,
        stale_at: r.stale_at,
        removed_at: r.removed_at,
        paused_at: r.paused_at,
        pause_reason: r.pause_reason,
        paused_by: r.paused_by,
        stop_requested_at: r.stop_requested_at,
        stop_reason: r.stop_reason,
        parent_agent_id: r.parent_agent_id,
    }
}

impl OverviewService {
    /// Task id -> time of its latest claim or assignment, for the assigned tasks of `o`.
    pub async fn claimed_at(&self, o: &Overview) -> Result<HashMap<String, String>, AwmError> {
        let ids: Vec<&str> = o
            .tasks
            .iter()
            .filter(|t| t.task.assigned_agent_id.is_some())
            .map(|t| t.task.id.as_str())
            .collect();
        let ids = serde_json::to_string(&ids).map_err(|e| AwmError::Internal(e.to_string()))?;
        let mut conn = self.ctx.db.pool().acquire().await?;
        Ok(repo::claimed_at(&mut conn, &ids)
            .await?
            .into_iter()
            .collect())
    }

    /// Cross-project attention list. `now_ms` defaults to the clock; `visible` limits it to the projects the caller
    /// sees, throughput included. `throughput` is an approximation of the Metrics replay (see overview.ts).
    pub async fn get(
        &self,
        now_ms: Option<i64>,
        visible: &VisibleProjects,
    ) -> Result<Overview, AwmError> {
        let now_ms = now_ms.unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
        let weeks = METRICS_THROUGHPUT_WEEKS_DEFAULT;
        let mut conn = self.ctx.db.pool().acquire().await?;
        // One read transaction, so agents and tasks come from the same snapshot.
        let mut tx = conn.begin().await?;

        let names: HashMap<String, String> =
            repo::project_names(&mut tx).await?.into_iter().collect();

        let question = "EXISTS (SELECT 1 FROM questions WHERE questions.task_id = tasks.id AND questions.status = 'open')";
        let marks = vec!["?"; OVERVIEW_STATUSES.len()].join(", ");
        let where_ = SqlFrag {
            sql: format!(
                "tasks.archived_at IS NULL AND tasks.deleted_at IS NULL AND (tasks.status IN ({marks}) OR {question})"
            ),
            binds: OVERVIEW_STATUSES
                .iter()
                .map(|s| Bind::Text((*s).to_string()))
                .collect(),
        };
        let list = match query_task_list(&mut tx, &where_, false, None).await? {
            TaskListItems::Full(v) => v,
            _ => Vec::new(),
        };
        let bad = |e: serde_json::Error| AwmError::Internal(e.to_string());
        let mut tasks: Vec<OverviewTask> = Vec::new();
        for t in list.iter().filter(|t| visible.is_visible(&t.project_id)) {
            let mut v = serde_json::to_value(t).map_err(bad)?;
            if let Some(o) = v.as_object_mut() {
                o.remove("description");
                o.insert(
                    "projectName".into(),
                    Value::String(names.get(&t.project_id).cloned().unwrap_or_default()),
                );
            }
            tasks.push(serde_json::from_value(v).map_err(bad)?);
        }
        tasks.sort_by(|a, b| {
            rank(a)
                .cmp(&rank(b))
                .then_with(|| b.task.updated_at.cmp(&a.task.updated_at))
                .then_with(|| a.task.id.cmp(&b.task.id))
        });

        let cutoff = iso(now_ms - AGENT_LIVE_WINDOW_MS as i64);
        let mut seen = HashSet::new();
        let assignees: Vec<String> = tasks
            .iter()
            .filter_map(|t| t.task.assigned_agent_id.clone())
            .filter(|id| seen.insert(id.clone()))
            .collect();
        let agents: Vec<OverviewAgent> = repo::agents(&mut tx, &cutoff, &assignees)
            .await?
            .into_iter()
            .filter(|a| visible.is_visible(&a.project_id))
            .map(|a| OverviewAgent {
                project_name: names.get(&a.project_id).cloned().unwrap_or_default(),
                agent: to_agent(a),
            })
            .collect();

        let span_cutoff = iso(throughput_span_start(weeks, now_ms));
        let created: Vec<String> = repo::created_since(&mut tx, &span_cutoff)
            .await?
            .into_iter()
            .filter(|(_, p)| visible.is_visible(p))
            .map(|(at, _)| at)
            .collect();
        let completed: Vec<String> = repo::completed_since(&mut tx, &span_cutoff)
            .await?
            .into_iter()
            .filter(|(_, p)| visible.is_visible(p))
            .map(|(at, _)| at)
            .collect();
        drop(tx);
        drop(conn);

        let throughput = compute_throughput(&created, &completed, weeks as usize, now_ms);
        let throughput_daily =
            compute_daily_throughput(&completed, OVERVIEW_THROUGHPUT_DAYS, now_ms);
        let at_risk_milestones = self
            .milestones
            .at_risk(&names, Some(now_ms))
            .await?
            .into_iter()
            .filter(|m| visible.is_visible(&m.project_id))
            .collect();
        Ok(Overview {
            at_risk_milestones,
            agents,
            tasks,
            throughput,
            throughput_daily: Some(throughput_daily),
        })
    }
}

#[cfg(test)]
mod tests;
