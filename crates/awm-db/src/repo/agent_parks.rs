//! Queries of the `agent_parks` service (docs/plans/park-and-wake.md section 2).

use crate::repo::task_queries::rollups::ids_json;
use crate::rows::AgentParksRow;
use sqlx::{FromRow, Row, SqliteConnection};

type R<T> = Result<T, sqlx::Error>;

/// A park record with the parked agent's name.
#[derive(Debug, Clone, PartialEq)]
pub struct NamedPark {
    pub row: AgentParksRow,
    pub agent_name: String,
}

fn named(r: &sqlx::sqlite::SqliteRow) -> R<NamedPark> {
    Ok(NamedPark {
        row: AgentParksRow::from_row(r)?,
        agent_name: r.try_get("agent_name")?,
    })
}

pub async fn get(conn: &mut SqliteConnection, agent_id: &str) -> R<Option<NamedPark>> {
    sqlx::query(
        "SELECT p.*, a.name AS agent_name FROM agent_parks p INNER JOIN agents a ON a.id = p.agent_id \
         WHERE p.agent_id = ?",
    )
    .bind(agent_id)
    .fetch_optional(conn)
    .await?
    .as_ref()
    .map(named)
    .transpose()
}

/// The task's parked agents, longest wait first.
pub async fn of_task(conn: &mut SqliteConnection, task_id: &str) -> R<Vec<NamedPark>> {
    sqlx::query(
        "SELECT p.*, a.name AS agent_name FROM agent_parks p INNER JOIN agents a ON a.id = p.agent_id \
         WHERE p.task_id = ? ORDER BY p.since, p.agent_id",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await?
    .iter()
    .map(named)
    .collect()
}

/// The parked agents of the tasks `ids`, longest wait first.
pub async fn of_tasks(conn: &mut SqliteConnection, ids: &[String]) -> R<Vec<NamedPark>> {
    sqlx::query(
        "SELECT p.*, a.name AS agent_name FROM agent_parks p INNER JOIN agents a ON a.id = p.agent_id \
         WHERE p.task_id IN (SELECT value FROM json_each(?)) ORDER BY p.since, p.agent_id",
    )
    .bind(ids_json(ids))
    .fetch_all(conn)
    .await?
    .iter()
    .map(named)
    .collect()
}

pub async fn insert(conn: &mut SqliteConnection, r: &AgentParksRow) -> R<()> {
    sqlx::query(
        "INSERT INTO agent_parks (agent_id, task_id, subtask_id, kind, target, resume, session_id, \
         harness_agent_id, since, deadline, wake_claimed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.agent_id)
    .bind(&r.task_id)
    .bind(&r.subtask_id)
    .bind(&r.kind)
    .bind(&r.target)
    .bind(&r.resume)
    .bind(&r.session_id)
    .bind(&r.harness_agent_id)
    .bind(&r.since)
    .bind(&r.deadline)
    .bind(&r.wake_claimed_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn delete(conn: &mut SqliteConnection, agent_id: &str) -> R<()> {
    sqlx::query("DELETE FROM agent_parks WHERE agent_id = ?")
        .bind(agent_id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Takes the one wake of the record that started at `since`; false = another record, or already taken.
pub async fn claim_wake(
    conn: &mut SqliteConnection,
    agent_id: &str,
    since: &str,
    at: &str,
) -> R<bool> {
    sqlx::query(
        "UPDATE agent_parks SET wake_claimed_at = ? WHERE agent_id = ? AND since = ? AND wake_claimed_at IS NULL",
    )
    .bind(at)
    .bind(agent_id)
    .bind(since)
    .execute(conn)
    .await
    .map(|r| r.rows_affected() == 1)
}

/// Gives back the claim made at `claimed_at` on the record that started at `since`; false = not that claim.
pub async fn return_wake(
    conn: &mut SqliteConnection,
    agent_id: &str,
    since: &str,
    claimed_at: &str,
) -> R<bool> {
    sqlx::query(
        "UPDATE agent_parks SET wake_claimed_at = NULL WHERE agent_id = ? AND since = ? AND wake_claimed_at = ?",
    )
    .bind(agent_id)
    .bind(since)
    .bind(claimed_at)
    .execute(conn)
    .await
    .map(|r| r.rows_affected() == 1)
}
