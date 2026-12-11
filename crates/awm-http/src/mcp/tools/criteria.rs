//! MCP tools of the `criteria` group (AWM-750): add_criteria, update_criterion, remove_criterion.

use super::tasks::{actor, at, str_arg};
use crate::mcp::registry::{Args, ToolCtx, ToolFn, ToolResult, input, tool};
use crate::mcp::results::{criterion_ack, lean_criterion};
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

async fn update_criterion(c: ToolCtx, a: Args) -> ToolResult {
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
