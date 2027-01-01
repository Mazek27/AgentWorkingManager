//! MCP tools of the `tasks` group (AWM-750): list_tasks, get_task, create_task, create_tasks, update_task, claim_task,
//! release_task, restore_task, clone_task, link_tasks, unlink_tasks. The Node specification is `tools.ts`.
//!
//! Also the helpers the other groups of this ticket (subtasks, criteria, links, notes, checks) share.
//!
//! STAND-IN (GitHub client, AWM-760): no `branchWarning` on `update_task`.

use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use crate::mcp::related::related_for;
use crate::mcp::results::{
    Obj, brief_task, brief_task_result, cap_task_result, claim_view, compact_list_item,
    items_within_cap, js_cut, js_len, list_item, status_task, status_view, task_result, trim,
};
use crate::mcp::wrapper::{fail, missing_arg_message};
use awm_core::errors::AwmError;
use awm_core::services::access::{AccessKind, AccessService};
use awm_core::services::agents::AgentsService;
use awm_core::services::app_types::AppTypesService;
use awm_core::services::context::Actor;
use awm_core::services::criteria::CriteriaService;
use awm_core::services::fields::FieldsService;
use awm_core::services::labels::LabelsService;
use awm_core::services::milestones::MilestonesService;
use awm_core::services::model_warning::{model_warning, unmodelled};
use awm_core::services::projects::ProjectsService;
use awm_core::services::questions::WAIT_FOR_ANSWER_POLL;
use awm_core::services::relations::RelationsService;
use awm_core::services::review::ReviewService;
use awm_core::services::sprints::SprintsService;
use awm_core::services::subtasks::SubtasksService;
use awm_core::services::task_fields::named_field_values;
use awm_core::services::tasks::CreateOpts;
use awm_core::services::tasks::GetTaskOptions;
use awm_core::services::tasks::{TasksService, is_dod_status};
use awm_shared::model_a::{
    Status, WAIT_FOR_ANSWER_DEFAULT_SEC, WAIT_FOR_ANSWER_MAX_SEC, validate_commit_sha,
    validate_file_path, validate_pr_url,
};
use awm_shared::model_b::{
    ClaimTaskInput, LinkTasksInput, ListTasksInput, NoneOrIds, NoneTag, ReleaseTaskInput,
    RestoreTaskInput, UnlinkTasksInput, validate_link_tasks_input, validate_list_tasks_input,
    validate_release_task_input, validate_summary_mcp_input, validate_unlink_tasks_input,
};
use awm_shared::model_c::{
    CloneTaskInput, CreateTaskInput, CreateTasksInput, TaskPageQuery, UpdateTaskInput,
    validate_clone_task_input, validate_create_task_input, validate_create_tasks_input,
    validate_update_task_input,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::time::Duration;

/// Max ids of one `taskIds` call (CONTRACT "Bulk edits over MCP").
const MCP_BULK_TASK_IDS_MAX: usize = 50;
/// Max ids of `get_task` `taskIds`.
const MCP_STATUS_TASK_IDS_MAX: usize = 20;

const HANDOFF_HINT: &str =
    "Task done without a handoff. Call update_task with summary {changed, files, remaining}.";
const REVIEW_HANDOFF_HINT: &str = "Task in review without a handoff. Call update_task with summary {changed, files, remaining}; the reviewer reads it.";

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("list_tasks", tool(list_tasks)),
        ("get_task", tool(get_task)),
        ("create_task", tool(create_task)),
        ("create_tasks", tool(create_tasks)),
        ("update_task", tool(update_task)),
        ("claim_task", tool(claim_task)),
        ("release_task", tool(release_task)),
        ("restore_task", tool(restore_task)),
        ("clone_task", tool(clone_task)),
        ("link_tasks", tool(link_tasks)),
        ("unlink_tasks", tool(unlink_tasks)),
    ]
}

// --- helpers shared with the other groups of AWM-750

/// `actorOf`: MCP calls always act as an agent (`via: 'mcp'`), with or without an agentId.
pub(super) fn actor(c: &ToolCtx) -> Actor {
    Actor {
        agent_id: c.agent_id.clone(),
        via_mcp: true,
        ..Actor::default()
    }
}

/// `touch(agentId)`: the heartbeat of the tools that call it explicitly in Node.
pub(super) async fn touch(c: &ToolCtx) -> Result<(), ToolError> {
    if let Some(id) = &c.agent_id {
        c.services.get::<AgentsService>().touch(id).await?;
    }
    Ok(())
}

/// A serialisable value as a JSON object (key order = field order). A task detail's `subtaskActualMinutes` is keyed in
/// subtask order, as Node builds it (the Rust map is sorted by id).
pub fn obj<T: Serialize>(v: &T) -> Obj {
    let mut o = match serde_json::to_value(v) {
        Ok(Value::Object(o)) => o,
        _ => return Obj::new(),
    };
    if let (Some(Value::Object(m)), Some(Value::Array(subs))) =
        (o.get("subtaskActualMinutes"), o.get("subtasks"))
    {
        let mut sorted = Obj::new();
        for s in subs {
            if let Some(id) = s.get("id").and_then(Value::as_str)
                && let Some(x) = m.get(id)
            {
                sorted.insert(id.to_owned(), x.clone());
            }
        }
        for (k, x) in m {
            sorted.entry(k.clone()).or_insert_with(|| x.clone());
        }
        o.insert("subtaskActualMinutes".into(), Value::Object(sorted));
    }
    o
}

