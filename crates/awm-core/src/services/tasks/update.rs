//! The update paths of the tasks service (`applyUpdate` and its callers in `tasks.ts`): `update`,
//! `update_with_handoff_overflow` (+ many), `set_field_value`, `move_task`, `bulk_update`, `move_tasks`,
//! `return_from_review`, and the pure handoff / DoD helpers (`normaliseSummary`, `dodOnStatusChange`,
//! `dodSummary`, `returnMessageText`).
//!
//! STAND-INs (services not ported yet, direct SQL in `awm_db::repo::tasks::update`) are at the bottom, marked.

use super::standins::{self as si};
use super::{
    TasksService, assert_criteria_gate, assert_known_dod_ids, assert_label_count,
    assert_review_gate, clip_utf16, dod_check_of, is_dod_status, obj,
};
use crate::errors::AwmError;
use crate::services::activity::{RecordActivityInput, RecordActivityOptions};
use crate::services::context::Actor;
use crate::services::handoff_overflow::{cut_summary_text, handoff_document};
use crate::services::note_versions::undo_data;
use crate::services::ordering::{OrderedRow, before_index, old_positions, plan_move, renumber};
use crate::services::request_user::{current_user, human_user_columns};
use crate::services::task_fields::{
    FieldCatalog, apply_field_changes, field_diff_payload, plan_field_changes, resolve_field_input,
};
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::tasks as repo;
use awm_db::repo::tasks::standins as ssql;
use awm_db::repo::tasks::update as sql;
use awm_db::rows::{TaskCommentsRow, TaskDocumentsRow, TasksRow};
use awm_db::sqlx::SqliteConnection;
use awm_shared::helpers::counters::compare_counter_values;
use awm_shared::model_a::{
    ActivityType, CustomField, DodCheck, DodItem, LINK_LIMITS, MESSAGE_TEXT_MAX, Status,
};
use awm_shared::model_b::{
    Retro, SUMMARY_TEXT_MAX, SummaryInput, SummaryOverflow, TaskDetail, TaskSummary,
};
use awm_shared::model_c::{
    BulkTasksResult, BulkUpdateTasksInput, MoveTaskInput, ReturnTaskInput, UpdateTaskInput,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

#[cfg(test)]
#[path = "update_tests.rs"]
mod update_tests;

/// Labels added and removed as (id, name), and the sorted label ids before the change.
type LabelDiff = (Vec<(String, String)>, Vec<(String, String)>, Vec<String>);

const MESSAGE_ACTIVITY_TEXT_MAX: usize = 200;
const COMMENT_EXCERPT_MAX: usize = 200;

/// The patchable columns in `PATCHABLE` order (the order of `changed` in `task.updated`).
const PATCHABLE: [&str; 13] = [
    "title",
    "description",
    "notes",
    "assignedAgentId",
    "position",
    "milestoneId",
    "sprintId",
    "priority",
    "estimate",
    "parentId",
    "dueDate",
    "budgetUsd",
    "appTypeId",
];

// --- pure helpers (top of tasks.ts)

/// A handoff as stored without author: trimmed texts, de-duplicated files, `retro` left out when empty.
#[derive(Debug, Clone, PartialEq)]
pub struct NormalisedSummary {
    pub changed: String,
    pub files: Vec<String>,
    pub remaining: String,
    pub retro: Option<Retro>,
}

impl NormalisedSummary {
    /// `{changed, files, remaining, retro?}` (the `task.handoff` payload).
    fn payload(&self) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("changed".into(), json!(self.changed));
        m.insert("files".into(), json!(self.files));
        m.insert("remaining".into(), json!(self.remaining));
        if let Some(r) = &self.retro {
            m.insert(
                "retro".into(),
                serde_json::to_value(r).unwrap_or(Value::Null),
            );
        }
        m
    }
}

/// Trims and de-duplicates `files` (order kept), trims the texts; `retro` is trimmed and left out when empty
/// (`normaliseSummary`).
pub fn normalise_summary(input: &SummaryInput) -> NormalisedSummary {
    let mut files: Vec<String> = Vec::new();
    for f in input
        .files
        .iter()
        .map(|f| f.trim())
        .filter(|f| !f.is_empty())
    {
        if !files.iter().any(|x| x == f) {
            files.push(f.to_string());
        }
    }
    let friction: Vec<String> = input
        .retro
        .iter()
        .flat_map(|r| r.friction.iter())
        .map(|f| f.trim().to_string())
        .filter(|f| !f.is_empty())
        .collect();
    let notes = input
        .retro
        .as_ref()
        .and_then(|r| r.notes.as_deref())
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    let retro = (!friction.is_empty() || !notes.is_empty()).then(|| Retro {
        friction,
        notes: (!notes.is_empty()).then_some(notes),
    });
    NormalisedSummary {
        changed: input.changed.trim().to_string(),
        files,
        remaining: input.remaining.trim().to_string(),
        retro,
    }
}

fn same_handoff(a: &TaskSummary, b: &NormalisedSummary) -> bool {
    a.changed == b.changed
        && a.remaining == b.remaining
        && a.files == b.files
        && serde_json::to_value(&a.retro).ok() == serde_json::to_value(&b.retro).ok()
}

/// The DoD check after a status change from `cur_status` to `to` (`dodOnStatusChange`, CONTRACT "Definition of
/// done"): becoming a DoD status snapshots `dod` with the `confirmed` ids ticked (unknown ids -> Conflict; no DoD
/// clears a stale check), leaving one clears it; `None` = unchanged, `Some(None)` = clear. `confirmed` `None` on
/// `in_review -> done` keeps the confirmations recorded with `in_review`.
pub fn dod_on_status_change(
    cur_status: Status,
    cur_check: Option<&DodCheck>,
    to: Status,
    dod: &[DodItem],
    confirmed: Option<&[String]>,
    ts: &str,
) -> Result<Option<Option<DodCheck>>, AwmError> {
    if is_dod_status(to) {
        assert_known_dod_ids(confirmed.unwrap_or_default(), dod)?;
        let carried: Vec<String> = match confirmed {
            Some(c) => c.to_vec(),
            None => match (cur_status, cur_check) {
                (Status::InReview, Some(check)) => check
                    .items
                    .iter()
                    .filter(|i| i.confirmed && dod.iter().any(|d| d.id == i.id))
                    .map(|i| i.id.clone())
                    .collect(),
                _ => Vec::new(),
            },
        };
        if !dod.is_empty() {
            return Ok(Some(Some(dod_check_of(dod, &carried, ts)?)));
        }
        return Ok(cur_check.is_some().then_some(None));
    }
    if is_dod_status(cur_status) && cur_check.is_some() {
        return Ok(Some(None));
    }
    Ok(None)
}

/// `dod {confirmed, total}` of a `task.status_changed` payload for a new DoD check (empty when there is none).
pub fn dod_summary(check: Option<&DodCheck>) -> Map<String, Value> {
    let mut m = Map::new();
    if let Some(c) = check {
        let confirmed = c.items.iter().filter(|i| i.confirmed).count();
        m.insert(
            "dod".into(),
            json!({"confirmed": confirmed, "total": c.items.len()}),
        );
    }
    m
}

/// The text of the direct message to the assignee of a task sent back from review (capped at MESSAGE_TEXT_MAX).
pub fn return_message_text(id: &str, title: &str, comment: &str) -> String {
    clip_utf16(
        &format!("Task #{id} \"{title}\" was sent back from review: {comment}"),
        MESSAGE_TEXT_MAX,
    )
}

