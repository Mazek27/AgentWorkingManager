//! MCP tools of the `subtasks` group (AWM-750): add_subtasks, update_subtask, sync_subtasks.

use super::tasks::{actor, at, check_links, invalid, obj, str_arg, trim_task};
use crate::mcp::registry::{Args, ToolCtx, ToolFn, ToolResult, input, tool};
use crate::mcp::results::{Obj, lean};
use crate::mcp::wrapper::missing_arg_message;
use awm_core::errors::AwmError;
use awm_core::services::model_warning::model_warning;
use awm_core::services::subtasks::{SubtaskOpts, SubtasksService};
use awm_core::services::tasks::GetTaskOptions;
use awm_core::services::tasks::TasksService;
use awm_shared::model_a::SubtaskStatus;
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

/// Max ids of one `subtaskIds` call.
const SUBTASK_IDS_MAX: usize = 50;

async fn update_subtask(c: ToolCtx, mut a: Args) -> ToolResult {
    let start_next = a.remove("startNext") == Some(Value::Bool(true));
    let many: Option<Vec<String>> = match a.remove("subtaskIds") {
        None => None,
        Some(v) => Some(serde_json::from_value(v).map_err(|e| invalid(e.to_string()))?),
    };
    let bad = |m: &str| AwmError::InvalidInput(format!("update_subtask: {m}"));
    let ids = match &many {
        None => vec![str_arg(&a, "subtaskId").map_err(|_| {
            AwmError::InvalidInput(missing_arg_message("update_subtask", "subtaskId"))
        })?],
        Some(ids) => {
            if a.contains_key("subtaskId") {
                return Err(bad("pass subtaskId or subtaskIds, not both").into());
            }
            if ids.is_empty() || ids.len() > SUBTASK_IDS_MAX {
                return Err(invalid(format!(
                    "subtaskIds must hold 1..={SUBTASK_IDS_MAX} ids at subtaskIds"
                )));
            }
            if let Some(k) = a
                .keys()
                .find(|k| !matches!(k.as_str(), "status" | "agentId"))
            {
                return Err(bad(&format!("\"{k}\" needs a single subtaskId")).into());
            }
            if !a.contains_key("status") {
                return Err(bad("subtaskIds needs a status").into());
            }
            let mut seen = HashSet::new();
            ids.iter()
                .filter(|id| seen.insert(id.as_str()))
                .cloned()
                .collect()
        }
    };
    let i: UpdateSubtaskInput = input(&a)?;
    validate_update_subtask_input(&i).map_err(at(&a))?;
    if start_next && i.status != Some(SubtaskStatus::Done) {
        return Err(bad("startNext needs status \"done\"").into());
    }
    check_links(i.files.as_deref(), i.commits.as_deref(), None)?;
    let (updated, started) = c
        .services
        .get::<SubtasksService>()
        .update_many(&ids, i, start_next, &actor(&c))
        .await?;
    let task_id = updated[0].task_id.clone();
    let mut out = if many.is_none() {
        lean_of(&obj(&updated[0]))
    } else {
        let results: Vec<Value> = updated
            .iter()
            .map(|s| {
                let mut r = json!({"subtaskId": s.id, "status": s.status});
                // The plugin's step timer compares measuredAt.
                if let Some(e) = &s.effort {
                    r["effort"] = json!(e);
                }
                r
            })
            .collect();
        obj(&json!({"ok": true, "taskId": task_id, "results": results}))
    };
    if let Some(s) = started {
        out.insert("started".into(), Value::Object(lean_of(&obj(&s))));
    }
    // The task's budget status (CONTRACT "Budgets"), only when a budget applies.
    let detail = c
        .services
        .get::<TasksService>()
        .must_get(
            &task_id,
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