pub(super) fn invalid(msg: String) -> ToolError {
    ToolError::Invalid(msg)
}

/// A failed shared validator is the SDK's input validation error: `<message> at <path>` per issue (the validators carry
/// the path). Kept as the single mapping the tools call.
pub(super) fn at(_a: &Args) -> impl Fn(awm_shared::issues::ValidationError) -> ToolError + '_ {
    ToolError::from
}

/// The element checks of the link lists (zod `FilePath` / `CommitSha` / `PrUrl`): the first bad entry fails with
/// ` at <list>[i]`.
pub(super) fn check_links(
    files: Option<&[String]>,
    commits: Option<&[String]>,
    prs: Option<&[String]>,
) -> Result<(), ToolError> {
    type Check = fn(&str) -> awm_shared::issues::Check;
    let lists: [(&str, Option<&[String]>, Check); 3] = [
        ("files", files, validate_file_path),
        ("commits", commits, validate_commit_sha),
        ("prs", prs, validate_pr_url),
    ];
    for (name, list, check) in lists {
        for (i, v) in list.unwrap_or_default().iter().enumerate() {
            check(v).map_err(|e| ToolError::from(e.at(i as u64).at(name)))?;
        }
    }
    Ok(())
}

/// The task's custom field values by field name (`fields.liveOf` + the by-id values of the detail).
pub(super) async fn named_fields(c: &ToolCtx, detail: &Obj) -> Result<Obj, ToolError> {
    let by_id = detail
        .get("fields")
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    let live = c
        .services
        .get::<FieldsService>()
        .live_of(str_of(detail, "projectId"))
        .await?;
    Ok(named_field_values(&live, by_id.as_ref()))
}

/// `trimTask`: `trim` with the project's live fields.
pub(super) async fn trim_task(c: &ToolCtx, detail: &Obj) -> Result<Obj, ToolError> {
    Ok(trim(detail, named_fields(c, detail).await?))
}

/// The project's Definition of Done as the result shaping wants it.
async fn dod_of(c: &ToolCtx, project_id: &str) -> Result<Value, ToolError> {
    let p = c
        .services
        .get::<ProjectsService>()
        .must_get(project_id)
        .await?;
    Ok(json!(p.definition_of_done))
}

/// `taskResult(detail, definitionOfDone, liveFields)` of a task detail.
pub(super) async fn full_result(c: &ToolCtx, detail: &Obj) -> Result<Obj, ToolError> {
    let project_id = detail
        .get("projectId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let mut out = task_result(
        detail,
        dod_of(c, project_id).await?,
        named_fields(c, detail).await?,
    );
    cap_task_result(&mut out);
    Ok(out)
}

async fn assert_task_visible(c: &ToolCtx, id: &str) -> Result<(), AwmError> {
    let mut conn = c.services.ctx().db.pool().acquire().await?;
    c.services
        .get::<AccessService>()
        .assert_resource(&mut conn, AccessKind::Task, id, None)
        .await
}

/// `bulkTaskIds` (update_task / release_task): the resolved, access-checked ids of `taskIds`, or None for a
/// single-task call. Exactly one of taskId / taskIds.
async fn bulk_task_ids(
    c: &ToolCtx,
    tool_name: &str,
    task_id: Option<&str>,
    task_ids: Option<&[String]>,
    max: usize,
) -> Result<Option<Vec<String>>, ToolError> {
    let Some(refs) = task_ids else {
        if task_id.is_none() {
            return Err(AwmError::InvalidInput(missing_arg_message(tool_name, "taskId")).into());
        }
        return Ok(None);
    };
    if task_id.is_some() {
        return Err(AwmError::InvalidInput(format!(
            "{tool_name}: pass taskId or taskIds, not both"
        ))
        .into());
    }
    if refs.is_empty() || refs.len() > max {
        return Err(invalid(format!(
            "taskIds must hold 1..={max} ids at taskIds"
        )));
    }
    let tasks = c.services.get::<TasksService>();
    let mut out = Vec::with_capacity(refs.len());
    for r in refs {
        let id = tasks.resolve_ref(r).await?;
        assert_task_visible(c, &id).await?;
        out.push(id);
    }
    Ok(Some(out))
}

/// Targets of link_tasks / unlink_tasks take task keys too and pass the same access check as `taskId`.
async fn relation_target_ids(c: &ToolCtx, targets: &[String]) -> Result<Vec<String>, ToolError> {
    let tasks = c.services.get::<TasksService>();
    let mut out = Vec::with_capacity(targets.len());
    for t in targets {
        let id = tasks.resolve_ref(t).await?;
        assert_task_visible(c, &id).await?;
        out.push(id);
    }
    Ok(out)
}

/// A required string argument (the wrapper's schema check already refused a missing one).
pub(super) fn str_arg(a: &Args, k: &str) -> Result<String, AwmError> {
    a.get(k)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| AwmError::InvalidInput(format!("missing {k}")))
}

fn task_id_of(a: &Args) -> Option<String> {
    a.get("taskId").and_then(Value::as_str).map(str::to_owned)
}

fn require_task_id(a: &Args, tool_name: &str) -> Result<String, ToolError> {
    task_id_of(a)
        .ok_or_else(|| AwmError::InvalidInput(missing_arg_message(tool_name, "taskId")).into())
}