/// `TESTS_GREEN_DOD_RE` (`/typecheck.*tests?.*green|tests?.*typecheck.*green/i`; `.` stops at a line break).
fn is_tests_green_item(text: &str) -> bool {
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

/// JSON of a serialisable value (null when it cannot be serialised).
macro_rules! tv {
    ($v:expr) => {
        serde_json::to_value($v).unwrap_or(Value::Null)
    };
}

/// `cur[key]` of the patchable keys (the Task shape: estimate parsed, the rest as stored).
fn cur_values(cur: &TasksRow) -> Map<String, Value> {
    let estimate: Value = cur
        .estimate
        .as_deref()
        .and_then(|e| serde_json::from_str(e).ok())
        .unwrap_or(Value::Null);
    obj(json!({
        "title": cur.title,
        "description": cur.description,
        "notes": cur.notes,
        "assignedAgentId": cur.assigned_agent_id,
        "position": cur.position,
        "milestoneId": cur.milestone_id,
        "sprintId": cur.sprint_id,
        "priority": cur.priority,
        "estimate": estimate,
        "parentId": cur.parent_id,
        "dueDate": cur.due_date,
        "budgetUsd": cur.budget_usd,
        "appTypeId": cur.app_type_id,
    }))
}

/// Writes one patched column (a key of PATCHABLE, value as in `cur_values`) into `row`.
fn set_column(row: &mut TasksRow, key: &str, v: &Value) {
    let s = || v.as_str().map(str::to_string);
    match key {
        "title" => row.title = s().unwrap_or_default(),
        "description" => row.description = s(),
        "notes" => row.notes = s(),
        "assignedAgentId" => row.assigned_agent_id = s(),
        "position" => row.position = v.as_i64().unwrap_or(row.position),
        "milestoneId" => row.milestone_id = s(),
        "sprintId" => row.sprint_id = s(),
        "priority" => row.priority = s().unwrap_or_default(),
        "estimate" => row.estimate = (!v.is_null()).then(|| v.to_string()),
        "parentId" => row.parent_id = s(),
        "dueDate" => row.due_date = s(),
        "budgetUsd" => row.budget_usd = v.as_f64(),
        "appTypeId" => row.app_type_id = s(),
        _ => {}
    }
}

/// An empty `UpdateTaskInput` (every field omitted).
pub(crate) fn empty_update() -> UpdateTaskInput {
    serde_json::from_value(json!({})).expect("UpdateTaskInput with no fields")
}

/// `<id>: <message>` with the error class kept (`eachTask`).
fn prefix_err(id: &str, e: AwmError) -> AwmError {
    let p = |m: String| format!("{id}: {m}");
    match e {
        AwmError::NotFound(m) => AwmError::NotFound(p(m)),
        AwmError::InvalidInput(m) => AwmError::InvalidInput(p(m)),
        AwmError::Forbidden(m) => AwmError::Forbidden(p(m)),
        AwmError::Conflict(m) => AwmError::Conflict(p(m)),
        AwmError::RateLimited {
            message,
            retry_after_sec,
        } => AwmError::RateLimited {
            message: p(message),
            retry_after_sec,
        },
        AwmError::Upstream { message, status } => AwmError::Upstream {
            message: p(message),
            status,
        },
        AwmError::Internal(m) => AwmError::Internal(p(m)),
    }
}

/// Distinct ids in input order.
fn distinct(ids: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for id in ids {
        if !out.contains(id) {
            out.push(id.clone());
        }
    }
    out
}

/// A project row in read order (`move`).
#[derive(Clone)]
struct OrderRow {
    id: String,
    status: String,
    position: i64,
}

impl OrderedRow for OrderRow {
    fn id(&self) -> &str {
        &self.id
    }
    fn position(&self) -> i64 {
        self.position
    }
}

impl TasksService {
    fn base_activity(
        project_id: &str,
        task_id: &str,
        actor: &Actor,
        kind: ActivityType,
        payload: Map<String, Value>,
    ) -> RecordActivityInput {
        let mut i = RecordActivityInput::new(project_id.to_string(), kind, payload);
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
            .await?;
        Ok(())
    }

    /// The body of `update` (doc there); runs inside the caller's transaction. `status_extra` is merged into the
    /// `task.status_changed` payload (`move` folds its `position {from, to}` in there). Returns false when nothing
    /// changed (no writes) (`applyUpdate`).
    pub(crate) async fn apply_update(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        raw: UpdateTaskInput,
        actor: &Actor,
        status_extra: Map<String, Value>,
    ) -> Result<bool, AwmError> {
        let cur = Self::must_get_task(tx.conn(), id).await?;
        let cur_status: Status = parse_enum!(&cur.status)?;
        let mut input = raw;
        // `parentId` may be a task key (`AWM-12`, CONTRACT "Task keys").
        if let Some(Some(p)) = &input.parent_id
            && !p.is_empty()
        {
            input.parent_id = Some(Some(Self::resolve_ref_on(tx.conn(), p).await?));
        }
        if let Some(Some(p)) = &input.parent_id {
            Self::assert_parent(tx.conn(), Some(&cur.id), &cur.project_id, p).await?;
        }
        if let Some(ids) = &input.blocked_by {
            self.set_dependencies(tx, &cur, ids, actor, true, None)
                .await?;
        }
        let conn = tx.conn();
        fn opt(v: &Option<Option<String>>) -> Option<Option<&str>> {
            v.as_ref().map(|o| o.as_deref())
        }
        let milestone_id = si::resolve_milestone_id(
            conn,
            &cur.project_id,
            opt(&input.milestone),
            opt(&input.milestone_id),
        )
        .await?;
        let sprint_id = si::resolve_sprint_id(
            conn,
            &cur.project_id,
            opt(&input.sprint),
            opt(&input.sprint_id),
            cur.sprint_id.as_deref(),
        )
        .await?;
        // The task's own app type (CONTRACT "App types"): `appType` (name) wins over `appTypeId`; null clears.
        let app_type_id = si::resolve_app_type(
            conn,
            &cur.project_id,
            opt(&input.app_type),
            opt(&input.app_type_id),
        )
        .await?;
        let cur_map = cur_values(&cur);
        let wanted = |key: &str| -> Option<Value> {
            let nullable = |v: &Option<Option<String>>| v.as_ref().map(|o| tv!(o));
            match key {
                "title" => input.title.as_ref().map(|v| tv!(v)),
                "description" => nullable(&input.description),
                "notes" => nullable(&input.notes),
                "assignedAgentId" => nullable(&input.assigned_agent_id),
                "position" => input.position.map(|p| json!(p)),
                "milestoneId" => nullable(&milestone_id),
                "sprintId" => nullable(&sprint_id),
                "priority" => input.priority.as_ref().map(|v| tv!(v)),
                "estimate" => input.estimate.as_ref().map(|v| tv!(v)),
                "parentId" => nullable(&input.parent_id),
                "dueDate" => nullable(&input.due_date),
                "budgetUsd" => input.budget_usd.map(|b| tv!(b)),
                "appTypeId" => nullable(&app_type_id),
                _ => None,
            }
        };
        let mut patch: Vec<(&'static str, Value)> = Vec::new();
        for key in PATCHABLE {
            let Some(value) = wanted(key) else { continue };
            let current = cur_map.get(key).cloned().unwrap_or(Value::Null);
            // JS `!==`: an estimate object never equals the stored one (only null === null).
            let differs = if key == "estimate" {
                !(value.is_null() && current.is_null())
            } else {
                value != current
            };
            if differs {
                patch.push((key, value));
            }
        }
        let patched = |key: &str| patch.iter().find(|(k, _)| *k == key).map(|(_, v)| v);
        // A paused agent or one with a stop request gets no new work (CONTRACT "Agent pause and stop").
        if let Some(a) = patched("assignedAgentId").and_then(Value::as_str)
            && !a.is_empty()
        {
            assert_agent_active_in(conn, a).await?;
        }
        if let Some(agent_id) = &actor.agent_id
            && patched("assignedAgentId").is_some()
        {
            // Agents must not take a task from a live other agent this way (CONTRACT "Claiming"); the UI may.
            let now_ms = chrono::Utc::now().timestamp_millis();
            if let Some(holder) = self.live_other_holder(conn, &cur, agent_id, now_ms).await? {
                return Err(AwmError::Conflict(format!(
                    "Task is held by {}; use claim_task",
                    holder.name
                )));
            }
        }
        let mut changed: Vec<String> = patch.iter().map(|(k, _)| (*k).to_string()).collect();
        // Labels REPLACE the set (`[]` clears); the name diff goes into the `task.updated` payload.
        let wanted_labels = si::resolve_labels(
            conn,
            &cur.project_id,
            input.labels.as_deref(),
            input.label_ids.as_deref(),
        )
        .await?;
        // (add, remove, before ids sorted)
        let mut label_diff: Option<LabelDiff> = None;
        if let Some(wanted) = &wanted_labels {
            assert_label_count(wanted.len())?;
            let current: Vec<(String, String)> = ssql::labels_of_task(conn, id)
                .await?
                .into_iter()
                .map(|(i, n, _)| (i, n))
                .collect();
            let add: Vec<(String, String)> = wanted
                .iter()
                .filter(|l| !current.iter().any(|c| c.0 == l.0))
                .cloned()
                .collect();
            let remove: Vec<(String, String)> = current
                .iter()
                .filter(|c| !wanted.iter().any(|l| l.0 == c.0))
                .cloned()
                .collect();
            if !add.is_empty() || !remove.is_empty() {
                let mut before: Vec<String> = current.iter().map(|c| c.0.clone()).collect();
                before.sort();
                label_diff = Some((add, remove, before));
                changed.push("labels".into());
            }
        }
        // Custom fields MERGE (only the named fields change; null clears); clearing a required value is a conflict.
        let catalog = field_catalog(conn, &cur.project_id, input.field_values.as_ref()).await?;
        let resolved = resolve_field_input(
            &catalog,
            &cur.project_id,
            input.field_values.as_ref(),
            input.fields.as_ref(),
        )?;
        let field_changes = match &resolved {
            Some(r) => plan_field_changes(conn, id, r, true).await?,
            None => Vec::new(),
        };
        if !field_changes.is_empty() {
            changed.push("fields".into());
        }
        let status_changed = input.status.is_some_and(|s| s != cur_status);
        let project = si::project_in(conn, &cur.project_id).await?;
        if status_changed {
            assert_review_gate(project.review_required, input.status, actor)?;
            let criteria: Vec<(String, bool)> = repo::criteria_of(conn, id)
                .await?
                .into_iter()
                .map(|c| (c.text, c.done))
                .collect();
            assert_criteria_gate(project.require_criteria, input.status, actor, &criteria)?;
        }
        // Definition of done (`done`, and `in_review` with the review gate): None = leave dod_check as is.
        let cur_check: Option<DodCheck> = match cur.dod_check.as_deref() {
            Some(d) => parse_json!(d)?,
            None => None,
        };
        let mut dod_value: Option<Option<DodCheck>> = None;
        let mut dod_auto_confirmed: Vec<String> = Vec::new();
        let confirmed: Option<Vec<String>> = input.dod_confirmed.as_deref().map(distinct);
        if confirmed.is_some() && !is_dod_status(input.status.unwrap_or(cur_status)) {
            return Err(AwmError::Conflict(format!(
                "dodConfirmed only applies when the task is or becomes done{}",
                if project.review_required {
                    " or in_review"
                } else {
                    ""
                }
            )));
        }
        if let (true, Some(to)) = (status_changed, input.status) {
            // Approving a task in review without dodConfirmed keeps the confirmations recorded with in_review.
            let dod: &[DodItem] = if is_dod_status(to) {
                &project.definition_of_done
            } else {
                &[]
            };
            dod_value = dod_on_status_change(
                cur_status,
                cur_check.as_ref(),
                to,
                dod,
                confirmed.as_deref(),
                &now(),
            )?;
            // Reported checks confirm the "typecheck + tests green" item on their own when both newest runs passed.
            if let Some(Some(check)) = &mut dod_value
                && is_dod_status(to)
            {
                let open: Vec<(String, String)> = check
                    .items
                    .iter()
                    .filter(|i| !i.confirmed)
                    .map(|i| (i.id.clone(), i.text.clone()))
                    .collect();
                let auto = auto_confirmable_dod_ids(conn, id, &open).await?;
                if !auto.is_empty() {
                    for item in &mut check.items {
                        if auto.contains(&item.id) {
                            item.confirmed = true;
                        }
                    }
                    dod_auto_confirmed = auto;
                }
            }
        } else if let Some(confirmed) = &confirmed {
            // Already done / in review: replace the confirmed set (validated against the snapshot), or take it now.
            if let Some(stored) = &cur_check {
                let items: Vec<DodItem> = stored
                    .items
                    .iter()
                    .map(|i| DodItem {
                        id: i.id.clone(),
                        text: i.text.clone(),
                    })
                    .collect();
                let next = dod_check_of(&items, confirmed, &now())?;
                if next
                    .items
                    .iter()
                    .zip(&stored.items)
                    .any(|(a, b)| a.confirmed != b.confirmed)
                {
                    dod_value = Some(Some(next));
                }
            } else {
                let dod = &project.definition_of_done;
                assert_known_dod_ids(confirmed, dod)?;
                if !dod.is_empty() {
                    dod_value = Some(Some(dod_check_of(dod, confirmed, &now())?));
                }
            }
            if dod_value.is_some() {
                changed.push("dodCheck".into());
            }
        }
        // Summary: null clears (task.updated {changed: ['summary']}); an object writes a new handoff unless it equals
        // the stored one (task.handoff).
        let mut summary_value: Option<Option<String>> = None;
        let mut handoff: Option<NormalisedSummary> = None;
        match &input.summary {
            Some(None) => {
                if cur.summary.is_some() {
                    summary_value = Some(None);
                    changed.push("summary".into());
                }
            }
            Some(Some(s)) => {
                let next = normalise_summary(s);
                let stored: Option<TaskSummary> = cur
                    .summary
                    .as_deref()
                    .and_then(|s| serde_json::from_str(s).ok());
                if stored.as_ref().is_none_or(|st| !same_handoff(st, &next)) {
                    let agent_id = actor.agent_id.clone();
                    let agent_name = match &agent_id {
                        Some(a) => awm_db::repo::activity::agent_name(conn, a).await?,
                        None => None,
                    };
                    let (user_id, user_name) = human_user_columns(agent_id.as_deref());
                    let stamped = TaskSummary {
                        changed: next.changed.clone(),
                        files: next.files.clone(),
                        remaining: next.remaining.clone(),
                        retro: next.retro.clone(),
                        agent_id,
                        agent_name,
                        user_id,
                        user_name,
                        created_at: now(),
                    };
                    summary_value = Some(Some(to_json!(&stamped)?));
                    handoff = Some(next);
                }
            }
            None => {}
        }
        // Links: files/commits REPLACE the lists; a new handoff's files are merged into the files (up to the cap).
        let prev_files: Vec<String> = parse_json!(&cur.files)?;
        let prev_commits: Vec<String> = parse_json!(&cur.commits)?;
        let (mut next_files, mut next_commits) = (prev_files.clone(), prev_commits.clone());
        let handoff_files = handoff
            .as_ref()
            .map(|h| h.files.clone())
            .unwrap_or_default();
        let replacing = input.files.is_some() || input.commits.is_some();
        if replacing || !handoff_files.is_empty() {
            let root = si::root_paths_of(conn, &cur.project_id).await?;
            if let Some(f) = &input.files {
                next_files = si::merge_files(&[], f, &root);
            }
            if let Some(c) = &input.commits {
                next_commits = si::merge_commits(&[], c);
            }
            if !handoff_files.is_empty() {
                let limit = next_files.len().max(LINK_LIMITS.files_per_entity);
                next_files = si::merge_files(&next_files, &handoff_files, &root);
                next_files.truncate(limit);
            }
        }
        // PRs: `prs` REPLACES the task's list; the diff joins the same `links.changed`.
        let cur_prs: Vec<String> = parse_json!(&cur.prs)?;
        let next_prs = match &input.prs {
            Some(p) => si::merge_prs(&[], p),
            None => cur_prs.clone(),
        };
        let minus = |a: &[String], b: &[String]| -> Vec<String> {
            a.iter().filter(|x| !b.contains(x)).cloned().collect()
        };
        let prs_added = minus(&next_prs, &cur_prs);
        let prs_removed = minus(&cur_prs, &next_prs);
        let prs_changed = !prs_added.is_empty() || !prs_removed.is_empty();
        let files_added = minus(&next_files, &prev_files);
        let files_removed = minus(&prev_files, &next_files);
        let commits_added = minus(&next_commits, &prev_commits);
        let commits_removed = minus(&prev_commits, &next_commits);
        let file_links_changed = !files_added.is_empty()
            || !commits_added.is_empty()
            || !files_removed.is_empty()
            || !commits_removed.is_empty();
        let links_changed = file_links_changed || prs_changed;

        // Archiving: archived => done. Evaluated against the resulting status (status is applied first).
        let next_status = if status_changed {
            input.status.unwrap_or(cur_status)
        } else {
            cur_status
        };
        if input.archived == Some(true) && next_status != Status::Done {
            return Err(AwmError::Conflict(format!(
                "Only done tasks can be archived (status: {})",
                enum_str!(&next_status)
            )));
        }
        // (archived_at, activity type, payload)
        let archive: Option<(Option<String>, ActivityType, Value)> =
            if cur.archived_at.is_some() && next_status != Status::Done {
                Some((
                    None,
                    ActivityType::TaskUnarchived,
                    json!({"reason": "reopened"}),
                ))
            } else if cur.archived_at.is_some() && input.archived == Some(false) {
                Some((
                    None,
                    ActivityType::TaskUnarchived,
                    json!({"reason": "manual"}),
                ))
            } else if cur.archived_at.is_none() && input.archived == Some(true) {
                Some((
                    Some(now()),
                    ActivityType::TaskArchived,
                    json!({"auto": false}),
                ))
            } else {
                None
            };

        if changed.is_empty()
            && !status_changed
            && handoff.is_none()
            && !links_changed
            && archive.is_none()
        {
            return Ok(false);
        }
        if status_changed && input.status == Some(Status::InProgress) {
            si::assert_ready(conn, id, actor.agent_id.as_deref(), None).await?;
        }
        // Notes history: keep the text being replaced or cleared (no-op when it was empty).
        let notes_version_id = if patched("notes").is_some() {
            snapshot_notes(conn, id, cur.notes.as_deref(), actor).await?
        } else {
            None
        };

        let mut next = cur.clone();
        for (k, v) in &patch {
            set_column(&mut next, k, v);
        }
        if status_changed {
            next.status = enum_str!(&next_status);
        }
        if let Some(s) = &summary_value {
            next.summary = s.clone();
        }
        if file_links_changed {
            next.files = to_json!(&next_files)?;
            next.commits = to_json!(&next_commits)?;
        }
        if prs_changed {
            next.prs = to_json!(&next_prs)?;
        }
        if let Some(d) = &dod_value {
            next.dod_check = match d {
                Some(c) => Some(to_json!(c)?),
                None => None,
            };
        }
        if let Some((at, _, _)) = &archive {
            next.archived_at = at.clone();
        }
        next.updated_at = now();
        sql::update_row(conn, &next).await?;
        if prs_changed {
            let ts = now();
            for url in &prs_added {
                sql::pr_source_relink(conn, id, url, &ts).await?;
            }
            for url in &prs_removed {
                sql::pr_source_mark_removed(conn, id, url, &ts).await?;
            }
        }
        if let Some((add, remove, _)) = &label_diff {
            for (l, _) in remove {
                sql::delete_task_label(conn, id, l).await?;
            }
            let ts = now();
            for (l, _) in add {
                repo::insert_task_label(conn, id, l, &ts).await?;
            }
        }
        if !field_changes.is_empty() {
            apply_field_changes(conn, id, &field_changes, &now()).await?;
        }

        let pid = cur.project_id.clone();
        let act = |kind, payload| Self::base_activity(&pid, id, actor, kind, payload);
        if status_changed {
            let mut p = obj(json!({"from": cur.status, "to": enum_str!(&next_status)}));
            p.extend(dod_summary(dod_value.as_ref().and_then(Option::as_ref)));
            if !dod_auto_confirmed.is_empty() {
                p.insert("dodAutoConfirmed".into(), json!(dod_auto_confirmed));
            }
            p.extend(status_extra);
            self.record(tx, act(ActivityType::TaskStatusChanged, p))
                .await?;
        }
        if links_changed {
            let side = |files: &[String], commits: &[String], prs: &[String]| {
                let mut m = obj(json!({"files": files, "commits": commits}));
                if !prs.is_empty() {
                    m.insert("prs".into(), json!(prs));
                }
                Value::Object(m)
            };
            let mut before = obj(json!({"files": prev_files, "commits": prev_commits}));
            if prs_changed {
                before.insert("prs".into(), json!(cur_prs));
            }
            let p = obj(json!({
                "subtaskId": null,
                "added": side(&files_added, &commits_added, &prs_added),
                "removed": side(&files_removed, &commits_removed, &prs_removed),
                "before": before,
            }));
            self.record(tx, act(ActivityType::LinksChanged, p)).await?;
        }
        if let Some(h) = &handoff {
            self.record(tx, act(ActivityType::TaskHandoff, h.payload()))
                .await?;
        }
        if !changed.is_empty() {
            let mut p = Map::new();
            p.insert("changed".into(), json!(changed));
            if let Some((add, remove, _)) = &label_diff {
                let names =
                    |v: &[(String, String)]| v.iter().map(|l| l.1.clone()).collect::<Vec<_>>();
                p.insert(
                    "labels".into(),
                    json!({"added": names(add), "removed": names(remove)}),
                );
            }
            if !field_changes.is_empty() {
                p.insert(
                    "fields".into(),
                    Value::Object(field_diff_payload(&field_changes)),
                );
            }
            for key in ["milestoneId", "sprintId", "parentId", "appTypeId"] {
                if let Some(to) = patched(key) {
                    let from = cur_map.get(key).cloned().unwrap_or(Value::Null);
                    p.insert(key.into(), json!({"from": from, "to": to}));
                }
            }
            // Time travel undoes the row with the replaced values (the label set as `before.labels`, ids).
            let keys: Vec<&str> = patch.iter().map(|(k, _)| *k).collect();
            let mut undo = undo_data(&cur_map, &keys, notes_version_id.as_deref());
            let mut extend_before = |k: &str, v: Value| {
                if let Some(Value::Object(b)) = undo.get_mut("before") {
                    b.insert(k.into(), v);
                } else {
                    undo.insert("before".into(), json!({k: v}));
                }
            };
            if let Some((_, _, before)) = &label_diff {
                extend_before("labels", json!(before));
            }
            if !field_changes.is_empty() {
                let mut f = Map::new();
                for c in &field_changes {
                    f.insert(c.field.id.clone(), field_json(c.from.as_ref()));
                }
                extend_before("fields", Value::Object(f));
            }
            p.extend(undo);
            self.record(tx, act(ActivityType::TaskUpdated, p)).await?;
        }
        if let Some((_, kind, payload)) = archive {
            self.record(tx, act(kind, obj(payload))).await?;
        }
        Self::emit_task(tx, &pid, id, Some(next_status), Some(cur_status)).await?;
        // The parent shows the child's status / title in its progress and children list; a move changes both parents.
        if status_changed || patched("title").is_some() || patched("parentId").is_some() {
            Self::emit_parent(tx, &pid, cur.parent_id.as_deref()).await?;
        }
        if let Some(p) = patched("parentId").and_then(Value::as_str) {
            Self::emit_parent(tx, &pid, Some(p)).await?;
        }
        // An epic's descendants inherit its app type on read (CONTRACT "App types"): every card may change.
        if patched("appTypeId").is_some() && sql::has_child(tx.conn(), id).await? {
            tx.emit(ServerEvent::new(ServerEventType::TaskChanged, pid.clone()));
        }
        // The project-wide decision log shows linked task titles; it refetches on decision.changed only.
        if patched("title").is_some() && sql::has_decision(tx.conn(), id).await? {
            tx.emit(ServerEvent::new(
                ServerEventType::DecisionChanged,
                pid.clone(),
            ));
        }
        // Agent cleanup (CONTRACT "Agent cleanup"), last: the assignee's last open task is done -> remove it; the
        // assignee got an open task (assigned, or reopened from done / sent back from review) -> restore it.
        let assigned: Option<String> = match patched("assignedAgentId") {
            Some(v) => v.as_str().map(str::to_string),
            None => cur.assigned_agent_id.clone(),
        };
        if status_changed && next_status == Status::Done {
            self.cancel_open_questions(tx, &cur, actor).await?;
            self.release_reservations(tx, &cur, actor).await?;
            self.release_done_task_paths(tx, &cur, actor).await?;
            self.agents
                .remove_after_task_done(tx, id, &pid, assigned.as_deref())
                .await?;
        } else if let Some(a) = assigned.as_deref().filter(|a| !a.is_empty())
            && next_status != Status::Done
            && next_status != Status::InReview
            && (patched("assignedAgentId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
                || (status_changed && matches!(cur_status, Status::Done | Status::InReview)))
        {
            self.agents.restore_if_working(tx, a).await?;
        }
        // Crossing the done boundary changes the readiness of the tasks waiting on this one.
        if status_changed && (cur_status == Status::Done || next_status == Status::Done) {
            Self::emit_dependents(tx, &cur).await?;
        }
        Ok(true)
    }

    /// Partial update (CONTRACT "Tasks"): `status`, `title`, `notes`, labels (replace), custom fields (merge),
    /// summary, links (replace), DoD confirmations, archiving, parent, dependencies, ... in one IMMEDIATE
    /// transaction; nothing changed -> no writes. Records `task.status_changed`, `links.changed`, `task.handoff`,
    /// `task.updated`, `task.archived` / `task.unarchived` (in that order) and emits `task.changed`.
    pub async fn update(
        &self,
        id: &str,
        input: UpdateTaskInput,
        actor: &Actor,
    ) -> Result<TaskDetail, AwmError> {
        // Touch first: becoming done may remove the actor (CONTRACT "Agent cleanup"), which a later touch would undo.
        self.touch(actor).await?;
        let (this, id_c, actor_c) = (self.clone(), id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    this.apply_update(tx, &id_c, input, &actor_c, Map::new())
                        .await
                })
            })
            .await?;
        self.must_get(id, Default::default()).await
    }

    /// The write of `updateWithHandoffOverflow` inside the caller's transaction.
    pub(crate) async fn update_overflow_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        input: UpdateTaskInput,
        actor: &Actor,
    ) -> Result<Option<SummaryOverflow>, AwmError> {
        let full = match &input.summary {
            Some(Some(s))
                if s.changed.encode_utf16().count() > SUMMARY_TEXT_MAX
                    || s.remaining.encode_utf16().count() > SUMMARY_TEXT_MAX =>
            {
                s.clone()
            }
            _ => {
                self.apply_update(tx, id, input, actor, Map::new()).await?;
                return Ok(None);
            }
        };
        let date = now()[..10].to_string();
        let name = format!("handoff-{date}.md");
        let mut cut = input;
        cut.summary = Some(Some(SummaryInput {
            changed: cut_summary_text(&full.changed, &name),
            remaining: cut_summary_text(&full.remaining, &name),
            ..full.clone()
        }));
        self.apply_update(tx, id, cut, actor, Map::new()).await?;
        let content = handoff_document(&date, &full.changed, &full.remaining, &full.files);
        let document_id = self.attach_document(tx, id, &name, &content, actor).await?;
        Ok(Some(SummaryOverflow { document_id, name }))
    }

    /// MCP `update_task`: like `update`, but `summary.changed` / `remaining` may exceed SUMMARY_TEXT_MAX. A field over
    /// the limit is cut (pointer line to the document) and the full handoff is attached as task document
    /// `handoff-<UTC date>.md`, in the same transaction as the update.
    pub async fn update_with_handoff_overflow(
        &self,
        id: &str,
        input: UpdateTaskInput,
        actor: &Actor,
    ) -> Result<(TaskDetail, Option<SummaryOverflow>), AwmError> {
        self.touch(actor).await?;
        let (this, id_c, actor_c) = (self.clone(), id.to_string(), actor.clone());
        let overflow = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move { this.update_overflow_in(tx, &id_c, input, &actor_c).await })
            })
            .await?;
        Ok((self.must_get(id, Default::default()).await?, overflow))
    }

    /// MCP `update_task` with `taskIds` (CONTRACT "Bulk edits over MCP"): `update_with_handoff_overflow` on every
    /// id, in input order (duplicates dropped), in ONE IMMEDIATE transaction: all or nothing. An error names the
    /// failing task (`<id>: <message>`, same class).
    pub async fn update_many_with_handoff_overflow(
        &self,
        ids: &[String],
        input: UpdateTaskInput,
        actor: &Actor,
    ) -> Result<Vec<(TaskDetail, Option<SummaryOverflow>)>, AwmError> {
        self.touch(actor).await?;
        let ids = distinct(ids);
        let (this, ids_c, actor_c) = (self.clone(), ids.clone(), actor.clone());
        let overflows = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let mut out = Vec::new();
                    for id in &ids_c {
                        let r = this
                            .update_overflow_in(tx, id, input.clone(), &actor_c)
                            .await;
                        out.push(r.map_err(|e| prefix_err(id, e))?);
                    }
                    Ok(out)
                })
            })
            .await?;
        let mut out = Vec::new();
        for (id, o) in ids.iter().zip(overflows) {
            out.push((self.must_get(id, Default::default()).await?, o));
        }
        Ok(out)
    }

    /// Sets (or with null / '' / [] clears) one custom field value on one task, by field name (any case) and option
    /// names (MCP `set_field`): exactly `update(task_id, {fields: {name: value}})`.
    pub async fn set_field_value(
        &self,
        task_id: &str,
        field_name: &str,
        value: Value,
        actor: &Actor,
    ) -> Result<TaskDetail, AwmError> {
        let mut input = empty_update();
        input.fields = Some(BTreeMap::from([(field_name.to_string(), value)]));
        self.update(task_id, input, actor).await
    }

    /// Moves the task in the project-wide order and optionally into another status (CONTRACT "Reordering"), in one
    /// IMMEDIATE transaction (`move`). The task goes in front of `before_id`; with `status`, `before_id` must have that
    /// status. A null / stale `before_id` appends: after the last task of the target status when `status` is given
    /// (end of the list when there is none), else at the end. Every task of the project is renumbered 1..N (only
    /// changed rows are written). A status change goes through `update` and logs one `task.status_changed` with
    /// `position {from, to}` (+ `positions`) folded in; a same-status move logs `task.updated {changed: ['position'],
    /// from, to, positions}`. Nothing changed -> no writes.
    pub async fn move_task(
        &self,
        id: &str,
        input: MoveTaskInput,
        actor: &Actor,
    ) -> Result<TaskDetail, AwmError> {
        self.touch(actor).await?; // first, like `update`
        let (this, id_c, actor_c) = (self.clone(), id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let (id, actor) = (id_c.as_str(), &actor_c);
                    let cur = Self::must_get_task(tx.conn(), id).await?;
                    let cur_status: Status = parse_enum!(&cur.status)?;
                    let target = input.status.unwrap_or(cur_status);
                    let target_s = enum_str!(&target);
                    let rows: Vec<OrderRow> = sql::order_rows(tx.conn(), &cur.project_id)
                        .await?
                        .into_iter()
                        .map(|(id, status, position)| OrderRow {
                            id,
                            status,
                            position,
                        })
                        .collect();
                    let before = input.before_id.clone().flatten();
                    let plan = plan_move(&rows, id, |rest| {
                        if input.status.is_none() {
                            return before_index(rest, before.as_deref(), |_| true);
                        }
                        let at = before_index(rest, before.as_deref(), |r| r.status == target_s);
                        if (at as usize) < rest.len() {
                            return at;
                        }
                        match rest.iter().rposition(|r| r.status == target_s) {
                            Some(i) => i as i64 + 1,
                            None => rest.len() as i64,
                        }
                    })
                    .ok_or_else(|| AwmError::not_found("Task", id, None))?;
                    let status_changed = target != cur_status;
                    let order_changed = plan.to != plan.from;
                    if !status_changed && !order_changed {
                        return Ok(());
                    }
                    // Old positions of every renumbered row (siblings included): time travel undoes the move.
                    let rewritten = renumber(&plan.next);
                    for r in &rewritten {
                        sql::set_position(tx.conn(), &r.id, r.new).await?;
                    }
                    let positions = old_positions(&rewritten);
                    let position = json!({"from": plan.from + 1, "to": plan.to + 1});
                    if status_changed {
                        let mut extra = Map::new();
                        if order_changed {
                            extra.insert("position".into(), position);
                        }
                        if !positions.is_empty() {
                            extra.insert("positions".into(), Value::Object(positions));
                        }
                        let mut upd = empty_update();
                        upd.status = Some(target);
                        this.apply_update(tx, id, upd, actor, extra).await?;
                        return Ok(());
                    }
                    repo::set_updated_at(tx.conn(), id, &now()).await?;
                    let mut p = obj(json!({"changed": ["position"]}));
                    p.extend(obj(position));
                    p.insert("positions".into(), Value::Object(positions));
                    this.record(
                        tx,
                        Self::base_activity(
                            &cur.project_id,
                            id,
                            actor,
                            ActivityType::TaskUpdated,
                            p,
                        ),
                    )
                    .await?;
                    Self::emit_task(tx, &cur.project_id, id, Some(cur_status), None).await
                })
            })
            .await?;
        self.must_get(id, Default::default()).await
    }

    /// Applies `input.patch` to every task in `input.ids` of the project in ONE transaction (CONTRACT "Bulk update"):
    /// each task goes through the `update` path; any failure writes nothing. Labels are added / removed per task;
    /// custom field values MERGE. Returns the ids of the tasks that changed.
    pub async fn bulk_update(
        &self,
        project_id: &str,
        input: BulkUpdateTasksInput,
        actor: &Actor,
    ) -> Result<BulkTasksResult, AwmError> {
        self.touch(actor).await?;
        let (this, pid, actor_c) = (self.clone(), project_id.to_string(), actor.clone());
        let changed = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    si::project_in(tx.conn(), &pid).await?;
                    let mut targets = Vec::new();
                    for id in distinct(&input.ids) {
                        let t = Self::must_get_task(tx.conn(), &id).await?;
                        if t.project_id != pid {
                            return Err(AwmError::Conflict(format!(
                                "Task #{id} belongs to another project"
                            )));
                        }
                        targets.push(t);
                    }
                    let p = &input.patch;
                    // Resolved once: an unknown / foreign label fails before any task is written.
                    let add: Vec<String> = match &p.add_label_ids {
                        Some(ids) => si::resolve_label_ids(tx.conn(), &pid, ids)
                            .await?
                            .into_iter()
                            .map(|l| l.0)
                            .collect(),
                        None => Vec::new(),
                    };
                    let remove: Vec<String> = p.remove_label_ids.clone().unwrap_or_default();
                    let mut changed = Vec::new();
                    for t in targets {
                        let mut upd = empty_update();
                        upd.status = p.status;
                        upd.priority = p.priority;
                        upd.assigned_agent_id = p.assigned_agent_id.clone();
                        upd.milestone_id = p.milestone_id.clone();
                        upd.sprint_id = p.sprint_id.clone();
                        upd.estimate = p.estimate;
                        upd.due_date = p.due_date.clone();
                        upd.archived = p.archived;
                        upd.field_values = p.field_values.clone();
                        upd.fields = p.fields.clone();
                        upd.parent_id = p.parent_id.clone();
                        if !add.is_empty() || !remove.is_empty() {
                            let mut ids: Vec<String> = ssql::labels_of_task(tx.conn(), &t.id)
                                .await?
                                .into_iter()
                                .map(|l| l.0)
                                .collect();
                            ids.extend(add.iter().cloned());
                            upd.label_ids = Some(
                                distinct(&ids)
                                    .into_iter()
                                    .filter(|id| !remove.contains(id))
                                    .collect(),
                            );
                        }
                        if this
                            .apply_update(tx, &t.id, upd, &actor_c, Map::new())
                            .await?
                        {
                            changed.push(t.id);
                        }
                    }
                    Ok(changed)
                })
            })
            .await?;
        Ok(BulkTasksResult { changed })
    }

    /// `move_tasks` inside the caller's transaction (`sprints.complete` nests it).
    pub(crate) async fn move_tasks_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        ids: &[String],
        sprint_id: Option<&str>,
        actor: &Actor,
    ) -> Result<Vec<String>, AwmError> {
        let mut moved = Vec::new();
        for id in ids {
            let cur = Self::must_get_task(tx.conn(), id).await?;
            if cur.sprint_id.as_deref() == sprint_id {
                continue;
            }
            let mut upd = empty_update();
            upd.sprint_id = Some(sprint_id.map(str::to_string));
            if self.apply_update(tx, id, upd, actor, Map::new()).await? {
                moved.push(id.clone());
            }
        }
        Ok(moved)
    }

    /// Moves the tasks in `ids` into sprint `sprint_id` (`None` = the backlog) through the `update` path; tasks
    /// already there are skipped. Only the target is guarded. No agent heartbeat. Returns the ids of the moved tasks.
    pub async fn move_tasks(
        &self,
        ids: &[String],
        sprint_id: Option<&str>,
        actor: &Actor,
    ) -> Result<Vec<String>, AwmError> {
        let (this, ids, sprint, actor) = (
            self.clone(),
            ids.to_vec(),
            sprint_id.map(str::to_string),
            actor.clone(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    this.move_tasks_in(tx, &ids, sprint.as_deref(), &actor)
                        .await
                })
            })
            .await
    }

    /// Sends a task in review back (CONTRACT "Review gate"), human only (an agent -> Conflict), in one IMMEDIATE
    /// transaction: `in_review` -> `in_progress` through `update`, the comment as a note entry (`note.added`) and as a
    /// task comment (`comment.added`), a direct message from the human to the assignee (`message.posted`; none when
    /// unassigned) and `task.returned {comment, toAgentId, entryId, commentId, messageId}`. The assignee is kept.
    pub async fn return_from_review(
        &self,
        id: &str,
        input: ReturnTaskInput,
        actor: &Actor,
    ) -> Result<TaskDetail, AwmError> {
        let (this, id_c, actor_c) = (self.clone(), id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let (id, actor) = (id_c.as_str(), &actor_c);
                    if actor.is_agent() {
                        return Err(AwmError::Conflict(
                            "Only a human can send a task back from review".into(),
                        ));
                    }
                    let cur = Self::must_get_task(tx.conn(), id).await?;
                    if cur.status != "in_review" {
                        return Err(AwmError::Conflict(format!(
                            "Task is not in review (status: {})",
                            cur.status
                        )));
                    }
                    let mut upd = empty_update();
                    upd.status = Some(Status::InProgress);
                    this.apply_update(tx, id, upd, actor, Map::new()).await?;
                    let pid = cur.project_id.clone();
                    let text = format!("**Sent back from review:** {}", input.comment);
                    let entry_id = add_note_entry(tx.conn(), id, &text, actor).await?;
                    this.record(
                        tx,
                        Self::base_activity(
                            &pid,
                            id,
                            actor,
                            ActivityType::NoteAdded,
                            obj(json!({"text": text, "subtaskId": null, "entryId": entry_id})),
                        ),
                    )
                    .await?;
                    let comment_id = this.add_comment(tx, &cur, &text, actor).await?;
                    let message_id = match &cur.assigned_agent_id {
                        Some(to) => Some(
                            this.post_message(
                                tx,
                                &pid,
                                to,
                                &return_message_text(id, &cur.title, &input.comment),
                            )
                            .await?,
                        ),
                        None => None,
                    };
                    this.record(
                        tx,
                        Self::base_activity(
                            &pid,
                            id,
                            actor,
                            ActivityType::TaskReturned,
                            obj(json!({
                                "comment": input.comment,
                                "toAgentId": cur.assigned_agent_id,
                                "entryId": entry_id,
                                "commentId": comment_id,
                                "messageId": message_id,
                            })),
                        ),
                    )
                    .await?;
                    Self::emit_task(tx, &pid, id, Some(Status::InProgress), None).await
                })
            })
            .await?;
        self.must_get(id, Default::default()).await
    }
}

