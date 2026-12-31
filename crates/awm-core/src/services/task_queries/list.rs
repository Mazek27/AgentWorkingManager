//! Port of `task-queries.ts` (AWM-728), the list side: `queryTasks` (one enriched `TaskWithCounts` per row, the
//! `card` / `graph` views derived from it), the keyset cursor (`encodeTaskCursor` / `decodeTaskCursor`, byte-identical
//! base64url JSON as Node), `taskFilterWhere` / `queryTaskPage` (SQL in `awm_db::repo::task_queries`) and the small
//! task-graph reads (`assertReady`, `ancestorsOf`, `dependencyRefs`, `childrenOf`, `unmetDependencies`, `inProgressOf`,
//! `dependentIds`, `tasksInProject`, `deletedTasksInProject`).
//!
//! Differences from Node: the grouped rollups of `queryTasks` run over the listed ids (Node: over the list's `where`),
//! assignees and app types are one read each for the whole list (Node: joined), and the `card` view is the full item minus
//! `description` with the slim assignee (Node skips reading `description`).

use crate::errors::AwmError;
use crate::services::agent_parks::AgentParksService;
use crate::services::overlap::{OverlapRow, overlap_refs_for};
use crate::services::task_fields::field_values_by_task;
use crate::services::task_queries;
use crate::services::tasks::agent_of;
use awm_db::Conn;
use awm_db::repo::task_fields::{Bind, SqlFrag, ValuesMode};
use awm_db::repo::task_queries as qrepo;
use awm_db::repo::task_queries::rollups;
use awm_db::repo::tasks as repo;
use awm_db::rows::TasksRow;
use awm_shared::model_a::{
    Agent, ChildCounts, CriteriaCounts, CustomField, Priority, Status, SubtaskCounts,
    SubtaskModelCounts, TaskAppTypeRef, TaskCard, TaskGraphNode, TaskLabelRef, TaskRef,
    TaskWithCounts,
};
use awm_shared::model_b::{TaskFilter, TaskListView};
use awm_shared::model_d::NOT_ORPHANABLE_STATUSES;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub use qrepo::{Cursor, IdsOrNone, KeyValue, ListFilter};

macro_rules! enum_str {
    ($v:expr) => {
        serde_json::to_value($v)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default()
    };
}

pub(crate) fn task_ref((id, key, title, status): repo::RefRow) -> Result<TaskRef, AwmError> {
    Ok(TaskRef {
        id,
        key,
        title,
        status: parse_enum!(&status)?,
    })
}

/// `assertReady`: an agent actor may not start a task whose live prerequisites are not all done.
pub(crate) async fn assert_ready(
    conn: &mut Conn,
    task_id: &str,
    agent_id: Option<&str>,
    hint: Option<&str>,
) -> Result<(), AwmError> {
    if agent_id.is_none() {
        return Ok(());
    }
    let unmet = repo::prerequisites(conn, task_id, true).await?;
    if unmet.is_empty() {
        return Ok(());
    }
    let list: Vec<String> = unmet
        .iter()
        .map(|(id, _, title, status)| format!("#{id} '{title}' ({status})"))
        .collect();
    Err(AwmError::Conflict(format!(
        "Task #{task_id} is waiting on: {}; {}",
        list.join(", "),
        hint.unwrap_or("finish those first or pick a task with isReady: true")
    )))
}

/// The ancestor chain, root first (`ancestorsOf`): stops at a trashed / missing ancestor and after MAX_TASK_DEPTH.
pub(crate) async fn ancestors_of(conn: &mut Conn, task_id: &str) -> Result<Vec<TaskRef>, AwmError> {
    let mut chain = Vec::new();
    let mut seen = HashSet::from([task_id.to_string()]);
    let mut parent = repo::raw_parent_of(conn, task_id).await?.flatten();
    while let Some(p) = parent {
        if !seen.insert(p.clone()) || chain.len() as i64 >= awm_shared::model_a::MAX_TASK_DEPTH {
            break;
        }
        let Some((id, title, status, next, deleted)) = repo::ancestor_row(conn, &p).await? else {
            break;
        };
        if deleted.is_some() {
            break;
        }
        chain.push(TaskRef {
            id,
            key: None,
            title,
            status: parse_enum!(&status)?,
        });
        parent = next;
    }
    chain.reverse();
    Ok(chain)
}