fn str_of<'a>(o: &'a Obj, k: &str) -> &'a str {
    o.get(k).and_then(Value::as_str).unwrap_or_default()
}

// --- warnings of update_task

/// `dodWarning`: unconfirmed Definition-of-Done items of a done / in-review task (never blocks).
fn dod_warning(detail: &Obj) -> Option<String> {
    let items: Vec<&Value> = detail
        .get("dodCheck")?
        .get("items")?
        .as_array()?
        .iter()
        .filter(|i| i.get("notApplicable").is_none())
        .collect();
    let missing: Vec<&str> = items
        .iter()
        .filter(|i| i.get("confirmed") != Some(&Value::Bool(true)))
        .filter_map(|i| i.get("text").and_then(Value::as_str))
        .collect();
    if missing.is_empty() {
        return None;
    }
    Some(format!(
        "{}/{} DoD items unconfirmed: {}. Verify them and call update_task with dodConfirmed (all verified ids), or explain in add_note.",
        missing.len(),
        items.len(),
        missing.join("; ")
    ))
}

fn clip_criterion(t: &str) -> String {
    if js_len(t) > 80 {
        format!("{}…", js_cut(t, 79))
    } else {
        t.to_owned()
    }
}

/// `criteriaWarning`: unticked acceptance criteria of a done / in-review task (never blocks).
fn criteria_warning(detail: &Obj) -> Option<String> {
    let all = detail.get("criteria")?.as_array()?;
    let open: Vec<&str> = all
        .iter()
        .filter(|c| c.get("done") != Some(&Value::Bool(true)))
        .filter_map(|c| c.get("text").and_then(Value::as_str))
        .collect();
    if open.is_empty() {
        return None;
    }
    let listed: Vec<String> = open.iter().take(5).map(|t| clip_criterion(t)).collect();
    let more = if open.len() > 5 {
        format!("; +{} more", open.len() - 5)
    } else {
        String::new()
    };
    Some(format!(
        "{}/{} acceptance criteria not ticked: {}{more}. Verify them and tick them with update_criterion, or explain in add_note.",
        open.len(),
        all.len(),
        listed.join("; ")
    ))
}

/// `childrenWarning`: children still open when an epic is finished.
fn children_warning(open: &[Obj]) -> Option<String> {
    if open.is_empty() {
        return None;
    }
    let shown: Vec<String> = open
        .iter()
        .take(5)
        .map(|c| {
            format!(
                "#{} '{}' ({})",
                str_of(c, "id"),
                str_of(c, "title"),
                str_of(c, "status")
            )
        })
        .collect();
    let more = if open.len() > shown.len() {
        format!(", +{} more", open.len() - shown.len())
    } else {
        String::new()
    };
    Some(format!(
        "{} child task(s) still open: {}{more}; the epic is done anyway.",
        open.len(),
        shown.join(", ")
    ))
}

/// `questionsWarning`: questions a done task leaves open (CONTRACT "Questions", "Task done").
fn questions_warning(detail: &Obj) -> Option<String> {
    let open: Vec<&str> = detail
        .get("questions")?
        .as_array()?
        .iter()
        .filter(|q| q.get("status").is_some_and(|s| s == "open"))
        .filter_map(|q| q.get("id").and_then(Value::as_str))
        .collect();
    if open.is_empty() {
        return None;
    }
    Some(format!(
        "{} question(s) still open: {}. They stay in the owner's inbox; cancel_question any that is moot.",
        open.len(),
        open.join(", ")
    ))
}

// --- list_tasks / get_task

/// `updatedSince` as the UTC millisecond form the filter compares against.
fn since_utc(v: &str) -> Result<String, ToolError> {
    chrono::DateTime::parse_from_rfc3339(v)
        .map(|d| {
            d.with_timezone(&chrono::Utc)
                .format("%Y-%m-%dT%H:%M:%S%.3fZ")
                .to_string()
        })
        .map_err(|_| AwmError::InvalidInput("updatedSince: Invalid ISO datetime".into()).into())
}

