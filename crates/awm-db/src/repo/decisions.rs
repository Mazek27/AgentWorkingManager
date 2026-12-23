//! Queries of the `decisions` service (`services/decisions.ts`): decisions and their votes.

use crate::rows::{DecisionVotesRow, DecisionsRow};
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// One decision (the service joins the task titles with [`task_titles`]).
pub async fn find(conn: &mut SqliteConnection, id: &str) -> R<Option<DecisionsRow>> {
    sqlx::query_as("SELECT * FROM decisions WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// Every decision of the project by number.
pub async fn list(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<DecisionsRow>> {
    sqlx::query_as("SELECT * FROM decisions WHERE project_id = ? ORDER BY number ASC")
        .bind(project_id)
        .fetch_all(conn)
        .await
}

/// `(task id, title)` of the tasks the project's decisions point at (a trashed task keeps its title).
pub async fn task_titles(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(String, String)>> {
    sqlx::query_as(
        "SELECT t.id, t.title FROM tasks t WHERE t.id IN (SELECT task_id FROM decisions WHERE project_id = ?)",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

pub async fn max_number(conn: &mut SqliteConnection, project_id: &str) -> R<Option<i64>> {
    sqlx::query_scalar("SELECT MAX(number) FROM decisions WHERE project_id = ?")
        .bind(project_id)
        .fetch_one(conn)
        .await
}

pub async fn id_by_number(
    conn: &mut SqliteConnection,
    project_id: &str,
    number: i64,
) -> R<Option<String>> {
    sqlx::query_scalar("SELECT id FROM decisions WHERE project_id = ? AND number = ?")
        .bind(project_id)
        .bind(number)
        .fetch_optional(conn)
        .await
}

pub async fn insert(conn: &mut SqliteConnection, r: &DecisionsRow) -> R<()> {
    sqlx::query(
        "INSERT INTO decisions (id, project_id, number, title, context, decision, consequences, status, supersedes_id, \
         task_id, agent_id, agent_name, user_id, user_name, created_at, updated_at, decided_at, \
         topic, limits, valid_until, revoked_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(r.number)
    .bind(&r.title)
    .bind(&r.context)
    .bind(&r.decision)
    .bind(&r.consequences)
    .bind(&r.status)
    .bind(&r.supersedes_id)
    .bind(&r.task_id)
    .bind(&r.agent_id)
    .bind(&r.agent_name)
    .bind(&r.user_id)
    .bind(&r.user_name)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .bind(&r.decided_at)
    .bind(&r.topic)
    .bind(&r.limits)
    .bind(&r.valid_until)
    .bind(&r.revoked_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Writes the columns `update` can change (text fields, task link, verdict) from `r`.
pub async fn update(conn: &mut SqliteConnection, r: &DecisionsRow) -> R<()> {
    sqlx::query(
        "UPDATE decisions SET title = ?, context = ?, decision = ?, consequences = ?, task_id = ?, status = ?, \
         decided_at = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&r.title)
    .bind(&r.context)
    .bind(&r.decision)
    .bind(&r.consequences)
    .bind(&r.task_id)
    .bind(&r.status)
    .bind(&r.decided_at)
    .bind(&r.updated_at)
    .bind(&r.id)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn set_superseded(conn: &mut SqliteConnection, id: &str, ts: &str) -> R<()> {
    sqlx::query("UPDATE decisions SET status = 'superseded', updated_at = ? WHERE id = ?")
        .bind(ts)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn set_revoked(conn: &mut SqliteConnection, id: &str, ts: &str) -> R<()> {
    sqlx::query("UPDATE decisions SET revoked_at = ?, updated_at = ? WHERE id = ?")
        .bind(ts)
        .bind(ts)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// The accepted decisions, newest (highest number) first; revoked and expired grants are among them.
pub async fn accepted(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<DecisionsRow>> {
    sqlx::query_as(
        "SELECT * FROM decisions WHERE project_id = ? AND status = 'accepted' ORDER BY number DESC",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// STAND-IN (task_queries, AWM-728): `mustGetLiveTaskRef`; `(project_id, deleted_at)` of the task.
pub async fn task_ref(
    conn: &mut SqliteConnection,
    id: &str,
) -> R<Option<(String, Option<String>)>> {
    sqlx::query_as("SELECT project_id, deleted_at FROM tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

// --- votes

/// `(decision id, vote, count)` per decision and vote of the project.
pub async fn vote_counts(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> R<Vec<(String, String, i64)>> {
    sqlx::query_as(
        "SELECT decision_id, vote, COUNT(*) FROM decision_votes WHERE project_id = ? GROUP BY decision_id, vote",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// `(decision id, vote)` of one voter in the project.
pub async fn votes_of_voter(
    conn: &mut SqliteConnection,
    project_id: &str,
    voter_kind: &str,
    voter_id: &str,
) -> R<Vec<(String, String)>> {
    sqlx::query_as(
        "SELECT decision_id, vote FROM decision_votes WHERE project_id = ? AND voter_kind = ? AND voter_id = ?",
    )
    .bind(project_id)
    .bind(voter_kind)
    .bind(voter_id)
    .fetch_all(conn)
    .await
}

/// `(vote id, vote)` of one voter on one decision.
pub async fn find_vote(
    conn: &mut SqliteConnection,
    decision_id: &str,
    voter_kind: &str,
    voter_id: &str,
) -> R<Option<(String, String)>> {
    sqlx::query_as(
        "SELECT id, vote FROM decision_votes WHERE decision_id = ? AND voter_kind = ? AND voter_id = ?",
    )
    .bind(decision_id)
    .bind(voter_kind)
    .bind(voter_id)
    .fetch_optional(conn)
    .await
}

pub async fn insert_vote(conn: &mut SqliteConnection, r: &DecisionVotesRow) -> R<()> {
    sqlx::query(
        "INSERT INTO decision_votes (id, decision_id, project_id, voter_kind, voter_id, voter_name, vote, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.decision_id)
    .bind(&r.project_id)
    .bind(&r.voter_kind)
    .bind(&r.voter_id)
    .bind(&r.voter_name)
    .bind(&r.vote)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn update_vote(
    conn: &mut SqliteConnection,
    id: &str,
    vote: &str,
    voter_name: Option<&str>,
    ts: &str,
) -> R<()> {
    sqlx::query("UPDATE decision_votes SET vote = ?, voter_name = ?, updated_at = ? WHERE id = ?")
        .bind(vote)
        .bind(voter_name)
        .bind(ts)
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn delete_vote(conn: &mut SqliteConnection, id: &str) -> R<()> {
    sqlx::query("DELETE FROM decision_votes WHERE id = ?")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Every vote on the decision, oldest first.
pub async fn voters(conn: &mut SqliteConnection, decision_id: &str) -> R<Vec<DecisionVotesRow>> {
    sqlx::query_as(
        "SELECT * FROM decision_votes WHERE decision_id = ? ORDER BY created_at ASC, id ASC",
    )
    .bind(decision_id)
    .fetch_all(conn)
    .await
}