/// One `TaskWithCounts` (`queryTasks` for one row) with the list field values.
pub(crate) async fn task_with_counts(
    conn: &mut Conn,
    t: &TasksRow,
) -> Result<TaskWithCounts, AwmError> {
    task_with_counts_in(conn, t, ValuesMode::List).await
}

/// `queryTasks` for one row; `fields`: `List` (cards and rows) or `All` (the detail).
pub(crate) async fn task_with_counts_in(
    conn: &mut Conn,
    t: &TasksRow,
    fields: ValuesMode,
) -> Result<TaskWithCounts, AwmError> {
    tasks_with_counts_in(conn, std::slice::from_ref(t), fields)
        .await?
        .pop()
        .ok_or_else(|| AwmError::Internal(format!("task row vanished: {}", t.id)))
}

/// `queryTasks` over `rows` (output in their order): each rollup is one grouped statement for all rows, as in Node.
pub(crate) async fn tasks_with_counts_in(
    conn: &mut Conn,
    rows: &[TasksRow],
    fields: ValuesMode,
) -> Result<Vec<TaskWithCounts>, AwmError> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = rows.iter().map(|t| t.id.clone()).collect();
    let mut row_rollups: HashMap<String, rollups::RowRollup> = rollups::row_rollups(conn, &ids)
        .await?
        .into_iter()
        .map(|r| (r.id.clone(), r))
        .collect();
    let mut counts: HashMap<String, (SubtaskCounts, SubtaskModelCounts)> = HashMap::new();
    for (task_id, status, model, n) in rollups::subtask_counts(conn, &ids).await? {
        let (c, m) = counts.entry(task_id).or_insert_with(empty_counts);
        c.total += n;
        match status.as_str() {
            "todo" => c.todo += n,
            "in_progress" => c.in_progress += n,
            "done" => c.done += n,
            "blocked" => c.blocked += n,
            _ => {}
        }
        match model.as_deref() {
            Some("fable") => m.fable += n,
            Some("opus") => m.opus += n,
            Some("sonnet") => m.sonnet += n,
            Some("haiku") => m.haiku += n,
            _ => m.none += n,
        }
    }
    let mut deps: HashMap<String, (Vec<String>, bool)> = HashMap::new();
    for (task_id, dep_id, dep_status) in rollups::dependencies(conn, &ids).await? {
        let d = deps.entry(task_id).or_insert_with(|| (Vec::new(), true));
        d.0.push(dep_id);
        d.1 &= dep_status == "done";
    }
    let open: HashMap<String, i64> = rollups::open_questions(conn, &ids)
        .await?
        .into_iter()
        .collect();
    let mut labels: HashMap<String, Vec<TaskLabelRef>> = HashMap::new();
    for (task_id, id, name, color) in rollups::labels(conn, &ids).await? {
        labels.entry(task_id).or_default().push(TaskLabelRef {
            id,
            name,
            color: parse_enum!(&color)?,
        });
    }
    let pairs = |v: Vec<(String, i64, i64)>| -> HashMap<String, (i64, i64)> {
        v.into_iter()
            .map(|(id, total, done)| (id, (total, done)))
            .collect()
    };
    let criteria = pairs(rollups::criteria(conn, &ids).await?);
    let children = pairs(rollups::children(conn, &ids).await?);
    let actual = task_queries::actual_by_task(conn, rows, &ids).await?;
    let scope = SqlFrag {
        sql: format!("tasks.id {}", rollups::IN_IDS),
        binds: vec![Bind::Text(rollups::ids_json(&ids))],
    };
    let mut field_values = field_values_by_task(conn, &scope, fields).await?;
    let overlap_rows: Vec<OverlapRow> = rows
        .iter()
        .map(|t| OverlapRow {
            id: t.id.clone(),
            project_id: t.project_id.clone(),
            status: t.status.clone(),
        })
        .collect();
    let mut overlaps = overlap_refs_for(conn, &overlap_rows).await?;
    let mut auto_resumes: HashMap<String, i64> = rollups::auto_resume_attempts(conn, &ids)
        .await?
        .into_iter()
        .collect();
    let mut parks = AgentParksService::for_tasks(conn, &ids).await?;
    let agent_ids = distinct(rows.iter().map(|t| t.assigned_agent_id.as_ref()));
    let mut agents: HashMap<String, Agent> = HashMap::new();
    for a in awm_db::repo::agents::by_ids(conn, &agent_ids).await? {
        agents.insert(a.id.clone(), agent_of(a));
    }
    let app_type_ids = distinct(rows.iter().map(|t| t.app_type_id.as_ref()).chain(
        row_rollups.values().flat_map(|r| {
            [
                r.epic_app_type_id.as_ref(),
                r.milestone_app_type_id.as_ref(),
            ]
        }),
    ));
    let mut app_types: HashMap<String, (String, String)> = HashMap::new();
    if !app_type_ids.is_empty() {
        for (id, name, color) in qrepo::app_type_refs(conn, &app_type_ids).await? {
            app_types.insert(id, (name, color));
        }
    }
    let mut out = Vec::with_capacity(rows.len());
    for t in rows {
        let r = row_rollups
            .remove(&t.id)
            .ok_or_else(|| AwmError::Internal(format!("task row vanished: {}", t.id)))?;
        let agent = t
            .assigned_agent_id
            .as_ref()
            .and_then(|id| agents.get(id).cloned());
        let orphaned = !NOT_ORPHANABLE_STATUSES.contains(&t.status.as_str())
            && agent.as_ref().is_some_and(|a| a.stale_at.is_some());
        // Own type, else the nearest typed epic's, else the milestone's; a type whose row is gone falls through.
        let mut app_type = None;
        for (id, from) in [
            (t.app_type_id.as_deref(), None),
            (r.epic_app_type_id.as_deref(), Some("epic")),
            (r.milestone_app_type_id.as_deref(), Some("milestone")),
        ] {
            let Some(id) = id else { continue };
            if let Some((name, color)) = app_types.get(id) {
                app_type = Some(TaskAppTypeRef {
                    id: id.to_string(),
                    name: name.clone(),
                    color: parse_enum!(color)?,
                    inherited_from: match from {
                        Some(f) => Some(parse_enum!(f)?),
                        None => None,
                    },
                });
                break;
            }
        }
        let (subtask_counts, subtask_models) = counts.remove(&t.id).unwrap_or_else(empty_counts);
        let (blocked_by, is_ready) = deps.remove(&t.id).unwrap_or((Vec::new(), true));
        let (c_total, c_done) = criteria.get(&t.id).copied().unwrap_or((0, 0));
        let (ch_total, ch_done) = children.get(&t.id).copied().unwrap_or((0, 0));
        let status: Status = parse_enum!(&t.status)?;
        out.push(TaskWithCounts {
            id: t.id.clone(),
            project_id: t.project_id.clone(),
            number: t.number,
            title: t.title.clone(),
            status,
            assigned_agent_id: t.assigned_agent_id.clone(),
            position: t.position,
            created_at: t.created_at.clone(),
            updated_at: t.updated_at.clone(),
            dod_check: match t.dod_check.as_deref() {
                Some(d) => parse_json!(d)?,
                None => None,
            },
            archived_at: t.archived_at.clone(),
            external_ref: t.external_ref.clone(),
            deleted_at: t.deleted_at.clone(),
            milestone_id: t.milestone_id.clone(),
            priority: parse_enum!(&t.priority)?,
            estimate: match t.estimate.as_deref() {
                Some(e) => parse_json!(e)?,
                None => None,
            },
            gate_check: match t.gate_check.as_deref() {
                Some(g) => parse_json!(g)?,
                None => None,
            },
            parent_id: r.live_parent_id,
            due_date: t.due_date.clone(),
            budget_usd: t.budget_usd,
            owner_action: t.owner_action,
            sprint_id: t.sprint_id.clone(),
            app_type_id: t.app_type_id.clone(),
            key: r.key,
            has_notes: t.notes.as_deref().is_some_and(|n| !n.trim().is_empty()),
            has_handoff: t.summary.is_some(),
            subtask_counts,
            subtask_models,
            blocked_by,
            is_ready,
            orphaned,
            open_questions: open.get(&t.id).copied().unwrap_or(0),
            pr_count: r.pr_count,
            pr_state: match r.pr_state.as_deref() {
                Some(s) => Some(parse_enum!(s)?),
                None => None,
            },
            pr_checks: match r.pr_checks.as_deref() {
                Some(s) => Some(parse_enum!(s)?),
                None => None,
            },
            labels: labels.remove(&t.id).unwrap_or_default(),
            app_type,
            fields: Some(field_values.remove(&t.id).unwrap_or_default()),
            actual_minutes: actual.get(&t.id).map(|(m, _)| *m),
            criteria_counts: CriteriaCounts {
                total: c_total,
                done: c_done,
            },
            child_counts: ChildCounts {
                total: ch_total,
                done: ch_done,
            },
            overlaps: overlaps.remove(&t.id),
            auto_resume_attempts: auto_resumes
                .remove(&t.id)
                .filter(|_| status != Status::Done),
            parked: parks.remove(&t.id),
            description: t.description.clone(),
            assigned_agent: agent,
        });
    }
    Ok(out)
}