/// A stored field value as JSON (`before.fields`), null when unset.
fn field_json(v: Option<&awm_shared::model_a::FieldValue>) -> Value {
    match v {
        None => Value::Null,
        Some(awm_shared::model_a::FieldValue::Number(n)) if n.fract() == 0.0 && n.abs() < 1e15 => {
            Value::from(*n as i64)
        }
        Some(v) => tv!(v),
    }
}

// --- STAND-INs (services not ported yet; SQL in awm_db::repo::tasks::update)

/// STAND-IN (fields service: allOf / get): the project's fields plus the fields `field_values` names by id (a
/// foreign id must reach `resolve_field_input` to get its Conflict).
pub(super) async fn field_catalog(
    conn: &mut SqliteConnection,
    project_id: &str,
    field_values: Option<&BTreeMap<String, Value>>,
) -> Result<FieldCatalog, AwmError> {
    let mut rows = sql::project_fields(conn, project_id).await?;
    for id in field_values.into_iter().flat_map(BTreeMap::keys) {
        if !rows.iter().any(|r| &r.id == id)
            && let Some(r) = sql::field_by_id(conn, id).await?
        {
            rows.push(r);
        }
    }
    let fields = rows
        .into_iter()
        .map(|r| {
            Ok(CustomField {
                field_type: parse_enum!(&r.r#type)?,
                options: parse_json!(&r.options)?,
                id: r.id,
                project_id: r.project_id,
                name: r.name,
                on_card: r.on_card,
                in_list: r.in_list,
                filterable: r.filterable,
                required: r.required,
                position: r.position,
                archived_at: r.archived_at,
                created_at: r.created_at,
                updated_at: r.updated_at,
            })
        })
        .collect::<Result<Vec<_>, AwmError>>()?;
    Ok(FieldCatalog(fields))
}

/// STAND-IN (checks: autoConfirmableDodIds): ids of the open `(id, text)` items matching TESTS_GREEN_DOD_RE when
/// the task's newest test and typecheck runs both passed.
async fn auto_confirmable_dod_ids(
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
        if sql::latest_check_status(conn, task_id, kind)
            .await?
            .as_deref()
            != Some("passed")
        {
            return Ok(Vec::new());
        }
    }
    Ok(matching)
}

