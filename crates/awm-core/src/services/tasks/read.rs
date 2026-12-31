//! Reads of the tasks service: `get` / `must_get` (TaskDetail), `index`, `counts`, `trash`, `open_children`,
//! `list_open_refs`, `activity`, and the MCP status view (`status`, `wait_for_change`).

use super::TasksService;
use super::standins::{self as si, task_ref};
use crate::errors::AwmError;
use crate::services::agent_parks::AgentParksService;
use crate::services::budget::task_budget_of;
use crate::services::handoff_feedback::current_handoff_feedback;
use crate::services::questions::Unsubscribe;
use crate::services::request_user::current_user;
use crate::services::task_queries as tq;
use crate::util::iso;
use awm_db::repo::task_fields::ValuesMode;
use awm_db::repo::tasks as repo;
use awm_db::repo::tasks::standins as sql;
use awm_shared::model_a::{Activity, Criterion, Status, TaskRef, TaskWithCounts};
use awm_shared::model_b::{
    DeletedSubtask, ProjectCounts, StatusCounts, TASK_DETAIL_ACTIVITY_LIMIT, TaskDetail, Trash,
    TrashCounts,
};
use awm_shared::model_c::{TaskActivityQuery, TaskIndex, TaskIndexCounts, TaskIndexEntry};
use awm_shared::model_d::ServerEventType;
use chrono::DateTime;
use std::collections::BTreeMap;
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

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
        let files: Vec<String> = parse_json!(&row.files)?;
        let commits: Vec<String> = parse_json!(&row.commits)?;
        let prs: Vec<String> = parse_json!(&row.prs)?;
        // About 45 reads. They are no snapshot, so the independent ones go side by side, each group on a connection of
        // its own. No group waits for a second connection: a full pool delays them, it cannot lock them up.
        let pool = self.ctx.db.pool();
        let counts = async {
            let mut conn = conn;
            si::task_with_counts_in(&mut conn, &row, ValuesMode::All).await
        };
        let steps = async {
            let mut conn = pool.acquire().await?;
            let subtasks = repo::subtasks_of(&mut conn, id)
                .await?
                .into_iter()
                .map(si::to_subtask)
                .collect::<Result<Vec<_>, _>>()?;
            // The task's and its subtasks' commits, first seen first.
            let mut shas = commits.clone();
            for s in subtasks.iter().flat_map(|s| &s.commits) {
                if !shas.contains(s) {
                    shas.push(s.clone());
                }
            }
            let commit_meta =
                crate::services::commit_meta::commit_meta_of(&mut conn, &row.project_id, &shas)
                    .await?;
            let subtask_actual_minutes = tq::subtask_actuals(&mut conn, id, &subtasks).await?;
            let effort = tq::effort_totals(&subtasks, &self.prices);
            let budget = task_budget_of(
                &mut conn,
                &row.project_id,
                row.budget_usd,
                effort.as_ref().and_then(|e| e.cost_usd.flatten()),
            )
            .await?;
            let actual = tq::actual_of_task(&mut conn, &row).await?;
            let auto_resume_attempts = repo::auto_resume_attempts(&mut conn, id).await?;
            let parked = AgentParksService::for_task(&mut conn, id).await?;
            Ok::<_, AwmError>((
                subtasks,
                commit_meta,
                subtask_actual_minutes,
                effort,
                budget,
                actual,
                auto_resume_attempts,
                parked,
            ))
        };
        let refs = async {
            let mut conn = pool.acquire().await?;
            let criteria: Vec<Criterion> = repo::criteria_of(&mut conn, id)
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
            let relations = tq::relation_refs(&mut conn, id).await?;
            let pr_sources = crate::services::pr_status::pr_sources_of(&mut conn, id, &prs).await?;
            let pr_statuses = crate::services::pr_status::pr_statuses_of(&mut conn, &prs).await?;
            let checks = tq::checks_of(&mut conn, id, tq::TASK_DETAIL_CHECKS_LIMIT).await?;
            Ok::<_, AwmError>((
                criteria,
                blocked_by_tasks,
                blocks,
                children,
                ancestors,
                relations,
                pr_sources,
                pr_statuses,
                checks,
            ))
        };
        let limit = opts.activity_limit.unwrap_or(TASK_DETAIL_ACTIVITY_LIMIT);
        let texts = async {
            let mut conn = pool.acquire().await?;
            let questions = tq::questions_of(&mut conn, id).await?;
            let notes = tq::note_entries_for_detail(&mut conn, id).await?;
            let comments = crate::services::comments::for_detail_on(&mut conn, id).await?;
            let documents = tq::documents_for_detail(&mut conn, id).await?;
            let summary = tq::summary_of(&mut conn, id).await?;
            let handoff_feedback =
                current_handoff_feedback(&mut conn, id, current_user().map(|u| u.id).as_deref())
                    .await?;
            // `list_for_task` takes its own connection.
            drop(conn);
            let activity = if limit > 0 {
                self.activity.list_for_task(id, limit, None).await?
            } else {
                Vec::new()
            };
            Ok::<_, AwmError>((
                questions,
                notes,
                comments,
                documents,
                summary,
                handoff_feedback,
                activity,
            ))
        };
        let (
            mut task,
            (
                subtasks,
                commit_meta,
                subtask_actual_minutes,
                effort,
                budget,
                actual,
                auto_resume_attempts,
                parked,
            ),
            (
                criteria,
                blocked_by_tasks,
                blocks,
                children,
                ancestors,
                relations,
                pr_sources,
                pr_statuses,
                checks,
            ),
            (
                questions,
                (note_entries, note_entries_total),
                (comments, comments_total),
                documents,
                summary,
                handoff_feedback,
                activity,
            ),
        ) = tokio::try_join!(counts, steps, refs, texts)?;
        // One clock reading for minutes and source, as in Node: two readings disagree in the first millisecond.
        task.actual_minutes = actual.as_ref().map(|(m, _)| *m);
        // The detail has its own field, sent even when zero.
        task.auto_resume_attempts = None;
        // Likewise `parked`: the detail's carries the resume text.
        task.parked = None;
        Ok(Some(TaskDetail {
            notes: row.notes.clone(),
            summary,
            handoff_feedback,
            files,
            commits,
            prs,
            pr_sources,
            pr_statuses,
            commit_meta,
            subtasks,
            criteria,
            checks: Some(checks),
            activity,
            blocked_by_tasks,
            blocks,
            relations,
            questions,
            note_entries,
            note_entries_total,
            comments,
            comments_total,
            auto_resume_attempts: Some(auto_resume_attempts),
            parked: (!parked.is_empty()).then_some(parked),
            documents,
            effort,
            budget,
            actual_source: actual.map(|(_, s)| s),
            subtask_actual_minutes,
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

    /// The live task with its counts, for the MCP status view. `updatedAt` is the newest of the task's, its live
    /// subtasks' and the last subtask write: most subtask writes do not bump the task row. NotFound like `must_get`.
    pub async fn status(&self, id: &str) -> Result<TaskWithCounts, AwmError> {
        // One snapshot: a commit between the reads would give old counts with a new `updated_at`.
        let mut conn = self.ctx.db.pool().begin().await?;
        let row = Self::must_get_task(&mut conn, id).await?;
        let mut task = si::task_with_counts_in(&mut conn, &row, ValuesMode::All).await?;
        let subtasks = repo::subtasks_of(&mut conn, id).await?;
        let written = repo::subtasks_written_at(&mut conn, id).await?;
        for at in subtasks.into_iter().map(|s| s.updated_at).chain(written) {
            if at > task.updated_at {
                task.updated_at = at;
            }
        }
        Ok(task)
    }

    /// `status` of each of `ids`, in order.
    pub async fn statuses(&self, ids: &[String]) -> Result<Vec<TaskWithCounts>, AwmError> {
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            out.push(self.status(id).await?);
        }
        Ok(out)
    }

    /// Waits until the `status` `updatedAt` of a task of `ids` is after `since` (ISO), `timeout` passes or `abort`
    /// completes; returns the current statuses and whether the wait ended without a change. Same pattern as
    /// `QuestionsService::wait_for_answer`: subscribed before the first read, `poll` catches writes of another
    /// process, no connection held while asleep. NotFound when a task is gone or trashed.
    pub async fn wait_for_change(
        &self,
        ids: &[String],
        since: &str,
        timeout: Duration,
        abort: impl Future<Output = ()>,
        poll: Duration,
    ) -> Result<(Vec<TaskWithCounts>, bool), AwmError> {
        // Normalised to the stored form, so the text comparison below is a time comparison.
        let since = DateTime::parse_from_rfc3339(since)
            .map(|d| iso(d.to_utc()))
            .map_err(|_| AwmError::InvalidInput("since must be an ISO timestamp".into()))?;
        let notify = Arc::new(Notify::new());
        let (n, watched) = (notify.clone(), ids.to_vec());
        let _sub = Unsubscribe(Some(self.ctx.subscribe(move |e| {
            if matches!(
                e.r#type,
                ServerEventType::TaskChanged | ServerEventType::SubtaskChanged
            ) && e.task_id.as_ref().is_none_or(|id| watched.contains(id))
            {
                n.notify_one();
            }
        })));
        let deadline = tokio::time::sleep(timeout);
        tokio::pin!(deadline, abort);
        let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + poll, poll);
        let mut last = timeout.is_zero();
        loop {
            let tasks = self.statuses(ids).await?;
            let changed = tasks.iter().any(|t| t.updated_at > since);
            if changed || last {
                return Ok((tasks, !changed));
            }
            last = tokio::select! {
                () = &mut deadline => true,
                () = &mut abort => true,
                () = notify.notified() => false,
                _ = ticker.tick() => false,
            };
        }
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
        tasks.extend(tq::deleted_tasks_in_project(&mut conn, project_id).await?);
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