/// The ids that are set, each once.
fn distinct<'a>(ids: impl Iterator<Item = Option<&'a String>>) -> Vec<String> {
    let set: HashSet<&String> = ids.flatten().collect();
    set.into_iter().cloned().collect()
}

fn empty_counts() -> (SubtaskCounts, SubtaskModelCounts) {
    (
        SubtaskCounts {
            total: 0,
            todo: 0,
            in_progress: 0,
            done: 0,
            blocked: 0,
        },
        SubtaskModelCounts {
            fable: 0,
            opus: 0,
            sonnet: 0,
            haiku: 0,
            none: 0,
        },
    )
}

// ---------------------------------------------------------------------------
// The task graph reads (`unmetDependencies`, `dependencyRefs`, `childrenOf`, ...)
// ---------------------------------------------------------------------------

fn refs(rows: Vec<repo::RefRow>) -> Result<Vec<TaskRef>, AwmError> {
    rows.into_iter().map(task_ref).collect()
}

/// Live prerequisites of `task_id` that are not `done` (insertion order).
pub async fn unmet_dependencies(conn: &mut Conn, task_id: &str) -> Result<Vec<TaskRef>, AwmError> {
    refs(repo::prerequisites(conn, task_id, true).await?)
}

/// Prerequisites (`blockedByTasks`, insertion order) and dependents (`blocks`) of a task, for TaskDetail.
pub async fn dependency_refs(
    conn: &mut Conn,
    task_id: &str,
) -> Result<(Vec<TaskRef>, Vec<TaskRef>), AwmError> {
    Ok((
        refs(repo::prerequisites(conn, task_id, false).await?)?,
        refs(repo::dependents(conn, task_id).await?)?,
    ))
}

