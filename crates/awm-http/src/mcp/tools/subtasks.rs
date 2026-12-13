//! MCP tools of the `subtasks` group (AWM-750): add_subtasks, update_subtask, sync_subtasks.

use super::tasks::{actor, at, check_links, obj, str_arg, trim_task};
use crate::mcp::registry::{Args, ToolCtx, ToolFn, ToolResult, input, tool};
use crate::mcp::results::{Obj, lean};
use awm_core::services::model_warning::model_warning;
use awm_core::services::subtasks::{SubtaskOpts, SubtasksService};
use awm_core::services::tasks::GetTaskOptions;
use awm_core::services::tasks::TasksService;
use awm_shared::model_c::{
    AddSubtasksInput, SyncSubtasksInput, UpdateSubtaskInput, validate_add_subtasks_input,
    validate_sync_subtasks_input, validate_update_subtask_input,
};
use serde_json::{Value, json};
use std::collections::HashSet;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("add_subtasks", tool(add_subtasks)),
        ("update_subtask", tool(update_subtask)),
        ("sync_subtasks", tool(sync_subtasks)),
    ]
}

fn lean_of(o: &Obj) -> Obj {
    let mut o = o.clone();
    lean(&mut o);
    o
}

async fn add_subtasks(c: ToolCtx, a: Args) -> ToolResult {
    let task_id = str_arg(&a, "taskId")?;
    let i: AddSubtasksInput = input(&a)?;
    validate_add_subtasks_input(&i).map_err(at(&a))?;
    let created = c
        .services
        .get::<SubtasksService>()
        .add(&task_id, i, &actor(&c))
        .await?;
    let rows: Vec<Obj> = created.iter().map(obj).collect();
    let unmodelled: Vec<String> = rows
        .iter()
        .filter(|r| r.get("model").is_none_or(Value::is_null))
        .filter_map(|r| r.get("title").and_then(Value::as_str).map(str::to_owned))
        .collect();
    let mut out = Obj::new();
    out.insert(
        "subtasks".into(),
        Value::Array(rows.iter().map(|r| Value::Object(lean_of(r))).collect()),
    );
    if let Some(w) = model_warning(&unmodelled) {
        out.insert("modelWarning".into(), json!(w));
    }
    Ok(Value::Object(out))
}

async fn update_subtask(c: ToolCtx, a: Args) -> ToolResult {
    let id = str_arg(&a, "subtaskId")?;
    let i: UpdateSubtaskInput = input(&a)?;
    validate_update_subtask_input(&i).map_err(at(&a))?;
    check_links(i.files.as_deref(), i.commits.as_deref(), None)?;
    let updated = c
        .services
        .get::<SubtasksService>()
        .update(&id, i, &actor(&c), SubtaskOpts::default())
        .await?;
    let mut out = lean_of(&obj(&updated));
    // The task's budget status (CONTRACT "Budgets"), only when a budget applies.
    let detail = c
        .services
        .get::<TasksService>()
        .must_get(
            &updated.task_id,
            GetTaskOptions {
                activity_limit: Some(0),
                ..Default::default()
            },
        )
        .await?;
    if let Some(b) = detail.budget {
        out.insert("budget".into(), json!(b));
    }
    Ok(Value::Object(out))
}

async fn sync_subtasks(c: ToolCtx, a: Args) -> ToolResult {
    let task_id = str_arg(&a, "taskId")?;
    let i: SyncSubtasksInput = input(&a)?;
    validate_sync_subtasks_input(&i).map_err(at(&a))?;
    let tasks = c.services.get::<TasksService>();
    let before: HashSet<String> = tasks
        .must_get(&task_id, GetTaskOptions::default())
        .await?
        .subtasks
        .into_iter()
        .map(|s| s.id)
        .collect();
    let detail = c
        .services
        .get::<SubtasksService>()
        .sync(&task_id, i, &actor(&c), SubtaskOpts::default())
        .await?;
    // New steps (not there before the sync) that still have no model.
    let unmodelled: Vec<String> = detail
        .subtasks
        .iter()
        .filter(|s| !before.contains(&s.id) && obj(*s).get("model").is_none_or(Value::is_null))
        .map(|s| s.title.clone())
        .collect();
    let mut out = trim_task(&c, &obj(&detail)).await?;
    if let Some(w) = model_warning(&unmodelled) {
        out.insert("modelWarning".into(), json!(w));
    }
    Ok(Value::Object(out))
}
