//! The task resources of `/mcp` (`resources.ts`): `awm://project/{projectId}/tasks` and `awm://task/{taskId}` read the
//! same JSON as `list_tasks` / `get_task`. Reads carry no agentId: they touch nothing.

use super::results::{Obj, list_item, task_result};
use super::tools::tasks::obj;
use awm_core::errors::AwmError;
use awm_core::services::Services;
use awm_core::services::projects::ProjectsService;
use awm_core::services::task_queries::TaskListItems;
use awm_core::services::tasks::{GetTaskOptions, TasksService};
use awm_shared::model_b::TaskFilter;
use serde_json::{Value, json};

/// Max open tasks in resources/list (newest `updatedAt` first); older ones stay readable by URI.
pub const RESOURCE_LIST_LIMIT: i64 = 100;

/// `{tasks: [listItem]}` of a project (archived tasks excluded).
pub async fn project_tasks(services: &Services, project_id: &str) -> Result<Value, AwmError> {
    let items = services
        .get::<TasksService>()
        .list(project_id, &TaskFilter::default(), None)
        .await?;
    let rows: Vec<Value> = match &items {
        TaskListItems::Full(v) => v
            .iter()
            .map(|t| Value::Object(list_item(&obj(t))))
            .collect(),
        _ => Vec::new(),
    };
    Ok(json!({ "tasks": rows }))
}

/// The `get_task` full result of a task.
pub async fn task(services: &Services, task_id: &str) -> Result<Value, AwmError> {
    let detail = obj(&services
        .get::<TasksService>()
        .must_get(task_id, GetTaskOptions::default())
        .await?);
    let project_id = detail
        .get("projectId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let project = services
        .get::<ProjectsService>()
        .must_get(project_id)
        .await?;
    let out: Obj = task_result(&detail, json!(project.definition_of_done), Obj::new());
    Ok(Value::Object(out))
}