/// The task's live direct children (archived ones included), board order.
pub async fn children_of(conn: &mut Conn, task_id: &str) -> Result<Vec<TaskRef>, AwmError> {
    refs(repo::children(conn, task_id).await?)
}

/// The agent's live in_progress tasks, board order (WIP warning).
pub async fn in_progress_of(conn: &mut Conn, agent_id: &str) -> Result<Vec<TaskRef>, AwmError> {
    refs(qrepo::in_progress_refs(conn, agent_id).await?)
}

/// Ids of the tasks that wait on `task_id`.
pub async fn dependent_ids(conn: &mut Conn, task_id: &str) -> Result<Vec<String>, AwmError> {
    Ok(repo::dependent_ids(conn, task_id).await?)
}

// ---------------------------------------------------------------------------
// Items: `queryTasks` / `queryTaskGraph` / `queryTaskList`
// ---------------------------------------------------------------------------

/// A task list in one `view` (CONTRACT "Task list items"): full, card or graph items.
#[derive(Debug, Clone, PartialEq)]
pub enum TaskListItems {
    Full(Vec<TaskWithCounts>),
    Card(Vec<TaskCard>),
    Graph(Vec<TaskGraphNode>),
}

impl TaskListItems {
    pub fn len(&self) -> usize {
        match self {
            Self::Full(v) => v.len(),
            Self::Card(v) => v.len(),
            Self::Graph(v) => v.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The ids in order.
    pub fn ids(&self) -> Vec<String> {
        match self {
            Self::Full(v) => v.iter().map(|t| t.id.clone()).collect(),
            Self::Card(v) => v.iter().map(|t| t.id.clone()).collect(),
            Self::Graph(v) => v.iter().map(|t| t.id.clone()).collect(),
        }
    }
}

/// `TaskCard` of a full item: no `description`, the assignee as a `TaskAgentRef`.
fn card_of(t: &TaskWithCounts) -> Result<TaskCard, AwmError> {
    let bad = |e: serde_json::Error| AwmError::Internal(e.to_string());
    let mut v = serde_json::to_value(t).map_err(bad)?;
    if let Some(o) = v.as_object_mut() {
        o.remove("description");
        if let Some(Value::Object(a)) = o.get("assignedAgent") {
            let slim = json!({
                "id": a.get("id"), "name": a.get("name"),
                "lastSeenAt": a.get("lastSeenAt"), "staleAt": a.get("staleAt"),
            });
            o.insert("assignedAgent".into(), slim);
        }
    }
    serde_json::from_value(v).map_err(bad)
}

fn graph_of(t: &TaskWithCounts) -> TaskGraphNode {
    TaskGraphNode {
        id: t.id.clone(),
        project_id: t.project_id.clone(),
        key: t.key.clone(),
        title: t.title.clone(),
        status: t.status,
        priority: t.priority,
        position: t.position,
        blocked_by: t.blocked_by.clone(),
        milestone_id: t.milestone_id.clone(),
        parent_id: t.parent_id.clone(),
        open_questions: t.open_questions,
        orphaned: t.orphaned,
        has_handoff: t.has_handoff,
    }
}

/// The tasks `ids` (in that order; missing ids are skipped) as items of `view`.
pub async fn task_items(
    conn: &mut Conn,
    ids: &[String],
    view: Option<TaskListView>,
) -> Result<TaskListItems, AwmError> {
    let mut by_id: HashMap<String, TasksRow> = rollups::task_rows(conn, ids)
        .await?
        .into_iter()
        .map(|r| (r.id.clone(), r))
        .collect();
    let rows: Vec<TasksRow> = ids.iter().filter_map(|id| by_id.remove(id)).collect();
    let full = tasks_with_counts_in(conn, &rows, ValuesMode::List).await?;
    Ok(match view {
        None => TaskListItems::Full(full),
        Some(TaskListView::Card) => {
            TaskListItems::Card(full.iter().map(card_of).collect::<Result<_, _>>()?)
        }
        Some(TaskListView::Graph) => TaskListItems::Graph(full.iter().map(graph_of).collect()),
    })
}

/// The tasks matching `where_` in board order (`order_deleted`: newest deleted first) as items of `view`.
pub async fn query_task_list(
    conn: &mut Conn,
    where_: &SqlFrag,
    order_deleted: bool,
    view: Option<TaskListView>,
) -> Result<TaskListItems, AwmError> {
    let order = if order_deleted {
        qrepo::Order::Deleted
    } else {
        qrepo::Order::Board
    };
    let keys = qrepo::page_keys(conn, where_, &order, None, None).await?;
    let ids: Vec<String> = keys.into_iter().map(|k| k.id).collect();
    task_items(conn, &ids, view).await
}

/// Live tasks of a project (optionally only `statuses`); archived ones only with `include_archived`.
pub async fn tasks_in_project(
    conn: &mut Conn,
    project_id: &str,
    statuses: Option<&[Status]>,
    include_archived: bool,
) -> Result<Vec<TaskWithCounts>, AwmError> {
    let filter = ListFilter {
        project_id: project_id.to_string(),
        status: statuses
            .unwrap_or_default()
            .iter()
            .map(|s| enum_str!(s))
            .collect(),
        include_archived,
        ..Default::default()
    };
    match query_task_list(conn, &qrepo::filter_where(&filter), false, None).await? {
        TaskListItems::Full(v) => Ok(v),
        _ => Ok(Vec::new()),
    }
}

/// Deleted tasks of a project (archived ones included), newest deleted first (the trash).
pub async fn deleted_tasks_in_project(
    conn: &mut Conn,
    project_id: &str,
) -> Result<Vec<TaskWithCounts>, AwmError> {
    let filter = ListFilter {
        project_id: project_id.to_string(),
        deleted: true,
        ..Default::default()
    };
    match query_task_list(conn, &qrepo::filter_where(&filter), true, None).await? {
        TaskListItems::Full(v) => Ok(v),
        _ => Ok(Vec::new()),
    }
}

// ---------------------------------------------------------------------------
// Pagination: the cursor and `queryTaskPage`
// ---------------------------------------------------------------------------

/// The order of a page (`TaskOrder`); `Field` needs the sort field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskOrder {
    Board,
    Priority,
    Due,
    Field,
    Deleted,
}

impl TaskOrder {
    fn name(self) -> &'static str {
        match self {
            Self::Board => "board",
            Self::Priority => "priority",
            Self::Due => "due",
            Self::Field => "field",
            Self::Deleted => "deleted",
        }
    }
}