/// STAND-IN (agents: an in-transaction `assertAgentActive`; `AgentsService::assert_agent_active` reads through the
/// pool, which a `:memory:` database cannot do inside a transaction). Same messages.
async fn assert_agent_active_in(
    conn: &mut SqliteConnection,
    agent_id: &str,
) -> Result<(), AwmError> {
    let agent = awm_db::repo::agents::get(conn, agent_id)
        .await?
        .map(si::agent_of)
        .ok_or_else(|| AwmError::not_found("Agent", agent_id, None))?;
    let tail = |v: &Option<String>, sep: &str| {
        v.as_deref()
            .filter(|s| !s.is_empty())
            .map_or_else(String::new, |s| format!("{sep}{s}"))
    };
    if agent.stop_requested_at.is_some() {
        return Err(AwmError::Conflict(format!(
            "Agent {} has a stop request{}; hand your task back with release_task and close this turn",
            agent.name,
            tail(&agent.stop_reason, ": ")
        )));
    }
    if agent.paused_at.is_some() {
        return Err(AwmError::Conflict(format!(
            "Agent {} is paused{}{}; wait until a human resumes it",
            agent.name,
            tail(&agent.paused_by, " by "),
            tail(&agent.pause_reason, ": ")
        )));
    }
    Ok(())
}

