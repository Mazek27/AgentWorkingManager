//! Lifecycle paths of the tasks service (`tasks.ts`): `delete` / `bulk_delete` (trash with cascade), `restore`,
//! `clone`, `archive_done`, `add_links` and `add_note`.
//!
//! TODO(AWM-727, close hook): `RelationsService::set_close_hook` is to be registered with a closure calling
//! `TasksService::update(id, {status: done}, actor)` inside the caller's transaction. `update` (tasks/update.rs) was
//! not ported when this step was written, and `TasksService` holds no handle to `RelationsService`, so nothing is
//! registered here: the step that lands `update` adds the registration (from the eager services, as the
//! `set_close_hook` doc says).
//!
//! STAND-INs in this file (each replaced by the service that owns it): questions (`emitOpenForTask`), counters
//! (`releaseForTask`, reason `task_deleted` only), path reservations (`clearForTask`), commit metadata
//! (`upsertCommitMeta`), the replay stamp (`subtaskStamp`), `parsePrUrl`, the note entry write (`NoteEntriesService`
//! is not reachable from `TasksService`) and the overlap service (passed in by the caller, see `add_links_tx`).

use super::standins as si;
use super::{TasksService, obj};
use crate::errors::{AwmError, DELETED_SUBTASK_HINT};
use crate::services::activity::{RecordActivityInput, RecordActivityOptions};
use crate::services::context::Actor;
use crate::services::overlap::{OverlapService, OverlapTask, WarnFileOverlapsInput};
use crate::services::request_user::human_user_columns;
use crate::util::{iso, new_id, now};
use awm_db::Tx;
use awm_db::repo::note_entries as note_repo;
use awm_db::repo::tasks as repo;
use awm_db::repo::tasks::lifecycle as sql;
use awm_db::rows::{CommitMetaRow, NoteEntriesRow, TasksRow};
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::{
    ActivityType, CommitMetaSource, LINK_LIMITS, Status, validate_github_repo,
};
use awm_shared::model_b::{NoteEntry, PrLinkSource, PrMatchedIn, TaskDetail};
use awm_shared::model_c::{
    AddLinksInput, AddNoteInput, AddedLinks, BulkDeleteTasksInput, BulkTasksResult,
    CLONE_TITLE_PREFIX, CloneTaskInput, CreateTaskFields, LinksResult,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use std::collections::HashSet;

/// Rows archived per transaction by `archive_done`.
pub const ARCHIVE_CHUNK: usize = 500;

const DAY_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

#[derive(Debug, Clone, Default)]
pub struct ArchiveDoneOptions {
    /// Limit to one project (NotFound when unknown); `None` = every project (the sweeper).
    pub project_id: Option<String>,
    /// Only done tasks whose `updatedAt` is at least this many days old; 0 = every done task.
    pub older_than_days: f64,
    /// True for the server's sweep (`task.archived {auto: true}`).
    pub auto: bool,
}

/// How a single PR in `AddLinksInput.prs` got linked (`PrSourceInput`).
#[derive(Debug, Clone)]
pub struct PrSourceInput {
    pub source: PrLinkSource,
    pub matched_key: String,
    pub matched_in: PrMatchedIn,
    pub title: Option<String>,
    pub repo: String,
    pub number: u64,
}

#[derive(Debug, Clone, Default)]
pub struct AddLinksOptions {
    /// ISO time dating the activity row (a replayed hook write).
    pub at: Option<String>,
    /// Link source of the single PR (the PR key sync); without it a new PR link is `manual`.
    pub pr_source: Option<PrSourceInput>,
    /// Source of `input.commit_meta` rows: `Plugin` for REST, `Manual` (default) for MCP.
    pub commit_meta_source: Option<CommitMetaSource>,
}

// --- small pure helpers

/// STAND-IN (replay): `subtaskStamp`; a replayed write never moves a subtask's `updatedAt` back.
fn subtask_stamp(updated_at: &str, at: Option<&str>, ts: &str) -> String {
    let Some(at) = at else { return ts.to_string() };
    let parse = |s: &str| DateTime::parse_from_rfc3339(s).ok();
    match (parse(updated_at), parse(at)) {
        (Some(cur), Some(a)) if cur > a => updated_at.to_string(),
        _ => at.to_string(),
    }
}

/// STAND-IN (shared `parsePrUrl`): `(owner/repo, number)` of a github.com pull request URL. Shortcut: a URL with
/// userinfo or a port is refused like Node, but exotic host spellings the WHATWG parser normalises are not handled.
fn parse_pr_url(url: &str) -> Option<(String, u64)> {
    let rest = url.trim().strip_prefix("https://")?;
    let (host, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    if !["github.com", "www.github.com"].contains(&host.to_lowercase().as_str()) {
        return None;
    }
    let path = path.split(['?', '#']).next().unwrap_or("");
    let mut seg = path.split('/').filter(|s| !s.is_empty());
    let (owner, name, kind, num) = (seg.next()?, seg.next()?, seg.next()?, seg.next()?);
    if kind != "pull"
        || num.len() > 10
        || num.starts_with('0')
        || !num.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let repo = format!("{owner}/{name}");
    validate_github_repo(&repo).ok()?;
    Some((repo, num.parse().ok()?))
}

/// `mergeCommits` with its `added` list (the stand-in in `standins.rs` returns only `next`).
fn merge_commits_added(existing: &[String], incoming: &[String]) -> (Vec<String>, Vec<String>) {
    let mut next = existing.to_vec();
    let mut added: Vec<String> = Vec::new();
    for raw in incoming {
        let c = raw.trim().to_lowercase();
        if c.is_empty() || next.iter().any(|e| e.starts_with(&c)) {
            continue;
        }
        match next.iter().position(|e| c.starts_with(e.as_str())) {
            Some(i) => {
                let old = std::mem::replace(&mut next[i], c.clone());
                added.retain(|a| *a != old);
            }
            None => next.push(c.clone()),
        }
        added.push(c);
    }
    (next, added)
}

fn tail(next: &[String], existing: &[String]) -> Vec<String> {
    next[existing.len()..].to_vec()
}

fn status_of(row: &TasksRow) -> Result<Status, AwmError> {
    parse_enum!(&row.status)
}

fn commit_meta_rank(s: &str) -> u8 {
    match s {
        "manual" => 1,
        "github" => 2,
        _ => 3,
    }
}

/// `(sha, subject, author, committedAt)` of a commit metadata input.
type MetaIn = (String, Option<String>, Option<String>, Option<String>);

/// STAND-IN (task_queries): `upsertCommitMeta`; precedence plugin > github > manual, an identical row is left alone.
async fn upsert_commit_meta(
    conn: &mut SqliteConnection,
    project_id: &str,
    rows: &[MetaIn],
    source: CommitMetaSource,
    ts: &str,
) -> Result<Vec<String>, AwmError> {
    let source = enum_str!(&source);
    let mut changed = Vec::new();
    for (sha, subject, author, committed_at) in rows {
        let sha = sha.trim().to_lowercase();
        let next = CommitMetaRow {
            project_id: project_id.to_string(),
            sha: sha.clone(),
            subject: subject.clone(),
            author: author.clone(),
            author_login: None,
            committed_at: committed_at.as_ref().map(|c| {
                DateTime::parse_from_rfc3339(c)
                    .map(|d| iso(d.with_timezone(&Utc)))
                    .unwrap_or_else(|_| c.clone())
            }),
            source: source.clone(),
            fetched_at: ts.to_string(),
            error: None,
        };
        match sql::commit_meta(conn, project_id, &sha).await? {
            Some(old) => {
                if source == "manual" || commit_meta_rank(&source) < commit_meta_rank(&old.source) {
                    continue;
                }
                let same = CommitMetaRow {
                    fetched_at: old.fetched_at.clone(),
                    ..next.clone()
                };
                if old == same {
                    continue;
                }
                sql::update_commit_meta(conn, &next).await?;
            }
            None => sql::insert_commit_meta(conn, &next).await?,
        }
        changed.push(sha);
    }
    Ok(changed)
}

impl TasksService {
    // --- trash cascade

    /// Descendants of `id` (children, grandchildren, ...; BFS over `parent_id`, nearest first, board order per level)
    /// that are live (`trashed_at` None) or trashed with exactly that stamp; the walk only goes through such rows
    /// (`descendantsOf`).
    pub(crate) async fn descendants_of(
        conn: &mut SqliteConnection,
        id: &str,
        trashed_at: Option<&str>,
    ) -> Result<Vec<TasksRow>, AwmError> {
        let mut out: Vec<TasksRow> = Vec::new();
        let mut seen: HashSet<String> = HashSet::from([id.to_string()]);
        let mut frontier = vec![id.to_string()];
        while !frontier.is_empty() {
            let mut level: Vec<TasksRow> = Vec::new();
            for p in &frontier {
                level.extend(match trashed_at {
                    None => sql::live_children(conn, p).await?,
                    Some(at) => sql::children_trashed_at(conn, p, at).await?,
                });
            }
            level.retain(|t| seen.insert(t.id.clone()));
            level.sort_by(|a, b| {
                (a.position, &a.created_at, &a.id).cmp(&(b.position, &b.created_at, &b.id))
            });
            frontier = level.iter().map(|t| t.id.clone()).collect();
            out.extend(level);
        }
        Ok(out)
    }

    /// STAND-IN (questions): `emitOpenForTask`.
    async fn emit_open_questions(
        tx: &mut Tx<ServerEvent>,
        task: &TasksRow,
    ) -> Result<(), AwmError> {
        for q in sql::open_question_ids(tx.conn(), &task.id).await? {
            let mut e = ServerEvent::new(ServerEventType::QuestionChanged, &task.project_id);
            e.task_id = Some(task.id.clone());
            e.question_id = Some(q);
            tx.emit(e);
        }
        Ok(())
    }

    /// STAND-IN (counters): `releaseForTask(task, 'task_deleted', actor)`; the counter floor is only raised for
    /// `task_done`, which `update` owns.
    async fn release_counters(
        &self,
        tx: &mut Tx<ServerEvent>,
        task: &TasksRow,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let rows = sql::active_number_reservations(tx.conn(), &task.id).await?;
        if rows.is_empty() {
            return Ok(());
        }
        let ts = now();
        for (id, counter, value, agent_id) in rows {
            sql::release_number_reservation(tx.conn(), &id, "task_deleted", &ts).await?;
            let mut i = RecordActivityInput::new(
                task.project_id.clone(),
                ActivityType::ReservationReleased,
                obj(
                    json!({"counter": counter, "value": value, "reservationId": id, "reason": "task_deleted"}),
                ),
            );
            i.task_id = Some(task.id.clone());
            i.agent_id = actor.agent_id.clone().or(agent_id);
            i.created_at = Some(ts.clone());
            self.activity
                .record(tx, i, RecordActivityOptions::default())
                .await?;
        }
        tx.emit(ServerEvent::new(
            ServerEventType::ReservationChanged,
            &task.project_id,
        ));
        Ok(())
    }

    /// STAND-IN (path_reservations): `clearForTask(task, 'task_deleted', actor)`.
    async fn clear_path_reservations(
        &self,
        tx: &mut Tx<ServerEvent>,
        task: &TasksRow,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let patterns = sql::clear_path_reservations(tx.conn(), &task.id).await?;
        if patterns.is_empty() {
            return Ok(());
        }
        let mut i = RecordActivityInput::new(
            task.project_id.clone(),
            ActivityType::TaskPathsReleased,
            obj(json!({"patterns": patterns, "reason": "task_deleted"})),
        );
        i.task_id = Some(task.id.clone());
        i.agent_id = actor.agent_id.clone();
        self.activity
            .record(tx, i, RecordActivityOptions::default())
            .await
            .map(|_| ())
    }

    /// The body of `delete` (doc there); inside the caller's transaction. Trashes `cur` and its live descendants with
    /// one `deletedAt` stamp; returns the trashed ids (`cur` first) (`applyDelete`).
    pub(crate) async fn apply_delete(
        &self,
        tx: &mut Tx<ServerEvent>,
        cur: &TasksRow,
        actor: &Actor,
    ) -> Result<Vec<String>, AwmError> {
        let ts = now();
        let mut rows = vec![cur.clone()];
        rows.extend(Self::descendants_of(tx.conn(), &cur.id, None).await?);
        for r in &rows {
            sql::trash(tx.conn(), &r.id, &ts).await?;
        }
        for row in &rows {
            let mut p = obj(json!({"title": row.title}));
            if row.id != cur.id {
                p.insert("cascadeFrom".into(), json!(cur.id));
            }
            let mut i =
                RecordActivityInput::new(row.project_id.clone(), ActivityType::TaskDeleted, p);
            i.task_id = Some(row.id.clone());
            i.agent_id = actor.agent_id.clone();
            self.activity
                .record(tx, i, RecordActivityOptions::default())
                .await?;
            Self::emit_task(tx, &row.project_id, &row.id, Some(status_of(row)?), None).await?;
            Self::emit_open_questions(tx, row).await?;
            self.release_counters(tx, row, actor).await?;
            self.clear_path_reservations(tx, row, actor).await?;
            Self::emit_dependents(tx, row).await?;
        }
        Self::emit_parent(tx, &cur.project_id, cur.parent_id.as_deref()).await?;
        Ok(rows.into_iter().map(|r| r.id).collect())
    }

    /// Moves the task to the trash (CONTRACT "Soft delete") together with every live descendant (same `deletedAt`
    /// stamp, own `task.deleted` row with `cascadeFrom`). Already deleted / missing -> NotFound.
    pub async fn delete(&self, id: &str, actor: &Actor) -> Result<(), AwmError> {
        let (this, id_c, actor_c) = (self.clone(), id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = Self::must_get_task(tx.conn(), &id_c).await?;
                    this.apply_delete(tx, &cur, &actor_c).await.map(|_| ())
                })
            })
            .await?;
        self.touch(actor).await
    }

    /// Trashes every task in `input.ids` of the project in ONE transaction, each like `delete`; a target already
    /// trashed by an earlier target's cascade is skipped. Returns every target id (`bulkDelete`).
    pub async fn bulk_delete(
        &self,
        project_id: &str,
        input: &BulkDeleteTasksInput,
        actor: &Actor,
    ) -> Result<BulkTasksResult, AwmError> {
        let (this, pid, ids, actor_c) = (
            self.clone(),
            project_id.to_string(),
            input.ids.clone(),
            actor.clone(),
        );
        let changed = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    si::project_in(tx.conn(), &pid).await?;
                    let mut targets: Vec<TasksRow> = Vec::new();
                    let mut seen = HashSet::new();
                    for id in ids {
                        if !seen.insert(id.clone()) {
                            continue;
                        }
                        let t = Self::must_get_task(tx.conn(), &id).await?;
                        if t.project_id != pid {
                            return Err(AwmError::Conflict(format!(
                                "Task #{id} belongs to another project"
                            )));
                        }
                        targets.push(t);
                    }
                    let mut trashed: HashSet<String> = HashSet::new();
                    for t in &targets {
                        if trashed.contains(&t.id) {
                            continue;
                        }
                        trashed.extend(this.apply_delete(tx, t, &actor_c).await?);
                    }
                    Ok(targets.into_iter().map(|t| t.id).collect::<Vec<_>>())
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(BulkTasksResult { changed })
    }

    /// Brings a deleted task back (CONTRACT "Soft delete") with the descendants trashed in the same cascade.
    /// Missing -> NotFound; live -> Conflict "Task is not deleted".
    pub async fn restore(&self, id: &str, actor: &Actor) -> Result<TaskDetail, AwmError> {
        let (this, id_c, actor_c) = (self.clone(), id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = repo::get(tx.conn(), &id_c)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Task", &id_c, None))?;
                    let Some(stamp) = cur.deleted_at.clone() else {
                        return Err(AwmError::Conflict("Task is not deleted".into()));
                    };
                    let mut rows = vec![cur.clone()];
                    rows.extend(Self::descendants_of(tx.conn(), &id_c, Some(&stamp)).await?);
                    let ts = now();
                    for r in &rows {
                        sql::untrash(tx.conn(), &r.id, &ts).await?;
                    }
                    for row in &rows {
                        let mut p = obj(json!({"title": row.title}));
                        if row.id != id_c {
                            p.insert("cascadeFrom".into(), json!(id_c));
                        }
                        let mut i = RecordActivityInput::new(
                            row.project_id.clone(),
                            ActivityType::TaskRestored,
                            p,
                        );
                        i.task_id = Some(row.id.clone());
                        i.agent_id = actor_c.agent_id.clone();
                        this.activity
                            .record(tx, i, RecordActivityOptions::default())
                            .await?;
                        Self::emit_task(tx, &row.project_id, &row.id, Some(status_of(row)?), None)
                            .await?;
                        Self::emit_open_questions(tx, row).await?;
                        Self::emit_dependents(tx, row).await?;
                    }
                    Self::emit_parent(tx, &cur.project_id, cur.parent_id.as_deref()).await
                })
            })
            .await?;
        self.touch(actor).await?;
        self.must_get(id, Default::default()).await
    }

    // --- clone

    /// Copies the task as a new `todo` task at the end of the project (CONTRACT "Cloning"): title (default
    /// `Copy: <title>`), description, priority, estimate, labels, app type, milestone (`input` overrides), live
    /// subtasks (all todo), criteria (unticked), prerequisites, field values and the parent (a sibling). Not copied:
    /// status, assignee, sprint, notes, links, PRs, questions, handoff, DoD, due date, children.
    pub async fn clone_task(
        &self,
        id: &str,
        input: &CloneTaskInput,
        actor: &Actor,
    ) -> Result<TaskDetail, AwmError> {
        self.touch(actor).await?;
        let (this, id_c, input_c, actor_c) =
            (self.clone(), id.to_string(), input.clone(), actor.clone());
        let new_task = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = Self::must_get_task(tx.conn(), &id_c).await?;
                    let project = si::project_in(tx.conn(), &cur.project_id).await?;
                    let override_ = si::resolve_milestone_id(
                        tx.conn(),
                        &cur.project_id,
                        input_c.milestone.as_ref().map(|m| m.as_deref()),
                        input_c.milestone_id.as_ref().map(|m| m.as_deref()),
                    )
                    .await?;
                    let milestone_id = match override_ {
                        None => cur.milestone_id.clone(),
                        Some(m) => m,
                    };
                    let steps: Vec<Value> = repo::subtasks_of(tx.conn(), &id_c)
                        .await?
                        .into_iter()
                        .map(|s| {
                            let mut m = obj(json!({"title": s.title}));
                            if let Some(e) = &s.estimate {
                                m.insert("estimate".into(), parse_json!(e)?);
                            }
                            if let Some(v) = &s.model {
                                m.insert("model".into(), json!(v));
                            }
                            Ok::<_, AwmError>(Value::Object(m))
                        })
                        .collect::<Result<_, _>>()?;
                    let criteria: Vec<String> = repo::criteria_of(tx.conn(), &id_c)
                        .await?
                        .into_iter()
                        .map(|c| c.text)
                        .collect();
                    let label_ids: Vec<String> =
                        awm_db::repo::tasks::standins::labels_of_task(tx.conn(), &id_c)
                            .await?
                            .into_iter()
                            .map(|(id, _, _)| id)
                            .collect();
                    let title = input_c.title.clone().unwrap_or_else(|| {
                        let mut t = String::new();
                        let mut units = 0;
                        for c in format!("{CLONE_TITLE_PREFIX}{}", cur.title).chars() {
                            units += c.len_utf16();
                            if units > 300 {
                                break;
                            }
                            t.push(c);
                        }
                        t
                    });
                    let mut f = obj(json!({
                        "title": title, "status": "todo", "subtasks": steps, "criteria": criteria,
                        "priority": cur.priority, "labelIds": label_ids,
                    }));
                    for (k, v) in [
                        ("description", cur.description.as_ref().map(|v| json!(v))),
                        ("milestoneId", milestone_id.as_ref().map(|v| json!(v))),
                        (
                            "estimate",
                            match &cur.estimate {
                                Some(e) => Some(parse_json!(e)?),
                                None => None,
                            },
                        ),
                        ("appTypeId", cur.app_type_id.as_ref().map(|v| json!(v))),
                        ("parentId", cur.parent_id.as_ref().map(|v| json!(v))),
                    ] {
                        if let Some(v) = v {
                            f.insert(k.into(), v);
                        }
                    }
                    let fields: CreateTaskFields = serde_json::from_value(Value::Object(f))
                        .map_err(|e| AwmError::Internal(format!("clone fields: {e}")))?;
                    let position = Self::max_position(tx.conn(), &cur.project_id).await? + 1;
                    let (task, _) = this
                        .insert_task(
                            tx,
                            &project,
                            &fields,
                            None,
                            actor_c.agent_id.as_deref(),
                            position,
                            super::create::InsertOpts {
                                emit: true,
                                cloned_from: Some(&id_c),
                                ..Default::default()
                            },
                        )
                        .await?;
                    // The values are copied after the `task.created` row, which therefore has no `fields` key
                    // (the insert is create.rs's; see the report).
                    crate::services::task_fields::copy_field_values(
                        tx.conn(),
                        &id_c,
                        &task.id,
                        &task.created_at,
                    )
                    .await?;
                    let prereqs = repo::live_prerequisite_ids(tx.conn(), &id_c).await?;
                    if !prereqs.is_empty() {
                        this.set_dependencies(tx, &task, &prereqs, &actor_c, false, None)
                            .await?;
                    }
                    Self::emit_task(
                        tx,
                        &task.project_id,
                        &task.id,
                        Some(status_of(&task)?),
                        None,
                    )
                    .await?;
                    Self::emit_parent(tx, &task.project_id, task.parent_id.as_deref()).await?;
                    Ok(task.id)
                })
            })
            .await?;
        self.must_get(&new_task, Default::default()).await
    }

    // --- archive

    /// Archives done tasks untouched for `older_than_days` days (CONTRACT "Archiving"), in transactions of
    /// ARCHIVE_CHUNK rows; one `task.archived {auto, olderThanDays}` per task but one `task.changed {projectId}` +
    /// one `activity.added {projectId}` per project and chunk.
    pub async fn archive_done(
        &self,
        opts: &ArchiveDoneOptions,
        actor: &Actor,
    ) -> Result<usize, AwmError> {
        if let Some(p) = &opts.project_id {
            self.projects.must_get(p).await?;
        }
        let cutoff = iso(
            Utc::now() - chrono::Duration::milliseconds((opts.older_than_days * DAY_MS) as i64)
        );
        let days = if opts.older_than_days.fract() == 0.0 {
            json!(opts.older_than_days as i64)
        } else {
            json!(opts.older_than_days)
        };
        let mut archived = 0;
        loop {
            let (this, o, cutoff_c, days_c, actor_c) = (
                self.clone(),
                opts.clone(),
                cutoff.clone(),
                days.clone(),
                actor.clone(),
            );
            let n = self
                .ctx
                .mutate(|tx| {
                    Box::pin(async move {
                        let rows = sql::archive_candidates(
                            tx.conn(),
                            o.project_id.as_deref(),
                            &cutoff_c,
                            ARCHIVE_CHUNK as i64,
                        )
                        .await?;
                        if rows.is_empty() {
                            return Ok(0);
                        }
                        let ts = now();
                        for (id, _) in &rows {
                            sql::archive(tx.conn(), id, o.project_id.as_deref(), &cutoff_c, &ts)
                                .await?;
                        }
                        let mut project_ids: Vec<String> = Vec::new();
                        for (id, project_id) in &rows {
                            if !project_ids.contains(project_id) {
                                project_ids.push(project_id.clone());
                            }
                            let mut i = RecordActivityInput::new(
                                project_id.clone(),
                                ActivityType::TaskArchived,
                                obj(json!({"auto": o.auto, "olderThanDays": days_c})),
                            );
                            i.task_id = Some(id.clone());
                            i.agent_id = actor_c.agent_id.clone();
                            this.activity
                                .record(
                                    tx,
                                    i,
                                    RecordActivityOptions {
                                        emit: false,
                                        is_new: None,
                                    },
                                )
                                .await?;
                        }
                        for p in project_ids {
                            tx.emit(ServerEvent::new(ServerEventType::TaskChanged, &p));
                            tx.emit(ServerEvent::new(ServerEventType::ActivityAdded, &p));
                        }
                        Ok(rows.len())
                    })
                })
                .await?;
            archived += n;
            if n < ARCHIVE_CHUNK {
                break;
            }
        }
        self.touch(actor).await?;
        Ok(archived)
    }

    // --- links and notes

    /// PR link sources after a manual change of the task's PRs (CONTRACT "Links"): `removed` URLs get `removed_at`
    /// (a `manual` row when there is none), `added` ones become `manual` and live (`notePrChanges`).
    #[allow(dead_code)] // used by `update` (replace semantics of prs)
    pub(crate) async fn note_pr_changes(
        conn: &mut SqliteConnection,
        task_id: &str,
        added: &[String],
        removed: &[String],
        ts: &str,
    ) -> Result<(), AwmError> {
        for url in added {
            sql::set_pr_source_manual(conn, task_id, url, ts).await?;
        }
        for url in removed {
            sql::set_pr_source_removed(conn, task_id, url, ts).await?;
        }
        Ok(())
    }

    /// The body of `add_links` (doc there); inside the caller's transaction (the PR key sync runs it for many PRs in
    /// one). `overlap`: the overlap service for the file-overlap warnings of the new files; `TasksService` has no
    /// handle to it yet, so `add_links` passes None (TODO: a field in tasks.rs, then drop the parameter).
    pub(crate) async fn add_links_tx(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        input: &AddLinksInput,
        actor: &Actor,
        opts: &AddLinksOptions,
        overlap: Option<&OverlapService>,
    ) -> Result<LinksResult, AwmError> {
        let prs_in = input.prs.as_deref().unwrap_or_default();
        if (opts.pr_source.is_some() || input.pr_source.is_some())
            && (prs_in.len() != 1 || input.subtask_id.is_some())
        {
            return Err(AwmError::InvalidInput(
                "prSource needs exactly one PR and no subtaskId".into(),
            ));
        }
        let mut pr_source = opts.pr_source.clone();
        if pr_source.is_none()
            && let Some(s) = &input.pr_source
            && let Some((repo_name, number)) = parse_pr_url(&prs_in[0])
        {
            // The plugin's source (REST); a PR URL that is not github.com stays a manual link.
            pr_source = Some(PrSourceInput {
                source: PrLinkSource::Plugin,
                matched_key: s.matched_key.clone(),
                matched_in: s.matched_in,
                title: None,
                repo: repo_name,
                number,
            });
        }
        let task = Self::must_get_task(tx.conn(), id).await?;
        if input.subtask_id.is_some() && !prs_in.is_empty() {
            return Err(AwmError::InvalidInput(
                "prs are task-level: omit subtaskId".into(),
            ));
        }
        let sub = match &input.subtask_id {
            Some(sid) => {
                let found = sql::subtask(tx.conn(), sid).await?;
                match found {
                    Some(s) if s.task_id == id && s.deleted_at.is_some() => {
                        return Err(AwmError::not_found(
                            "Subtask",
                            sid,
                            Some(DELETED_SUBTASK_HINT),
                        ));
                    }
                    Some(s) if s.task_id == id => Some(s),
                    _ => return Err(AwmError::not_found("Subtask", sid, None)),
                }
            }
            None => None,
        };
        let (cur_files, cur_commits): (Vec<String>, Vec<String>) = match &sub {
            Some(s) => (parse_json!(&s.files)?, parse_json!(&s.commits)?),
            None => (parse_json!(&task.files)?, parse_json!(&task.commits)?),
        };
        let cur_prs: Vec<String> = parse_json!(&task.prs)?;
        let roots = si::root_paths_of(tx.conn(), &task.project_id).await?;
        let files_next = si::merge_files(
            &cur_files,
            input.files.as_deref().unwrap_or_default(),
            &roots,
        );
        let files_added = tail(&files_next, &cur_files);
        let (commits_next, commits_added) =
            merge_commits_added(&cur_commits, input.commits.as_deref().unwrap_or_default());
        let prs_next = si::merge_prs(&cur_prs, prs_in);
        let prs_added = tail(&prs_next, &cur_prs);
        if files_next.len() > LINK_LIMITS.files_per_entity {
            return Err(AwmError::Conflict(format!(
                "Too many files linked (max {})",
                LINK_LIMITS.files_per_entity
            )));
        }
        if commits_next.len() > LINK_LIMITS.commits_per_entity {
            return Err(AwmError::Conflict(format!(
                "Too many commits linked (max {})",
                LINK_LIMITS.commits_per_entity
            )));
        }
        if prs_next.len() > LINK_LIMITS.prs_per_entity {
            return Err(AwmError::Conflict(format!(
                "Too many PRs linked (max {})",
                LINK_LIMITS.prs_per_entity
            )));
        }
        let added = AddedLinks {
            files: files_added.clone(),
            commits: commits_added.clone(),
            prs: (!prs_added.is_empty()).then(|| prs_added.clone()),
        };
        let mut out = LinksResult {
            task_id: id.to_string(),
            subtask_id: sub.as_ref().map(|s| s.id.clone()),
            files: files_next.clone(),
            commits: commits_next.clone(),
            prs: prs_next.clone(),
            added,
            warnings: None,
        };
        let ts = now();
        // Commit metadata is not a link: stored even when every commit was already linked (keyed by the stored,
        // longer SHA).
        let mut meta_rows = Vec::new();
        for m in input.commit_meta.as_deref().unwrap_or_default() {
            let mut stored: Vec<&String> = commits_next
                .iter()
                .filter(|c| awm_shared::helpers::commit_meta::sha_matches(c, &m.sha))
                .collect();
            stored.sort_by_key(|c| std::cmp::Reverse(c.len()));
            if let Some(s) = stored.first() {
                meta_rows.push((
                    (*s).clone(),
                    m.subject.clone(),
                    m.author.clone(),
                    m.committed_at.clone(),
                ));
            }
        }
        let meta_changed = !upsert_commit_meta(
            tx.conn(),
            &task.project_id,
            &meta_rows,
            opts.commit_meta_source.unwrap_or(CommitMetaSource::Manual),
            &ts,
        )
        .await?
        .is_empty();
        let status = status_of(&task)?;
        if files_added.is_empty() && commits_added.is_empty() && prs_added.is_empty() {
            if meta_changed {
                Self::emit_task(tx, &task.project_id, id, Some(status), None).await?;
            }
            return Ok(out);
        }

        if let Some(s) = &sub {
            let stamp = subtask_stamp(&s.updated_at, opts.at.as_deref(), &ts);
            sql::set_subtask_links(
                tx.conn(),
                &s.id,
                &to_json!(&files_next)?,
                &to_json!(&commits_next)?,
                &stamp,
            )
            .await?;
            repo::set_updated_at(tx.conn(), id, &ts).await?;
            let mut e = ServerEvent::new(ServerEventType::SubtaskChanged, &task.project_id);
            e.task_id = Some(id.to_string());
            e.subtask_id = Some(s.id.clone());
            tx.emit(e);
        } else {
            sql::set_task_links(
                tx.conn(),
                id,
                &to_json!(&files_next)?,
                &to_json!(&commits_next)?,
                &to_json!(&prs_next)?,
                &ts,
            )
            .await?;
        }
        let mut before = obj(json!({"files": cur_files, "commits": cur_commits}));
        if !prs_added.is_empty() {
            before.insert("prs".into(), json!(cur_prs));
        }
        let mut payload = obj(json!({
            "subtaskId": sub.as_ref().map(|s| &s.id),
            "added": out.added,
            "removed": {"files": [], "commits": []},
        }));
        payload.insert("before".into(), Value::Object(before));
        if opts.at.is_some() {
            // A backdated row keeps when it was written: its `before` describes that moment (time travel undoes by it).
            payload.insert("recordedAt".into(), json!(ts));
        }
        let mut i =
            RecordActivityInput::new(task.project_id.clone(), ActivityType::LinksChanged, payload);
        i.task_id = Some(id.to_string());
        i.subtask_id = sub.as_ref().map(|s| s.id.clone());
        i.agent_id = actor.agent_id.clone();
        i.created_at = opts.at.clone();
        self.activity
            .record(tx, i, RecordActivityOptions::default())
            .await?;
        if let (Some(src), 1) = (&pr_source, prs_added.len()) {
            let url = &prs_added[0];
            sql::upsert_pr_source(
                tx.conn(),
                id,
                url,
                &enum_str!(&src.source),
                &src.matched_key,
                &enum_str!(&src.matched_in),
                &ts,
            )
            .await?;
            let mut i = RecordActivityInput::new(
                task.project_id.clone(),
                ActivityType::PrLinked,
                obj(json!({
                    "url": url, "repo": src.repo, "number": src.number, "title": src.title,
                    "source": src.source, "matchedKey": src.matched_key, "matchedIn": src.matched_in,
                })),
            );
            i.task_id = Some(id.to_string());
            i.agent_id = actor.agent_id.clone();
            i.created_at = opts.at.clone();
            self.activity
                .record(tx, i, RecordActivityOptions::default())
                .await?;
        } else if !prs_added.is_empty() {
            // A manual link of a PR that was unlinked before (or linked by key) makes it a live manual link.
            Self::note_pr_changes(tx.conn(), id, &prs_added, &[], &ts).await?;
        }
        Self::emit_task(tx, &task.project_id, id, Some(status), None).await?;
        // File overlaps of the newly added files (task or subtask target alike).
        if let Some(overlap) = overlap {
            let warnings = overlap
                .warn_file_overlaps(
                    tx,
                    WarnFileOverlapsInput {
                        task: OverlapTask {
                            id: task.id.clone(),
                            project_id: task.project_id.clone(),
                            number: task.number,
                            status,
                        },
                        files: Some(files_added),
                        actor: actor.clone(),
                        write: true,
                    },
                )
                .await?;
            if !warnings.is_empty() {
                out.warnings = Some(warnings);
            }
        }
        Ok(out)
    }

    /// Appends files / commits (and task-level PR URLs) to the task or its subtask `input.subtask_id` (CONTRACT
    /// "Links"); duplicates only record nothing. Over the per-entity cap -> Conflict. No overlap warnings yet (see
    /// `add_links_tx`).
    pub async fn add_links(
        &self,
        id: &str,
        input: &AddLinksInput,
        actor: &Actor,
        opts: &AddLinksOptions,
    ) -> Result<LinksResult, AwmError> {
        let (this, id_c, input_c, actor_c, opts_c) = (
            self.clone(),
            id.to_string(),
            input.clone(),
            actor.clone(),
            opts.clone(),
        );
        let r = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    this.add_links_tx(tx, &id_c, &input_c, &actor_c, &opts_c, None)
                        .await
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(r)
    }

    /// STAND-IN (note_entries: `NoteEntriesService` is not reachable from `TasksService`): writes one note entry on
    /// the task or its subtask, bumps `updatedAt`, records `note.added` and emits `task.changed` (+
    /// `subtask.changed`). `at` dates the entry and the activity row (a replayed hook write).
    pub async fn add_note_entry(
        &self,
        id: &str,
        input: &AddNoteInput,
        actor: &Actor,
        at: Option<&str>,
    ) -> Result<NoteEntry, AwmError> {
        let (this, id_c, input_c, actor_c, at_c) = (
            self.clone(),
            id.to_string(),
            input.clone(),
            actor.clone(),
            at.map(str::to_string),
        );
        let written = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let task = Self::must_get_task(tx.conn(), &id_c).await?;
                    let ts = now();
                    if let Some(sid) = &input_c.subtask_id {
                        match note_repo::subtask_ref(tx.conn(), sid).await? {
                            Some((t, Some(_))) if t == id_c => {
                                return Err(AwmError::not_found(
                                    "Subtask",
                                    sid,
                                    Some(DELETED_SUBTASK_HINT),
                                ));
                            }
                            Some((t, None)) if t == id_c => {}
                            _ => return Err(AwmError::not_found("Subtask", sid, None)),
                        }
                    }
                    let agent_name = match &actor_c.agent_id {
                        Some(a) => note_repo::agent_name(tx.conn(), a).await?,
                        None => None,
                    };
                    let (user_id, user_name) = human_user_columns(actor_c.agent_id.as_deref());
                    let row = NoteEntriesRow {
                        id: new_id(),
                        task_id: id_c.clone(),
                        subtask_id: input_c.subtask_id.clone(),
                        body: input_c.text.clone(),
                        agent_id: actor_c.agent_id.clone(),
                        agent_name,
                        created_at: at_c.clone().unwrap_or_else(|| ts.clone()),
                        user_id,
                        user_name,
                    };
                    note_repo::insert(tx.conn(), &row).await?;
                    repo::set_updated_at(tx.conn(), &id_c, &ts).await?;
                    if let Some(sid) = &row.subtask_id {
                        let cur = sql::subtask_updated_at(tx.conn(), sid)
                            .await?
                            .unwrap_or_else(|| ts.clone());
                        let stamp = subtask_stamp(&cur, at_c.as_deref(), &ts);
                        sql::set_subtask_updated_at(tx.conn(), sid, &stamp).await?;
                        let mut e =
                            ServerEvent::new(ServerEventType::SubtaskChanged, &task.project_id);
                        e.task_id = Some(id_c.clone());
                        e.subtask_id = Some(sid.clone());
                        tx.emit(e);
                    }
                    let mut i = RecordActivityInput::new(
                        task.project_id.clone(),
                        ActivityType::NoteAdded,
                        obj(json!({"text": input_c.text, "subtaskId": row.subtask_id, "entryId": row.id})),
                    );
                    i.task_id = Some(id_c.clone());
                    i.subtask_id = row.subtask_id.clone();
                    i.agent_id = actor_c.agent_id.clone();
                    i.created_at = at_c.clone();
                    this.activity
                        .record(tx, i, RecordActivityOptions::default())
                        .await?;
                    Self::emit_task(tx, &task.project_id, &id_c, Some(status_of(&task)?), None)
                        .await?;
                    Ok(NoteEntry {
                        id: row.id,
                        task_id: row.task_id,
                        subtask_id: row.subtask_id,
                        body: row.body,
                        agent_id: row.agent_id,
                        agent_name: row.agent_name,
                        user_id: row.user_id,
                        user_name: row.user_name,
                        created_at: row.created_at,
                    })
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(written)
    }

    /// `add_note_entry`, returning the task detail.
    pub async fn add_note(
        &self,
        id: &str,
        input: &AddNoteInput,
        actor: &Actor,
        at: Option<&str>,
    ) -> Result<TaskDetail, AwmError> {
        self.add_note_entry(id, input, actor, at).await?;
        self.must_get(id, Default::default()).await
    }
}

#[cfg(test)]
#[path = "lifecycle_tests.rs"]
mod lifecycle_tests;