/// A number the way `JSON.stringify` writes it.
fn js_number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        Value::from(n as i64)
    } else {
        serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number)
    }
}

/// `encodeTaskCursor`: base64url (no padding) of the JSON, keys in Node's order. `field_id` for a `Field` cursor.
pub fn encode_task_cursor(cursor: &Cursor, field_id: Option<&str>) -> String {
    use base64::Engine;
    let v = match cursor {
        Cursor::Board { p, c, i } => json!({"k": "board", "p": p, "c": c, "i": i}),
        Cursor::Priority { r, p, c, i } => json!({"k": "priority", "r": r, "p": p, "c": c, "i": i}),
        Cursor::Due { d, p, c, i } => json!({"k": "due", "d": d, "p": p, "c": c, "i": i}),
        Cursor::Field { v, p, c, i } => json!({
            "k": "field", "f": field_id, "p": p, "c": c, "i": i,
        })
        .as_object()
        .map(|o| {
            // `v` sits between `f` and `p` in Node's object.
            let mut m = serde_json::Map::new();
            for (k, val) in o {
                m.insert(k.clone(), val.clone());
                if k == "f" {
                    m.insert(
                        "v".into(),
                        match v {
                            None => Value::Null,
                            Some(KeyValue::Text(s)) => Value::String(s.clone()),
                            Some(KeyValue::Num(n)) => js_number(*n),
                        },
                    );
                }
            }
            Value::Object(m)
        })
        .unwrap_or(Value::Null),
        Cursor::Deleted { d, r } => json!({"k": "deleted", "d": d, "r": r}),
    };
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(v.to_string())
}

