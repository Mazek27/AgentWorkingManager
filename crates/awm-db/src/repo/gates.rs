//! Queries of the `gates` service (`services/gates.ts`): the latest gate check lives on `tasks.gate_check` (JSON).
//! The live-task lookup is `repo::checks::task_ref`.

use crate::Conn;

type R<T> = Result<T, sqlx::Error>;

/// The stored `tasks.gate_check` JSON text; `None` when the task has none (or does not exist).
pub async fn gate_check_of(conn: &mut Conn, task_id: &str) -> R<Option<String>> {
    let v: Option<Option<String>> =
        crate::query_scalar("SELECT gate_check::text FROM tasks WHERE id = ?")
            .bind(task_id)
            .fetch_optional(conn)
            .await?;
    Ok(v.flatten())
}

/// Stores the check; `updated_at` is not touched (a gate observation is not a change of the task).
pub async fn set_gate_check(conn: &mut Conn, task_id: &str, json: &str) -> R<()> {
    crate::query("UPDATE tasks SET gate_check = ?::jsonb WHERE id = ?")
        .bind(json)
        .bind(task_id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// The project's stored `gates` JSON text.
pub async fn project_gates(conn: &mut Conn, project_id: &str) -> R<Option<String>> {
    crate::query_scalar("SELECT gates::text FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(conn)
        .await
}