/// STAND-IN (note_versions: `NoteVersionsService::snapshot`; TasksService holds no handle to it yet): the same
/// insert + prune through its repo.
async fn snapshot_notes(
    conn: &mut SqliteConnection,
    task_id: &str,
    previous: Option<&str>,
    actor: &Actor,
) -> Result<Option<String>, AwmError> {
    use awm_db::repo::note_versions as nv;
    let Some(previous) = previous.filter(|p| !p.trim().is_empty()) else {
        return Ok(None);
    };
    let agent_name = match &actor.agent_id {
        Some(id) => nv::agent_name(conn, id).await?,
        None => None,
    };
    let (user_id, user_name) = human_user_columns(actor.agent_id.as_deref());
    let row = awm_db::rows::NoteVersionsRow {
        id: new_id(),
        task_id: task_id.to_string(),
        subtask_id: None,
        body: previous.to_string(),
        agent_id: actor.agent_id.clone(),
        agent_name,
        created_at: now(),
        user_id,
        user_name,
    };
    nv::insert(conn, &row).await?;
    nv::prune(
        conn,
        task_id,
        None,
        awm_shared::model_c::NOTE_VERSIONS_PER_TARGET as i64,
    )
    .await?;
    Ok(Some(row.id))
}

/// STAND-IN (note_entries: `NoteEntriesService::add`; no handle yet): inserts a task-level entry, returns its id.
async fn add_note_entry(
    conn: &mut SqliteConnection,
    task_id: &str,
    text: &str,
    actor: &Actor,
) -> Result<String, AwmError> {
    let (agent_id, agent_name, user_id, user_name) =
        si::author_of(conn, actor.agent_id.as_deref()).await?;
    let row = awm_db::rows::NoteEntriesRow {
        id: new_id(),
        task_id: task_id.to_string(),
        subtask_id: None,
        body: text.to_string(),
        agent_id,
        agent_name,
        created_at: now(),
        user_id,
        user_name,
    };
    repo::insert_note_entry(conn, &row).await?;
    Ok(row.id)
}