fn invalid_cursor() -> AwmError {
    AwmError::InvalidInput("Invalid cursor: pass the nextCursor of the previous page".into())
}

/// A JSON number that is an integer (`z.number().int()`).
fn int_of(v: Option<&Value>) -> Option<i64> {
    let v = v?;
    v.as_i64().or_else(|| {
        let f = v.as_f64()?;
        (f.fract() == 0.0 && f.abs() < 9e15).then_some(f as i64)
    })
}

/// `decodeTaskCursor`: the cursor for `order` (`field` = the sort field of the `Field` order); InvalidInput when it
/// is malformed, from another order, or a field cursor of another field (or with a key of the wrong type).
pub fn decode_task_cursor(
    raw: &str,
    order: TaskOrder,
    field: Option<&CustomField>,
) -> Result<Cursor, AwmError> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(raw.trim_end_matches('='))
        .map_err(|_| invalid_cursor())?;
    let v: Value = serde_json::from_slice(&bytes).map_err(|_| invalid_cursor())?;
    if v.get("k").and_then(Value::as_str) != Some(order.name()) {
        return Err(invalid_cursor());
    }
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let board =
        || -> Option<(i64, String, String)> { Some((int_of(v.get("p"))?, s("c")?, s("i")?)) };
    let bad = invalid_cursor;
    match order {
        TaskOrder::Board => {
            let (p, c, i) = board().ok_or_else(bad)?;
            Ok(Cursor::Board { p, c, i })
        }
        TaskOrder::Priority => {
            let (p, c, i) = board().ok_or_else(bad)?;
            let r = s("r")
                .filter(|r| awm_shared::model_a::PRIORITIES.contains(&r.as_str()))
                .ok_or_else(bad)?;
            Ok(Cursor::Priority { r, p, c, i })
        }
        TaskOrder::Due => {
            let (p, c, i) = board().ok_or_else(bad)?;
            let d = match v.get("d") {
                Some(Value::Null) => None,
                Some(Value::String(d)) => Some(d.clone()),
                _ => return Err(bad()),
            };
            Ok(Cursor::Due { d, p, c, i })
        }
        TaskOrder::Field => {
            let (p, c, i) = board().ok_or_else(bad)?;
            let f = s("f").ok_or_else(bad)?;
            let kv = match v.get("v") {
                Some(Value::Null) => None,
                Some(Value::String(t)) => Some(KeyValue::Text(t.clone())),
                Some(Value::Number(n)) => Some(KeyValue::Num(n.as_f64().ok_or_else(bad)?)),
                _ => return Err(bad()),
            };
            let field = field.ok_or_else(bad)?;
            if f != field.id {
                return Err(bad());
            }
            let wanted = crate::services::task_fields::field_sort_key(field).cursor_value;
            match (&kv, wanted) {
                (None, _)
                | (Some(KeyValue::Text(_)), awm_db::repo::task_fields::CursorValue::Text)
                | (Some(KeyValue::Num(_)), awm_db::repo::task_fields::CursorValue::Number) => {}
                _ => return Err(bad()),
            }
            Ok(Cursor::Field { v: kv, p, c, i })
        }
        TaskOrder::Deleted => {
            let d = s("d").ok_or_else(bad)?;
            let r = int_of(v.get("r")).ok_or_else(bad)?;
            Ok(Cursor::Deleted { d, r })
        }
    }
}

