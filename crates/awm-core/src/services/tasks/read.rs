//! Reads of the tasks service: `get` / `must_get` (TaskDetail), `index`, `counts`, `trash`, `open_children`,
//! `list_open_refs`, `activity`.

use super::TasksService;
use super::standins::{self as si, task_ref};
use crate::errors::AwmError;
use crate::services::checks::{TASK_DETAIL_CHECKS_LIMIT, checks_of};
use crate::services::pr_status::{pr_sources_of, pr_statuses_of};
use awm_db::repo::tasks as repo;
use awm_db::repo::tasks::standins as sql;
use awm_shared::model_a::{Activity, Criterion, EffortTotals, Status, Subtask, TaskRef};
use awm_shared::model_b::{
    DeletedSubtask, ProjectCounts, StatusCounts, TASK_DETAIL_ACTIVITY_LIMIT, TaskDetail,
    TaskSummary, Trash, TrashCounts,
};
use awm_shared::model_c::{TaskActivityQuery, TaskIndex, TaskIndexCounts, TaskIndexEntry};
use std::collections::BTreeMap;

/// Options of `get`.
#[derive(Debug, Clone, Default)]
pub struct GetTaskOptions {
    /// Also return a trashed task (the UI's trash view).
    pub include_deleted: bool,
    /// Max `activity` entries (0..=TASK_DETAIL_ACTIVITY_LIMIT, the default); 0 skips it.
    pub activity_limit: Option<i64>,
}

/// Lightweight reference to an open task (MCP resource list); server-local.
#[derive(Debug, Clone, PartialEq)]
pub struct OpenTaskRef {
    pub id: String,
    pub title: String,
    pub status: Status,
    pub project_id: String,
    pub project_name: String,
}

/// `TaskDetail.effort` over the live subtasks; `None` when none is measured. STAND-IN (task_queries / model
/// prices): `costUsd` is always null (no price table yet).
fn effort_totals(subs: &[Subtask]) -> Option<EffortTotals> {
    let mut t = EffortTotals {
        seconds: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        measured: 0,
        with_tokens: 0,
        cost_usd: Some(None),
    };
    for e in subs.iter().filter_map(|s| s.effort.as_ref()) {
        t.measured += 1;
        t.seconds += e.input.seconds;
        let i = &e.input;
        if i.input_tokens.is_none() && i.output_tokens.is_none() && i.cache_read_tokens.is_none() {
            continue;
        }
        t.with_tokens += 1;
        t.input_tokens += i.input_tokens.unwrap_or(0);
        t.output_tokens += i.output_tokens.unwrap_or(0);
        t.cache_read_tokens += i.cache_read_tokens.unwrap_or(0);
    }
    (t.measured > 0).then_some(t)
}