impl TasksService {
    /// STAND-IN (questions: `cancelOpenForTask(task, actor, 'task_done')`): every open question of the task, newest
    /// first, becomes `cancelled` with `question.cancelled {questionId, reason}` and `question.changed` + `task.changed`.
    async fn cancel_open_questions(
        &self,
        tx: &mut Tx<ServerEvent>,
        task: &TasksRow,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        for (qid, subtask_id) in sql::open_questions(tx.conn(), &task.id).await? {
            let ts = now();
            sql::cancel_question(tx.conn(), &qid, &ts).await?;
            repo::set_updated_at(tx.conn(), &task.id, &ts).await?;
            let mut input = Self::base_activity(
                &task.project_id,
                &task.id,
                actor,
                ActivityType::QuestionCancelled,
                obj(json!({"questionId": qid, "reason": "task_done"})),
            );
            input.subtask_id = subtask_id;
            self.record(tx, input).await?;
            let mut e = ServerEvent::new(ServerEventType::QuestionChanged, task.project_id.clone());
            e.task_id = Some(task.id.clone());
            e.question_id = Some(qid);
            tx.emit(e);
            Self::emit_task(tx, &task.project_id, &task.id, None, None).await?;
        }
        Ok(())
    }

    /// STAND-IN (counters: `releaseForTask(task, 'task_done', actor)`): releases the task's active number
    /// reservations (`reservation.released`), lifts each counter's floor to a higher released value, emits
    /// `reservation.changed` once.
    async fn release_reservations(
        &self,
        tx: &mut Tx<ServerEvent>,
        task: &TasksRow,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let rows = sql::active_reservations(tx.conn(), &task.id).await?;
        if rows.is_empty() {
            return Ok(());
        }
        let ts = now();
        for r in rows {
            sql::release_reservation(tx.conn(), &r.id, "task_done", &ts).await?;
            let mut input = RecordActivityInput::new(
                r.project_id.clone(),
                ActivityType::ReservationReleased,
                obj(
                    json!({"counter": r.counter, "value": r.value, "reservationId": r.id, "reason": "task_done"}),
                ),
            );
            input.task_id = r.task_id.clone();
            input.agent_id = actor.agent_id.clone().or(r.agent_id.clone());
            input.created_at = Some(ts.clone());
            self.record(tx, input).await?;
            if let Some(c) = sql::counter_row(tx.conn(), &r.project_id, &r.counter).await?
                && c.floor.as_deref().is_none_or(|f| {
                    parse_enum!(&c.kind).is_ok_and(|k| compare_counter_values(k, &r.value, f) > 0)
                })
            {
                sql::set_counter_floor(tx.conn(), &r.project_id, &r.counter, &r.value, &ts).await?;
            }
        }
        tx.emit(ServerEvent::new(
            ServerEventType::ReservationChanged,
            task.project_id.clone(),
        ));
        Ok(())
    }

