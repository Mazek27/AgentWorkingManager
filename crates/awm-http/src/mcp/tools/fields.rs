//! MCP tools of the `fields` group (AWM-752): list_fields, define_field, set_field.

use super::tasks::{actor, at, obj, touch};
use crate::mcp::registry::{Args, ToolCtx, ToolFn, ToolResult, input, tool};
use crate::mcp::results::trim;
use awm_core::services::fields::FieldsService;
use awm_core::services::task_fields::named_field_values;
use awm_core::services::tasks::TasksService;
use awm_shared::model_a::{
    DefineFieldInput, SetFieldValueInput, normalize_define_field_options,
    validate_define_field_input, validate_set_field_value_input,
};
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("list_fields", tool(list_fields)),
        ("define_field", tool(define_field)),
        ("set_field", tool(set_field)),
    ]
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectOnly {
    project_id: String,
}

async fn list_fields(c: ToolCtx, a: Args) -> ToolResult {
    let i: ProjectOnly = input(&a)?;
    touch(&c).await?;
    let live = c
        .services
        .get::<FieldsService>()
        .live_of(&i.project_id)
        .await?;
    let fields: Vec<Value> = live
        .iter()
        .map(|f| {
            let mut o = json!({
                "name": f.name, "type": f.field_type, "required": f.required,
                "onCard": f.on_card, "inList": f.in_list, "filterable": f.filterable,
            });
            if f.field_type.is_choice() {
                o["options"] = json!(f.options.iter().map(|x| &x.name).collect::<Vec<_>>());
            }
            o
        })
        .collect();
    Ok(json!({ "fields": fields }))
}

async fn define_field(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let mut i: DefineFieldInput = input(&a)?;
    validate_define_field_input(&i).map_err(at(&a))?;
    i.options = i.options.map(|o| normalize_define_field_options(&o));
    let (field, created) = c
        .services
        .get::<FieldsService>()
        .define_by_name(i, &actor(&c))
        .await?;
    Ok(json!({
        "name": field.name, "type": field.field_type,
        "options": field.options.iter().map(|o| &o.name).collect::<Vec<_>>(),
        "created": created,
    }))
}

async fn set_field(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: SetFieldValueInput = input(&a)?;
    validate_set_field_value_input(&i).map_err(at(&a))?;
    let detail = c
        .services
        .get::<TasksService>()
        .set_field_value(&i.task_id, &i.name, i.value, &actor(&c))
        .await?;
    let live = c
        .services
        .get::<FieldsService>()
        .live_of(&detail.task.project_id)
        .await?;
    let named = named_field_values(&live, detail.task.fields.as_ref());
    Ok(Value::Object(trim(&obj(&detail), named)))
}
