//! MCP tools of the `criteria` group (AWM-750): add_criteria, update_criterion, remove_criterion.

use super::tasks::{actor, at, invalid, str_arg, unique_ids};
use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use crate::mcp::results::{criterion_ack, lean_criterion};
use crate::mcp::wrapper::{invalid_params, missing_arg_message};
use awm_core::errors::AwmError;
use awm_core::services::criteria::CriteriaService;
use awm_shared::model_a::{
    AddCriteriaInput, Criterion, MoveCriterionInput, UpdateCriterionInput,
    validate_add_criteria_input, validate_update_criterion_input,
};
use serde_json::{Value, json};

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("add_criteria", tool(add_criteria)),
        ("update_criterion", tool(update_criterion)),
        ("remove_criterion", tool(remove_criterion)),
    ]
}

async fn add_criteria(c: ToolCtx, a: Args) -> ToolResult {
    let task_id = str_arg(&a, "taskId")?;
    let i: AddCriteriaInput = input(&a)?;
    validate_add_criteria_input(&i).map_err(at(&a))?;
    let created = c
        .services
        .get::<CriteriaService>()
        .add(&task_id, i, &actor(&c))
        .await?;
    let rows: Vec<Value> = created.iter().map(|x| lean_criterion(&json!(x))).collect();
    Ok(json!({ "criteria": rows }))
}

fn open_of(list: &[Criterion]) -> i64 {
    list.iter().filter(|x| !x.done).count() as i64
}

/// `criterionIds`: one tick state on several criteria of one task.
async fn update_criteria(c: ToolCtx, mut a: Args, ids: Value) -> ToolResult {
    let bad = |m: &str| AwmError::InvalidInput(format!("update_criterion: {m}"));
    if a.contains_key("criterionId") {
        return Err(bad("pass criterionId or criterionIds, not both").into());
    }
    let ids = unique_ids(ids, "criterionIds")?;
    if ids.is_empty() {
        return Err(invalid(
            "criterionIds must not be empty at criterionIds".into(),
        ));
    }
    if let Some(k) = a.keys().find(|k| !matches!(k.as_str(), "done" | "agentId")) {
        return Err(bad(&format!("\"{k}\" needs a single criterionId")).into());
    }
    let Some(done) = a.remove("done").and_then(|v| v.as_bool()) else {
        return Err(bad("criterionIds needs done").into());
    };
    let svc = c.services.get::<CriteriaService>();
    let updated = svc.set_done_many(&ids, done, None, &actor(&c)).await?;
    let task_id = &updated[0].task_id;
    let rows: Vec<Value> = updated
        .iter()
        .map(|x| json!({"id": x.id, "done": x.done}))
        .collect();
    let open = open_of(&svc.list_of(task_id).await?);
    Ok(json!({"ok": true, "taskId": task_id, "criteria": rows, "criteriaOpen": open}))
}

async fn update_criterion(c: ToolCtx, mut a: Args) -> ToolResult {
    if let Some(ids) = a.remove("criterionIds") {
        return update_criteria(c, a, ids).await;
    }
    // Not `required` in the schema (criterionIds replaces it), so worded here like the wrapper does.
    if !a.contains_key("criterionId") {
        let m = missing_arg_message("update_criterion", "criterionId");
        let r = invalid_params(&format!("Input validation error: {m}"));
        return Err(ToolError::Result(Box::new(r)));
    }
    let id = str_arg(&a, "criterionId")?;
    let position = a.get("position").and_then(Value::as_i64);
    let i: UpdateCriterionInput = input(&a)?;
    let svc = c.services.get::<CriteriaService>();
    let actor = actor(&c);
    let Some(position) = position else {
        validate_update_criterion_input(&i).map_err(at(&a))?;
        let updated = svc.update(&id, i, &actor).await?;
        let open = open_of(&svc.list_of(&updated.task_id).await?);
        return Ok(criterion_ack(&updated, open));
    };
    // Position alone must not trip the text / done refine; parse those only when given.
    let current = if i.text.is_some() || i.done.is_some() {
        validate_update_criterion_input(&i).map_err(at(&a))?;
        Some(svc.update(&id, i, &actor).await?)
    } else {
        None
    };
    let task_id = match &current {
        Some(x) => x.task_id.clone(),
        None => svc.get(&id).await?.task_id,
    };
    let siblings: Vec<Criterion> = svc
        .list_of(&task_id)
        .await?
        .into_iter()
        .filter(|x| x.id != id)
        .collect();
    let before = usize::try_from(position - 1)
        .ok()
        .and_then(|n| siblings.get(n))
        .map(|x| x.id.clone());
    let moved = svc
        .move_to(
            &id,
            MoveCriterionInput {
                before_id: Some(before),
            },
            &actor,
        )
        .await?;
    let open = open_of(&svc.list_of(&moved.task_id).await?);
    Ok(criterion_ack(&moved, open))
}

async fn remove_criterion(c: ToolCtx, a: Args) -> ToolResult {
    let id = str_arg(&a, "criterionId")?;
    c.services
        .get::<CriteriaService>()
        .remove(&id, &actor(&c))
        .await?;
    Ok(json!({ "removed": id }))
}