    /// STAND-IN (path reservations: `clearForTask(task, 'task_done', actor)`): deletes the task's path reservations
    /// and records `task.paths_released {patterns, reason}`.
    async fn release_done_task_paths(
        &self,
        tx: &mut Tx<ServerEvent>,
        task: &TasksRow,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let patterns = sql::delete_path_reservations(tx.conn(), &task.id).await?;
        if patterns.is_empty() {
            return Ok(());
        }
        let input = Self::base_activity(
            &task.project_id,
            &task.id,
            actor,
            ActivityType::TaskPathsReleased,
            obj(json!({"patterns": patterns, "reason": "task_done"})),
        );
        self.record(tx, input).await
    }

    /// STAND-IN (comments: `add(taskId, {body}, actor)`): inserts the comment and records `comment.added {commentId,
    /// excerpt, mentions}` + `comment.changed`. shortcut: no mention parsing / mention DMs (mentions always []), until
    /// the comments port lands.
    async fn add_comment(
        &self,
        tx: &mut Tx<ServerEvent>,
        task: &TasksRow,
        body: &str,
        actor: &Actor,
    ) -> Result<String, AwmError> {
        let (agent_id, agent_name, user_id, user_name) =
            si::author_of(tx.conn(), actor.agent_id.as_deref()).await?;
        let row = TaskCommentsRow {
            id: new_id(),
            task_id: task.id.clone(),
            body: body.to_string(),
            agent_id: agent_id.clone(),
            agent_name,
            user_id,
            user_name,
            created_at: now(),
            edited_at: None,
            deleted_at: None,
            parent_comment_id: None,
        };
        sql::insert_comment(tx.conn(), &row).await?;
        let flat = body.split_whitespace().collect::<Vec<_>>().join(" ");
        let mut input = RecordActivityInput::new(
            task.project_id.clone(),
            ActivityType::CommentAdded,
            obj(json!({
                "commentId": row.id,
                "excerpt": clip_utf16(&flat, COMMENT_EXCERPT_MAX),
                "mentions": [],
            })),
        );
        input.task_id = Some(task.id.clone());
        input.agent_id = agent_id;
        self.record(tx, input).await?;
        let mut e = ServerEvent::new(ServerEventType::CommentChanged, task.project_id.clone());
        e.task_id = Some(task.id.clone());
        tx.emit(e);
        Ok(row.id)
    }