/// One page of the tasks matching `where_` in `order` (`queryTaskPage`): a lean keyset query picks the page's ids
/// (`limit` + 1 to know whether more follow), then only those rows are enriched. `total` counts every match.
pub async fn query_task_page(
    conn: &mut Conn,
    where_: &SqlFrag,
    order: TaskOrder,
    limit: i64,
    cursor: Option<&Cursor>,
    field: Option<&CustomField>,
    view: Option<TaskListView>,
) -> Result<(TaskListItems, Option<String>, i64), AwmError> {
    let field = if order == TaskOrder::Field {
        field
    } else {
        None
    };
    let repo_order = match order {
        TaskOrder::Board => qrepo::Order::Board,
        TaskOrder::Priority => qrepo::Order::Priority,
        TaskOrder::Due => qrepo::Order::Due,
        TaskOrder::Deleted => qrepo::Order::Deleted,
        TaskOrder::Field => qrepo::Order::Field(crate::services::task_fields::field_sort_key(
            field.ok_or_else(|| {
                AwmError::Internal("queryTaskPage: the field order needs opts.field".into())
            })?,
        )),
    };
    let total = qrepo::count(conn, where_).await?;
    let mut keys = qrepo::page_keys(conn, where_, &repo_order, cursor, Some(limit + 1)).await?;
    let more = keys.len() as i64 > limit;
    keys.truncate(limit.max(0) as usize);
    let next = match keys.last() {
        Some(last) if more => Some(encode_task_cursor(
            &match order {
                TaskOrder::Deleted => Cursor::Deleted {
                    d: last.deleted_at.clone().unwrap_or_default(),
                    r: last.rowid,
                },
                TaskOrder::Priority => Cursor::Priority {
                    r: last.priority.clone(),
                    p: last.position,
                    c: last.created_at.clone(),
                    i: last.id.clone(),
                },
                TaskOrder::Due => Cursor::Due {
                    d: last.due_date.clone(),
                    p: last.position,
                    c: last.created_at.clone(),
                    i: last.id.clone(),
                },
                TaskOrder::Field => Cursor::Field {
                    v: last.field_key.clone(),
                    p: last.position,
                    c: last.created_at.clone(),
                    i: last.id.clone(),
                },
                TaskOrder::Board => Cursor::Board {
                    p: last.position,
                    c: last.created_at.clone(),
                    i: last.id.clone(),
                },
            },
            field.map(|f| f.id.as_str()),
        )),
        _ => None,
    };
    let ids: Vec<String> = keys.into_iter().map(|k| k.id).collect();
    Ok((task_items(conn, &ids, view).await?, next, total))
}