impl TasksService {
    /// The task's detail; `None` when missing or trashed (unless `include_deleted`).
    pub async fn get(
        &self,
        id: &str,
        opts: GetTaskOptions,
    ) -> Result<Option<TaskDetail>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        let Some(row) = repo::get(&mut conn, id).await? else {
            return Ok(None);
        };
        if row.deleted_at.is_some() && !opts.include_deleted {
            return Ok(None);
        }
        let task = si::task_with_counts(&mut conn, &row).await?;
        let subtasks = repo::subtasks_of(&mut conn, id)
            .await?
            .into_iter()
            .map(si::to_subtask)
            .collect::<Result<Vec<_>, _>>()?;
        let criteria = repo::criteria_of(&mut conn, id)
            .await?
            .into_iter()
            .map(|c| Criterion {
                id: c.id,
                task_id: c.task_id,
                text: c.text,
                done: c.done,
                position: c.position,
                created_at: c.created_at,
                updated_at: c.updated_at,
            })
            .collect();
        let blocked_by_tasks = repo::prerequisites(&mut conn, id, false)
            .await?
            .into_iter()
            .map(task_ref)
            .collect::<Result<Vec<_>, _>>()?;
        let blocks = repo::dependents(&mut conn, id)
            .await?
            .into_iter()
            .map(task_ref)
            .collect::<Result<Vec<_>, _>>()?;
        let children = repo::children(&mut conn, id)
            .await?
            .into_iter()
            .map(task_ref)
            .collect::<Result<Vec<_>, _>>()?;
        let ancestors = si::ancestors_of(&mut conn, id).await?;
        let auto_resume_attempts = repo::auto_resume_attempts(&mut conn, id).await?;
        let checks = checks_of(&mut conn, id, Some(TASK_DETAIL_CHECKS_LIMIT)).await?;
        let prs: Vec<String> = parse_json!(&row.prs)?;
        let pr_sources = pr_sources_of(&mut conn, id, &prs).await?;
        let pr_statuses = pr_statuses_of(&mut conn, &prs).await?;
        let commit_shas: Vec<String> = parse_json!(&row.commits)?;
        let commit_meta =
            crate::services::commit_meta::commit_meta_of(&mut conn, &row.project_id, &commit_shas)
                .await?;
        drop(conn);
        let limit = opts.activity_limit.unwrap_or(TASK_DETAIL_ACTIVITY_LIMIT);
        let activity = if limit > 0 {
            self.activity.list_for_task(id, limit, None).await?
        } else {
            Vec::new()
        };
        let effort = effort_totals(&subtasks);
        Ok(Some(TaskDetail {
            notes: row.notes.clone(),
            // parseSummary: a corrupt stored value reads as null.
            summary: row
                .summary
                .as_deref()
                .and_then(|s| serde_json::from_str::<TaskSummary>(s).ok()),
            // STAND-IN (handoff_feedback): the current user's vote is not read yet.
            handoff_feedback: None,
            files: parse_json!(&row.files)?,
            commits: parse_json!(&row.commits)?,
            prs: parse_json!(&row.prs)?,
            // STAND-IN (AWM-728/734: relations, questions, note
            // entries, comments, documents, budget, actual time): empty until those services are ported.
            pr_sources,
            pr_statuses,
            commit_meta,
            subtasks,
            criteria,
            checks: Some(checks),
            activity,
            blocked_by_tasks,
            blocks,
            relations: Vec::new(),
            questions: Vec::new(),
            note_entries: Vec::new(),
            note_entries_total: 0,
            comments: Vec::new(),
            comments_total: 0,
            auto_resume_attempts: Some(auto_resume_attempts),
            documents: Vec::new(),
            effort,
            budget: None,
            actual_source: None,
            subtask_actual_minutes: BTreeMap::new(),
            ancestors,
            children,
            task,
        }))
    }

    /// Like `get`, but a missing task is NotFound (with the restore hint when it is trashed).
    pub async fn must_get(&self, id: &str, opts: GetTaskOptions) -> Result<TaskDetail, AwmError> {
        if let Some(d) = self.get(id, opts).await? {
            return Ok(d);
        }
        let mut conn = self.ctx.db.pool().acquire().await?;
        Err(Self::not_found(&mut conn, id).await?)
    }

    /// The task's activity (subtasks' included), newest first (`activity`). NotFound for an unknown task, and for a
    /// trashed one unless `include_deleted`.
    pub async fn activity(
        &self,
        id: &str,
        query: &TaskActivityQuery,
    ) -> Result<Vec<Activity>, AwmError> {
        {
            let mut conn = self.ctx.db.pool().acquire().await?;
            if query.include_deleted == Some(true) {
                if repo::deleted_at_of(&mut conn, id).await?.is_none() {
                    return Err(AwmError::not_found("Task", id, None));
                }
            } else {
                Self::must_get_task(&mut conn, id).await?;
            }
        }
        self.activity
            .list_for_task(id, query.limit, query.before.as_deref())
            .await
    }

    /// Ids, titles, statuses and counts of the project's live tasks (archived ones with `include_archived`).
    pub async fn index(
        &self,
        project_id: &str,
        include_archived: bool,
    ) -> Result<TaskIndex, AwmError> {
        self.projects.must_get(project_id).await?;
        let mut conn = self.ctx.db.pool().acquire().await?;
        let rows = repo::index_rows(&mut conn, project_id, include_archived).await?;
        let mut labels: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for (task_id, label_id) in
            repo::index_label_ids(&mut conn, project_id, include_archived).await?
        {
            labels.entry(task_id).or_default().push(label_id);
        }
        let mut counts = TaskIndexCounts {
            all: 0,
            todo: 0,
            in_progress: 0,
            in_review: 0,
            blocked: 0,
            done: 0,
            orphaned: 0,
            needs_input: 0,
            archived: 0,
        };
        let mut tasks = Vec::new();
        for (
            id,
            key,
            title,
            status,
            archived_at,
            priority,
            agent,
            parent,
            milestone,
            sprint,
            orphaned,
            needs,
        ) in rows
        {
            counts.all += 1;
            match status.as_str() {
                "todo" => counts.todo += 1,
                "in_progress" => counts.in_progress += 1,
                "in_review" => counts.in_review += 1,
                "blocked" => counts.blocked += 1,
                "done" => counts.done += 1,
                _ => {}
            }
            counts.orphaned += i64::from(orphaned);
            counts.needs_input += i64::from(needs);
            counts.archived += i64::from(archived_at.is_some());
            tasks.push(TaskIndexEntry {
                label_ids: labels.remove(&id).unwrap_or_default(),
                id,
                key: Some(key),
                title,
                status: parse_enum!(&status)?,
                archived_at,
                priority: parse_enum!(&priority)?,
                assigned_agent_id: agent,
                parent_id: parent,
                milestone_id: milestone,
                sprint_id: Some(sprint),
                // STAND-IN (task_fields): groupable field values are not read yet.
                fields: Some(BTreeMap::new()),
            });
        }
        Ok(TaskIndex { tasks, counts })
    }

    /// The task's live direct children that are not done, board order (`openChildren`); empty for an unknown task.
    pub async fn open_children(&self, task_id: &str) -> Result<Vec<TaskRef>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        repo::open_children(&mut conn, task_id)
            .await?
            .into_iter()
            .map(task_ref)
            .collect()
    }

    /// The project's trash: trashed tasks and trashed subtasks of live tasks, newest trashed first.
    pub async fn trash(&self, project_id: &str) -> Result<Trash, AwmError> {
        self.projects.must_get(project_id).await?;
        let mut conn = self.ctx.db.pool().acquire().await?;
        let mut tasks = Vec::new();
        for id in sql::deleted_task_ids(&mut conn, project_id).await? {
            if let Some(r) = repo::get(&mut conn, &id).await? {
                tasks.push(si::task_with_counts(&mut conn, &r).await?);
            }
        }
        let subtasks = sql::deleted_subtasks(&mut conn, project_id)
            .await?
            .into_iter()
            .map(|(s, task_title)| {
                Ok(DeletedSubtask {
                    subtask: si::to_subtask(s)?,
                    task_title,
                })
            })
            .collect::<Result<Vec<_>, AwmError>>()?;
        Ok(Trash { tasks, subtasks })
    }

    /// Badge counts of the project (trash, archived, live tasks per status).
    pub async fn counts(&self, project_id: &str) -> Result<ProjectCounts, AwmError> {
        self.projects.must_get(project_id).await?;
        let mut conn = self.ctx.db.pool().acquire().await?;
        let mut by = StatusCounts {
            todo: 0,
            in_progress: 0,
            in_review: 0,
            done: 0,
            blocked: 0,
        };
        for (status, n) in repo::status_counts(&mut conn, project_id).await? {
            match status.as_str() {
                "todo" => by.todo = n,
                "in_progress" => by.in_progress = n,
                "in_review" => by.in_review = n,
                "done" => by.done = n,
                "blocked" => by.blocked = n,
                _ => {}
            }
        }
        let (tasks, subtasks, archived) =
            repo::trash_and_archived_counts(&mut conn, project_id).await?;
        Ok(ProjectCounts {
            trash: TrashCounts { tasks, subtasks },
            archived,
            by_status: by,
        })
    }

    /// Open tasks (todo / in_progress / blocked) of every project, newest `updatedAt` first (MCP resource list).
    pub async fn list_open_refs(&self, limit: i64) -> Result<Vec<OpenTaskRef>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        repo::open_refs(&mut conn, limit)
            .await?
            .into_iter()
            .map(|(id, title, status, project_id, project_name)| {
                Ok(OpenTaskRef {
                    id,
                    title,
                    status: parse_enum!(&status)?,
                    project_id,
                    project_name,
                })
            })
            .collect()
    }
}