    /// STAND-IN (messages: `post({projectId, text, toAgentId})` without actor): a message from the request's human
    /// to `to_agent_id` (`message.posted`, `message.changed`). shortcut: no `prune` of old messages, until the
    /// messages port lands.
    async fn post_message(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        to_agent_id: &str,
        text: &str,
    ) -> Result<String, AwmError> {
        let recipient = awm_db::repo::agents::get(tx.conn(), to_agent_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Agent", to_agent_id, None))?;
        if recipient.project_id != project_id {
            return Err(AwmError::Conflict(format!(
                "Recipient {} belongs to another project",
                recipient.id
            )));
        }
        let human = current_user();
        let id = new_id();
        sql::insert_message(
            tx.conn(),
            &id,
            project_id,
            human.as_ref().map(|h| h.id.as_str()),
            human.as_ref().map(|h| h.name.as_str()),
            Some(&recipient.id),
            Some(&recipient.name),
            text,
            &now(),
        )
        .await?;
        let input = RecordActivityInput::new(
            project_id.to_string(),
            ActivityType::MessagePosted,
            obj(json!({
                "messageId": id,
                "toAgentId": recipient.id,
                "toName": recipient.name,
                "text": clip_utf16(text, MESSAGE_ACTIVITY_TEXT_MAX),
            })),
        );
        self.record(tx, input).await?;
        tx.emit(ServerEvent::new(
            ServerEventType::MessageChanged,
            project_id.to_string(),
        ));
        Ok(id)
    }

    /// STAND-IN (documents: `attach(taskId, {name, content}, actor)` for a task-level document): inserts it or, under
    /// a taken name with other content, keeps the old content as a version and bumps `version`; records
    /// `document.attached` and emits `task.changed`. Same content -> unchanged (no activity). Returns the document id.
    /// shortcut: older versions are not pruned to DOCUMENT_VERSIONS_KEPT, until the documents port lands.
    async fn attach_document(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        name: &str,
        content: &str,
        actor: &Actor,
    ) -> Result<String, AwmError> {
        let task = Self::must_get_task(tx.conn(), task_id).await?;
        let cur = sql::task_document(tx.conn(), task_id, name).await?;
        if let Some(c) = cur.as_ref().filter(|c| c.content == content) {
            return Ok(c.id.clone());
        }
        let ts = now();
        let (agent_id, agent_name, user_id, user_name) =
            si::author_of(tx.conn(), actor.agent_id.as_deref()).await?;
        let mut row = TaskDocumentsRow {
            id: new_id(),
            project_id: task.project_id.clone(),
            task_id: task_id.to_string(),
            subtask_id: None,
            name: name.to_string(),
            content: content.to_string(),
            size: content.len() as i64,
            version: 1,
            agent_id,
            agent_name,
            created_at: ts.clone(),
            updated_at: ts.clone(),
            user_id,
            user_name,
        };
        match &cur {
            None => repo::insert_document(tx.conn(), &row).await?,
            Some(c) => {
                row.id = c.id.clone();
                row.created_at = c.created_at.clone();
                row.version = c.version + 1;
                sql::replace_document(tx.conn(), c, &new_id(), &row).await?;
            }
        }
        repo::set_updated_at(tx.conn(), task_id, &ts).await?;
        let input = Self::base_activity(
            &task.project_id,
            task_id,
            actor,
            ActivityType::DocumentAttached,
            obj(json!({
                "documentId": row.id,
                "name": row.name,
                "size": row.size,
                "version": row.version,
                "subtaskId": null,
            })),
        );
        self.record(tx, input).await?;
        Self::emit_task(tx, &task.project_id, task_id, None, None).await?;
        Ok(row.id)
    }
}