/// `Priority` as the stored text (kept for filters built from typed input).
pub fn priority_str(p: &Priority) -> String {
    enum_str!(p)
}

/// The `TaskFilter` as the repo's plain filter (`taskFilterWhere` inputs): `parent` already resolved, `fields` the
/// condition of the field clauses. `today` defaults to the UTC day.
pub fn list_filter_of(
    project_id: &str,
    f: &TaskFilter,
    parent: Option<String>,
    fields: Option<SqlFrag>,
) -> ListFilter {
    let today = f
        .today
        .clone()
        .unwrap_or_else(|| chrono::Utc::now().format("%Y-%m-%d").to_string());
    let soon_to = chrono::NaiveDate::parse_from_str(&today, "%Y-%m-%d")
        .map(|d| d + chrono::Days::new(awm_shared::model_a::DUE_SOON_DAYS as u64))
        .map(|d| d.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|_| today.clone());
    let ids = |n: &awm_shared::model_b::NoneOrIds| match n {
        awm_shared::model_b::NoneOrIds::None(_) => IdsOrNone::None,
        awm_shared::model_b::NoneOrIds::Ids(v) => IdsOrNone::Ids(v.clone()),
    };
    ListFilter {
        project_id: project_id.to_string(),
        status: f.status.iter().flatten().map(|s| enum_str!(s)).collect(),
        priority: f.priority.iter().flatten().map(priority_str).collect(),
        label: f.label.as_ref().map(ids),
        app_type: f.app_type.as_ref().map(ids),
        role: f.role.as_ref().map(|r| enum_str!(r)),
        agent: f.agent.clone(),
        milestone: f.milestone.clone(),
        fields,
        parent,
        epic: f.epic == Some(true),
        sprint: f.sprint.clone(),
        updated_from: f.updated_from.clone(),
        updated_to: f.updated_to.clone(),
        due: f.due.as_ref().map(|d| enum_str!(d)),
        today,
        soon_to,
        deleted: f.deleted == Some(true),
        include_archived: f.include_archived == Some(true),
        terms: f
            .q
            .as_deref()
            .unwrap_or("")
            .split_whitespace()
            .take(awm_shared::model_b::TASK_FILTER_MAX_TERMS)
            .map(str::to_string)
            .collect(),
        orphaned: false,
        needs_input: false,
    }
}