async fn list_tasks(c: ToolCtx, a: Args) -> ToolResult {
    let i: ListTasksInput = input(&a)?;
    validate_list_tasks_input(&i).map_err(at(&a))?;
    touch(&c).await?;
    let s = &c.services;
    let none_of = |v: &str| v.eq_ignore_ascii_case("none");
    let milestone = match &i.milestone {
        None => None,
        Some(m) if none_of(m) => Some("none".to_owned()),
        Some(m) => Some(
            s.get::<MilestonesService>()
                .must_get_by_name(&i.project_id, m)
                .await?
                .id,
        ),
    };
    let sprint = match &i.sprint {
        None => None,
        Some(v) if none_of(v) => Some("none".to_owned()),
        Some(v) if v.eq_ignore_ascii_case("active") => Some("active".to_owned()),
        Some(v) => Some(
            s.get::<SprintsService>()
                .must_get_by_name(&i.project_id, v)
                .await?
                .id,
        ),
    };
    let label = match &i.label {
        None => None,
        Some(l) if none_of(l) => Some(NoneOrIds::None(NoneTag::None)),
        Some(l) => Some(NoneOrIds::Ids(vec![
            s.get::<LabelsService>()
                .must_get_by_name(&i.project_id, l)
                .await?
                .id,
        ])),
    };
    let app_type = match &i.app_type {
        None => None,
        Some(t) if none_of(t) => Some(NoneOrIds::None(NoneTag::None)),
        Some(t) => Some(NoneOrIds::Ids(vec![
            s.get::<AppTypesService>()
                .must_get_by_name(&i.project_id, t)
                .await?
                .id,
        ])),
    };
    // Done tasks are most of a long-lived board and agents rarely need them (CONTRACT "Task list items").
    let with_done = [i.include_done, i.include_archived, i.deleted].contains(&Some(true));
    let status = match i.status {
        Some(st) => Some(vec![st]),
        None if with_done => None,
        None => Some(vec![
            Status::Todo,
            Status::InProgress,
            Status::InReview,
            Status::Blocked,
        ]),
    };
    // The wrapper keeps the agent's key order, so the first bad field is the one Node names.
    let fields = match a.get("fields").and_then(Value::as_object) {
        Some(by_name) => Some(
            s.get::<FieldsService>()
                .filter_clauses_by_name(&i.project_id, by_name)
                .await?,
        ),
        None => None,
    };
    let mut filter = awm_shared::model_b::TaskFilter {
        fields,
        status,
        priority: i.priority.map(|p| vec![p]),
        include_archived: i.include_archived,
        deleted: i.deleted,
        milestone,
        sprint,
        label,
        app_type,
        role: i.role,
        due: i.due,
        agent: i.assignee.clone(),
        updated_from: i.updated_since.as_deref().map(since_utc).transpose()?,
        ..Default::default()
    };
    filter.parent = i.parent_id.as_ref().map(|p| {
        if none_of(p) {
            "none".to_owned()
        } else {
            p.clone()
        }
    });
    let mut query = TaskPageQuery {
        filter,
        limit: i.limit,
        cursor: i.cursor.clone(),
        orphaned: i.orphaned,
        needs_input: i.needs_input,
        sort: awm_shared::model_a::TaskPageSort::Builtin(awm_shared::model_a::TaskSort::Position),
        view: None,
    };
    let tasks = s.get::<TasksService>();
    let page = tasks.page(&i.project_id, &query).await?;
    let rows: Vec<Obj> = match &page.items {
        awm_core::services::task_queries::TaskListItems::Full(v) => v.iter().map(obj).collect(),
        _ => Vec::new(),
    };
    let mut items: Vec<Value> = if i.compact {
        let milestone_names: HashMap<String, String> = s
            .get::<MilestonesService>()
            .list(&i.project_id)
            .await?
            .iter()
            .map(obj)
            .map(|m| (str_of(&m, "id").to_owned(), str_of(&m, "name").to_owned()))
            .collect();
        let mut keys: HashMap<String, String> = HashMap::new();
        if rows.iter().any(|t| {
            t.get("blockedBy")
                .and_then(Value::as_array)
                .is_some_and(|b| !b.is_empty())
        }) {
            for t in tasks
                .index(&i.project_id, true)
                .await?
                .tasks
                .iter()
                .map(obj)
            {
                if let Some(k) = t.get("key").and_then(Value::as_str) {
                    keys.insert(str_of(&t, "id").to_owned(), k.to_owned());
                }
            }
        }
        rows.iter()
            .map(|t| {
                Value::Object(compact_list_item(
                    t,
                    |id| keys.get(id).cloned().unwrap_or_else(|| id.to_owned()),
                    |id| {
                        milestone_names
                            .get(id)
                            .cloned()
                            .unwrap_or_else(|| id.to_owned())
                    },
                ))
            })
            .collect()
    } else {
        rows.iter().map(|t| Value::Object(list_item(t))).collect()
    };
    let mut next_cursor = page.next_cursor;
    let kept = items_within_cap(&items);
    if kept < items.len() {
        // The same page with only the items that fit, for the cursor right after the last kept one.
        query.limit = kept as i64;
        next_cursor = tasks.page(&i.project_id, &query).await?.next_cursor;
        items.truncate(kept);
    }
    let truncated = next_cursor.is_some();
    let shown = items.len() as i64;
    let mut out = Obj::new();
    out.insert("tasks".into(), Value::Array(items));
    out.insert("total".into(), json!(page.total));
    out.insert("nextCursor".into(), json!(next_cursor));
    out.insert("truncated".into(), json!(truncated));
    if truncated {
        let more = if i.cursor.is_some() {
            "More".to_owned()
        } else {
            format!("{} more", page.total - shown)
        };
        out.insert(
            "hint".into(),
            json!(format!(
                "{more} matches: pass cursor=nextCursor, or filter by status, milestone, label or parentId."
            )),
        );
    }
    Ok(Value::Object(out))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WaitForChange {
    since: String,
    timeout_sec: Option<i64>,
}

/// `get_task` view "status" of `ids` (resolved, access-checked), after the `waitForChange` long-poll when given.
async fn status_answer(
    c: &ToolCtx,
    ids: &[String],
    bulk: bool,
    wait: Option<WaitForChange>,
) -> ToolResult {
    let tasks = c.services.get::<TasksService>();
    // Without a wait: one read, and no `timedOut` in the answer.
    let (list, timed_out) = match wait {
        None => (tasks.statuses(ids).await?, None),
        Some(w) => {
            let secs = w
                .timeout_sec
                .unwrap_or(WAIT_FOR_ANSWER_DEFAULT_SEC)
                .clamp(0, WAIT_FOR_ANSWER_MAX_SEC);
            let (list, timed_out) = tasks
                .wait_for_change(
                    ids,
                    &w.since,
                    Duration::from_secs(secs as u64),
                    c.cancel.cancelled(),
                    WAIT_FOR_ANSWER_POLL,
                )
                .await?;
            touch(c).await?;
            (list, Some(timed_out))
        }
    };
    let mut list: Vec<Value> = list
        .iter()
        .map(|t| Value::Object(status_task(&obj(t))))
        .collect();
    let mut out = if bulk {
        json!({ "tasks": list })
    } else {
        list.remove(0)
    };
    if let Some(t) = timed_out {
        out["timedOut"] = json!(t);
    }
    Ok(out)
}

async fn get_task(c: ToolCtx, mut a: Args) -> ToolResult {
    let task_ids: Option<Vec<String>> = match a.remove("taskIds") {
        None | Some(Value::Null) => None,
        Some(v) => Some(serde_json::from_value(v).map_err(|e| invalid(e.to_string()))?),
    };
    let wait: Option<WaitForChange> = match a.remove("waitForChange") {
        None | Some(Value::Null) => None,
        Some(v) => {
            Some(serde_json::from_value(v).map_err(|e| invalid(format!("{e} at waitForChange")))?)
        }
    };
    let view = match a.get("view").and_then(Value::as_str) {
        None if wait.is_some() => Some("status"),
        v => v,
    };
    if wait.is_some() && view != Some("status") {
        return Err(AwmError::InvalidInput(
            "get_task: waitForChange answers in view \"status\"; omit view".into(),
        )
        .into());
    }
    if task_ids.is_some() && view != Some("status") {
        return Err(
            AwmError::InvalidInput("get_task: taskIds needs view \"status\"".into()).into(),
        );
    }
    let task_id = task_id_of(&a);
    let bulk = bulk_task_ids(
        &c,
        "get_task",
        task_id.as_deref(),
        task_ids.as_deref(),
        MCP_STATUS_TASK_IDS_MAX,
    )
    .await?;
    if view == Some("status") {
        touch(&c).await?;
        return match bulk {
            Some(ids) => status_answer(&c, &ids, true, wait).await,
            None => status_answer(&c, &[require_task_id(&a, "get_task")?], false, wait).await,
        };
    }
    let task_id = require_task_id(&a, "get_task")?;
    let full = view == Some("full");
    touch(&c).await?;
    let tasks = c.services.get::<TasksService>();
    let detail = obj(&tasks.must_get(&task_id, GetTaskOptions::default()).await?);
    let overlaps = tasks
        .overlap_warnings(&task_id, str_of(&detail, "projectId"))
        .await?;
    let dod = dod_of(&c, str_of(&detail, "projectId")).await?;
    let named = named_fields(&c, &detail).await?;
    let mut out = if full {
        task_result(&detail, dod, named)
    } else {
        brief_task_result(&detail, dod, named)
    };
    if !overlaps.is_empty() {
        out.insert("warnings".into(), json!(overlaps));
    }
    cap_task_result(&mut out);
    Ok(Value::Object(out))
}

// --- create

/// The MCP shape has no `appTypeId` (the UI's id stays off MCP): it is dropped like zod drops an unknown key.
fn without_app_type_id(a: &Args) -> Args {
    let mut a = a.clone();
    a.remove("appTypeId");
    a
}

/// `relatedFor` of a task, with the visibility of the caller; empty when nothing similar exists.
async fn related_of(
    c: &ToolCtx,
    project_id: &str,
    title: &str,
    description: Option<&str>,
    exclude: &[String],
) -> Result<Vec<Value>, ToolError> {
    let access = c.services.get::<AccessService>();
    let mut conn = c
        .services
        .ctx()
        .db
        .pool()
        .acquire()
        .await
        .map_err(AwmError::from)?;
    let visible = access.visible_project_ids(&mut conn, None).await?;
    drop(conn);
    Ok(related_for(
        &c.services,
        project_id,
        title,
        description,
        exclude,
        &visible,
    )
    .await)
}

/// Never fails the create: the tasks are already written.
async fn duplicate_warning(c: &ToolCtx, project_id: &str, created: &[String]) -> Option<String> {
    c.services
        .get::<ReviewService>()
        .duplicate_warning(project_id, created)
        .await
        .ok()
        .flatten()
}

/// `assign: false`: `agentId` only identifies the caller (project default, actor, heartbeat), so the input goes on
/// without it and nothing is assigned.
fn apply_assign(a: &mut Args) {
    if a.remove("assign") == Some(Value::Bool(false)) {
        a.remove("agentId");
    }
}

async fn create_task(c: ToolCtx, mut a: Args) -> ToolResult {
    let full = a.remove("view").is_some_and(|v| v == "full");
    apply_assign(&mut a);
    let i: CreateTaskInput = input(&without_app_type_id(&a))?;
    validate_create_task_input(&i).map_err(at(&a))?;
    let warning = model_warning(&unmodelled(i.task.subtasks.as_deref()));
    let detail = c
        .services
        .get::<TasksService>()
        .create(i, &actor(&c), CreateOpts::default())
        .await?;
    let mut out = if full {
        trim_task(&c, &obj(&detail)).await?
    } else {
        let t = &detail.task;
        let subtask_ids: Vec<&str> = detail.subtasks.iter().map(|s| s.id.as_str()).collect();
        obj(&json!({
            "id": t.id, "key": t.key, "projectId": t.project_id, "title": t.title,
            "status": t.status, "subtaskIds": subtask_ids,
        }))
    };
    if let Some(w) = warning {
        out.insert("modelWarning".into(), json!(w));
    }
    if full {
        let related = related_of(
            &c,
            &detail.task.project_id,
            &detail.task.title,
            detail.task.description.as_deref(),
            std::slice::from_ref(&detail.task.id),
        )
        .await?;
        if !related.is_empty() {
            out.insert("related".into(), json!(related));
        }
    }
    if let Some(w) = duplicate_warning(
        &c,
        &detail.task.project_id,
        std::slice::from_ref(&detail.task.id),
    )
    .await
    {
        out.insert("duplicateWarning".into(), json!(w));
    }
    Ok(Value::Object(out))
}

async fn create_tasks(c: ToolCtx, mut a: Args) -> ToolResult {
    let full = a.remove("view").is_some_and(|v| v == "full");
    a.remove("appTypeId");
    apply_assign(&mut a);
    if let Some(Value::Array(items)) = a.get_mut("tasks") {
        for t in items.iter_mut().filter_map(Value::as_object_mut) {
            t.remove("appTypeId");
        }
    }
    let i: CreateTasksInput = input(&a)?;
    validate_create_tasks_input(&i).map_err(at(&a))?;
    let warning = model_warning(
        &i.tasks
            .iter()
            .flat_map(|t| unmodelled(t.task.subtasks.as_deref()))
            .collect::<Vec<_>>(),
    );
    let project_id = i.project_id.clone();
    let i_tasks: Vec<Option<String>> = i.tasks.iter().map(|t| t.task.description.clone()).collect();
    let result = c
        .services
        .get::<TasksService>()
        .create_many(i, &actor(&c), None)
        .await?;
    let mut out = obj(&result);
    out.shift_remove("modelWarning");
    let batch_ids: Vec<String> = result.tasks.iter().map(|t| t.id.clone()).collect();
    if full {
        let mut with_related = Vec::with_capacity(result.tasks.len());
        for (t, item) in result.tasks.iter().zip(&i_tasks) {
            let mut o = obj(t);
            let related =
                related_of(&c, &project_id, &t.title, item.as_deref(), &batch_ids).await?;
            if !related.is_empty() {
                o.insert("related".into(), json!(related));
            }
            with_related.push(Value::Object(o));
        }
        out.insert("tasks".into(), json!(with_related));
    }
    if let Some(w) = warning {
        out.insert("modelWarning".into(), json!(w));
    }
    if let Some(w) = duplicate_warning(&c, &project_id, &batch_ids).await {
        out.insert("duplicateWarning".into(), json!(w));
    }
    Ok(Value::Object(out))
}

// --- update

/// Max ids of one `criterionIds` / `criteriaDone` list.
const CRITERION_IDS_MAX: usize = 50;

/// A bulk criterion id list: at most `CRITERION_IDS_MAX`, duplicates dropped.
pub(super) fn unique_ids(v: Value, name: &str) -> Result<Vec<String>, ToolError> {
    let mut ids: Vec<String> = serde_json::from_value(v).map_err(|e| invalid(e.to_string()))?;
    if ids.len() > CRITERION_IDS_MAX {
        return Err(invalid(format!(
            "{name} must hold at most {CRITERION_IDS_MAX} ids at {name}"
        )));
    }
    let mut seen = std::collections::HashSet::new();
    ids.retain(|id| seen.insert(id.clone()));
    Ok(ids)
}

async fn update_task(c: ToolCtx, mut a: Args) -> ToolResult {
    let task_id = task_id_of(&a);
    let task_ids: Option<Vec<String>> = match a.remove("taskIds") {
        None | Some(Value::Null) => None,
        Some(v) => Some(serde_json::from_value(v).map_err(|e| invalid(e.to_string()))?),
    };
    a.remove("taskId");
    a.remove("appTypeId");
    let criteria_done = a
        .remove("criteriaDone")
        .map(|v| unique_ids(v, "criteriaDone"))
        .transpose()?;
    let full = a.remove("view").is_some_and(|v| v == "full");
    let unassign = a.remove("unassign") == Some(Value::Bool(true));
    // "null" and "" mean null: agents often send the word (CONTRACT "Unassign").
    let word =
        matches!(a.get("assignedAgentId"), Some(Value::String(s)) if s == "null" || s.is_empty());
    if unassign || word {
        a.insert("assignedAgentId".into(), Value::Null);
    }
    let i: UpdateTaskInput = input(&a)?;
    validate_update_task_input(&i).map_err(at(&a))?;
    check_links(i.files.as_deref(), i.commits.as_deref(), i.prs.as_deref())?;
    if let Some(Some(s)) = &i.summary {
        validate_summary_mcp_input(s).map_err(|m| invalid(format!("{m} at summary")))?;
    }
    let ids = bulk_task_ids(
        &c,
        "update_task",
        task_id.as_deref(),
        task_ids.as_deref(),
        MCP_BULK_TASK_IDS_MAX,
    )
    .await?;
    let tasks = c.services.get::<TasksService>();
    let actor = actor(&c);
    let finishes_done = i.status == Some(Status::Done);
    if ids.is_some() && criteria_done.is_some() {
        return Err(AwmError::InvalidInput(
            "update_task: criteriaDone needs a single taskId".into(),
        )
        .into());
    }
    if let Some(ids) = ids {
        // One change on many tasks, one transaction (CONTRACT "Bulk edits over MCP"): lean per-task results.
        let results = tasks
            .update_many_with_handoff_overflow(&ids, i, &actor)
            .await?;
        let results: Vec<Value> = results
            .iter()
            .map(|(d, _)| {
                let mut r = Obj::new();
                r.insert("taskId".into(), json!(d.task.id));
                if let Some(k) = &d.task.key {
                    r.insert("key".into(), json!(k));
                }
                r.insert("status".into(), json!(d.task.status));
                if finishes_done && let Some(w) = questions_warning(&obj(d)) {
                    r.insert("questionsWarning".into(), json!(w));
                }
                Value::Object(r)
            })
            .collect();
        return Ok(json!({"ok": true, "results": results}));
    }
    let task_id = task_id.unwrap_or_default();
    let status = i.status;
    let has_summary_input = i.summary.is_some();
    let has_dod_input = i.dod_confirmed.is_some() || i.dod_not_applicable.is_some();
    // shortcut: ticks commit before the update, so they stay if it fails; one transaction if that ever matters.
    if let Some(done) = criteria_done.filter(|d| !d.is_empty()) {
        c.services
            .get::<CriteriaService>()
            .set_done_many(&done, true, Some(&task_id), &actor)
            .await?;
    }
    let (updated, overflow) = tasks
        .update_with_handoff_overflow(&task_id, i, &actor)
        .await?;
    let raw = obj(&updated);
    let mut task = if full {
        brief_task(&trim_task(&c, &raw).await?)
    } else {
        status_view(&raw)
    };
    // Soft enforcement (CONTRACT "Handoff summary"): done / in_review without any handoff succeeds with a hint.
    let finishing = status.is_some_and(is_dod_status);
    let missing = finishing && !has_summary_input && raw.get("summary").is_none_or(Value::is_null);
    // The plugin's Stop hook reads `summary.remaining` of the finishing result when the handoff was saved earlier.
    let stored = raw.get("summary").and_then(|s| s.get("remaining"));
    if !full
        && finishing
        && !has_summary_input
        && let Some(r) = stored.filter(|r| r.as_str().is_some_and(|r| !r.is_empty()))
    {
        task.insert("summary".into(), json!({ "remaining": r }));
    }
    let finished = is_dod_status(updated.task.status);
    let warning = if finished && (finishing || has_dod_input) {
        dod_warning(&raw)
    } else {
        None
    };
    let c_warning = if finishing && finished {
        criteria_warning(&raw)
    } else {
        None
    };
    let open = if finished && finishing {
        let open: Vec<Obj> = tasks
            .open_children(&task_id)
            .await?
            .iter()
            .map(obj)
            .collect();
        children_warning(&open)
    } else {
        None
    };
    // STAND-IN (GitHub client): no `branchWarning`.
    let mut out = Obj::new();
    out.insert("ok".into(), json!(true));
    out.insert("task".into(), Value::Object(task));
    if let Some(o) = overflow {
        out.insert("summaryOverflow".into(), json!(o));
    }
    if let Some(w) = open {
        out.insert("childrenWarning".into(), json!(w));
    }
    if missing {
        let hint = if status == Some(Status::InReview) {
            REVIEW_HANDOFF_HINT
        } else {
            HANDOFF_HINT
        };
        out.insert("hint".into(), json!(hint));
    }
    if let Some(w) = warning {
        out.insert("dodWarning".into(), json!(w));
    }
    if let Some(w) = c_warning {
        out.insert("criteriaWarning".into(), json!(w));
    }
    if finishes_done && let Some(w) = questions_warning(&raw) {
        out.insert("questionsWarning".into(), json!(w));
    }
    Ok(Value::Object(out))
}

// --- claim / release

async fn claim_task(c: ToolCtx, a: Args) -> ToolResult {
    let task_id = require_task_id(&a, "claim_task")?;
    let full = a.get("view").and_then(Value::as_str) == Some("full");
    let i: ClaimTaskInput = input(&a)?;
    let tasks = c.services.get::<TasksService>();
    let outcome = match tasks.claim_with_warnings(&task_id, &i.agent_id).await {
        Ok(o) => o,
        Err(AwmError::Conflict(m)) if m.starts_with("Task is held by ") => {
            let next = tasks.next_ready(&i.agent_id, &task_id, 3).await?;
            let next: Vec<Value> = next
                .iter()
                .map(|r| json!({"id": r.id, "key": r.key, "title": r.title}))
                .collect();
            let line = if next.is_empty() {
                "No other ready task".to_owned()
            } else {
                format!(
                    "Ready instead: {}",
                    next.iter()
                        .map(|r| format!(
                            "{} \"{}\"",
                            r["key"].as_str().or(r["id"].as_str()).unwrap_or_default(),
                            r["title"].as_str().unwrap_or_default()
                        ))
                        .collect::<Vec<_>>()
                        .join(", ")
                )
            };
            let mut r = fail(format!("{m}. {line}"));
            r.structured_content = Some(json!({"error": m, "nextReady": next}));
            return Err(ToolError::Result(Box::new(r)));
        }
        Err(e) => return Err(e.into()),
    };
    let detail = trim_task(&c, &obj(&outcome.task)).await?;
    // After the claim committed: the WIP limit only warns (CONTRACT "Priority and WIP limit").
    let warning = tasks.wip_warning(&i.agent_id).await?;
    let dependency = tasks.dependency_handoffs(&task_id, None).await?;
    let mut out = if full { detail } else { claim_view(&detail) };
    // In a claim result `parked` is what the claim removed, not the detail's own list.
    out.remove("parked");
    if !outcome.parked.is_empty() {
        out.insert("parked".into(), json!(outcome.parked));
    }
    out.insert("dependencyHandoffs".into(), json!(dependency));
    if let Some(w) = warning {
        out.insert("wipWarning".into(), json!(w));
    }
    if !outcome.warnings.is_empty() {
        out.insert("warnings".into(), json!(outcome.warnings));
    }
    if full {
        let pid = str_of(&out, "projectId").to_owned();
        let title = str_of(&out, "title").to_owned();
        let desc = out
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let related = related_of(
            &c,
            &pid,
            &title,
            desc.as_deref(),
            std::slice::from_ref(&task_id),
        )
        .await?;
        if !related.is_empty() {
            out.insert("related".into(), json!(related));
        }
    }
    cap_task_result(&mut out);
    Ok(Value::Object(out))
}

async fn release_task(c: ToolCtx, mut a: Args) -> ToolResult {
    let task_id = task_id_of(&a);
    let task_ids: Option<Vec<String>> = match a.remove("taskIds") {
        None | Some(Value::Null) => None,
        Some(v) => Some(serde_json::from_value(v).map_err(|e| invalid(e.to_string()))?),
    };
    let i: ReleaseTaskInput = input(&a)?;
    validate_release_task_input(&i).map_err(at(&a))?;
    let ids = bulk_task_ids(
        &c,
        "release_task",
        task_id.as_deref(),
        task_ids.as_deref(),
        MCP_BULK_TASK_IDS_MAX,
    )
    .await?;
    let tasks = c.services.get::<TasksService>();
    let outcome = |o: &awm_core::services::tasks::ReleaseOutcome| json!({"taskId": o.task_id, "status": o.status});
    if let Some(ids) = ids {
        let r = tasks
            .release_many(&ids, &i.agent_id, i.note.as_deref())
            .await?;
        let results: Vec<Value> = r.iter().map(outcome).collect();
        return Ok(json!({"ok": true, "results": results}));
    }
    let r = tasks
        .release(&task_id.unwrap_or_default(), &i.agent_id, i.note.as_deref())
        .await?;
    Ok(outcome(&r))
}

// --- restore / clone

async fn restore_task(c: ToolCtx, a: Args) -> ToolResult {
    let task_id = require_task_id(&a, "restore_task")?;
    let i: RestoreTaskInput = input(&a)?;
    let actor = actor(&c);
    let tasks = c.services.get::<TasksService>();
    let detail = if let Some(sub_id) = i.subtask_id {
        let subtasks = c.services.get::<SubtasksService>();
        match subtasks.get(&sub_id).await? {
            Some(s) if s.task_id == task_id => {}
            _ => return Err(AwmError::not_found("Subtask", &sub_id, None).into()),
        }
        subtasks.restore(&sub_id, &actor).await?;
        tasks.must_get(&task_id, GetTaskOptions::default()).await?
    } else {
        tasks.restore(&task_id, &actor).await?
    };
    Ok(Value::Object(full_result(&c, &obj(&detail)).await?))
}

async fn clone_task(c: ToolCtx, a: Args) -> ToolResult {
    let task_id = require_task_id(&a, "clone_task")?;
    let i: CloneTaskInput = input(&a)?;
    validate_clone_task_input(&i).map_err(at(&a))?;
    let detail = c
        .services
        .get::<TasksService>()
        .clone_task(&task_id, &i, &actor(&c))
        .await?;
    Ok(Value::Object(full_result(&c, &obj(&detail)).await?))
}

// --- relations

async fn link_tasks(c: ToolCtx, mut a: Args) -> ToolResult {
    let task_id = require_task_id(&a, "link_tasks")?;
    if let Some(Value::Array(t)) = a.get("targets") {
        let refs: Vec<String> = t
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let ids = relation_target_ids(&c, &refs).await?;
        a.insert("targets".into(), json!(ids));
    }
    let i: LinkTasksInput = input(&a)?;
    // Node parses the refined schema inside the handler: the text is `Invalid input:\n...`, not the SDK's.
    validate_link_tasks_input(&i).map_err(|e| AwmError::Validation(e.issues))?;
    let r = c
        .services
        .get::<RelationsService>()
        .link(&task_id, i, &actor(&c))
        .await?;
    Ok(json!(r))
}

async fn unlink_tasks(c: ToolCtx, mut a: Args) -> ToolResult {
    let task_id = require_task_id(&a, "unlink_tasks")?;
    if let Some(Value::Array(t)) = a.get("targets") {
        let refs: Vec<String> = t
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let ids = relation_target_ids(&c, &refs).await?;
        a.insert("targets".into(), json!(ids));
    }
    let i: UnlinkTasksInput = input(&a)?;
    validate_unlink_tasks_input(&i).map_err(at(&a))?;
    let r = c
        .services
        .get::<RelationsService>()
        .unlink(&task_id, i, &actor(&c))
        .await?;
    Ok(json!(r))
}

#[cfg(test)]
#[path = "tasks_tests.rs"]
mod tests;
