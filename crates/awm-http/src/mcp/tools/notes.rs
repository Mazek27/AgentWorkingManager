//! MCP tools of the `notes` group (AWM-750): add_note, get_project_notes, set_project_notes.

use super::tasks::{actor, at, str_arg, touch};
use crate::mcp::registry::{Args, ToolCtx, ToolFn, ToolResult, input, tool};
use crate::mcp::results::{js_len, note_ack};
use awm_core::services::decisions::DecisionsService;
use awm_core::services::projects::ProjectsService;
use awm_core::services::tasks::TasksService;
use awm_shared::model_a::{SetProjectNotesInput, validate_set_project_notes_input};
use awm_shared::model_c::{AddNoteInput, validate_add_note_input};
use serde_json::json;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("add_note", tool(add_note)),
        ("get_project_notes", tool(get_project_notes)),
        ("set_project_notes", tool(set_project_notes)),
    ]
}

async fn add_note(c: ToolCtx, a: Args) -> ToolResult {
    let task_id = str_arg(&a, "taskId")?;
    let i: AddNoteInput = input(&a)?;
    validate_add_note_input(&i).map_err(at(&a))?;
    let entry = c
        .services
        .get::<TasksService>()
        .add_note_entry(&task_id, &i, &actor(&c), None)
        .await?;
    Ok(note_ack(&entry))
}

async fn get_project_notes(c: ToolCtx, a: Args) -> ToolResult {
    let project_id = str_arg(&a, "projectId")?;
    touch(&c).await?;
    let n = c
        .services
        .get::<ProjectsService>()
        .get_notes(&project_id)
        .await?;
    Ok(json!(n))
}

async fn set_project_notes(c: ToolCtx, a: Args) -> ToolResult {
    let project_id = str_arg(&a, "projectId")?;
    let i: SetProjectNotesInput = input(&a)?;
    validate_set_project_notes_input(&i).map_err(at(&a))?;
    touch(&c).await?;
    let n = c
        .services
        .get::<ProjectsService>()
        .set_notes(&project_id, i, &actor(&c))
        .await?;
    let length = n.notes.as_deref().map_or(0, js_len);
    // Notes share the register budget with the accepted decisions (CONTRACT "Decision log").
    let truncated = c
        .services
        .get::<DecisionsService>()
        .notes_truncated_in_register(&project_id)
        .await?;
    Ok(json!({
        "projectId": project_id,
        "version": n.version,
        "length": length,
        "truncatedInRegister": truncated,
    }))
}
