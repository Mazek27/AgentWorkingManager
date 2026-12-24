//! Queries of the `questions` service (`services/questions.ts`), with the question reads of `task-queries.ts`
//! (`queryQuestions`, `questionsOf`, `taskKeySql`) as STAND-INs (task_queries, AWM-728).

use crate::Conn;
use crate::cols::Cols;
use crate::rows::QuestionsRow;
use sqlx::{AssertSqlSafe, FromRow};

type R<T> = Result<T, sqlx::Error>;

/// A question row with the joined names of `queryQuestions`.
#[derive(Debug, Clone, PartialEq)]
pub struct QuestionView {
    pub row: QuestionsRow,
    pub asked_by_name: Option<String>,
    pub to_user_name: Option<String>,
    pub answered_by_user_name: Option<String>,
}

impl<'r, C: Cols> FromRow<'r, C> for QuestionView {
    fn from_row(row: &'r C) -> Result<Self, sqlx::Error> {
        Ok(Self {
            row: QuestionsRow::from_row(row)?,
            asked_by_name: row.col("asked_by_name")?,
            to_user_name: row.col("to_user_name")?,
            answered_by_user_name: row.col("answered_by_user_name")?,
        })
    }
}

/// Which questions a listing covers (the `where` of `queryQuestions`).
#[derive(Debug, Clone, Default)]
pub struct Filter<'a> {
    pub id: Option<&'a str>,
    pub task_id: Option<&'a str>,
    pub project_id: Option<&'a str>,
    /// `None` = every project; `Some(ids)` = these projects only.
    pub project_ids: Option<&'a [String]>,
    /// Asked by this agent or by any agent below it (`agents.parent_agent_id`).
    pub asked_by_or_under: Option<&'a str>,
    pub status: Option<&'a str>,
    pub provisional: Option<&'a str>,
    /// `answered_at > since`.
    pub answered_after: Option<&'a str>,
    /// Leaves out questions of deleted tasks.
    pub live_task: bool,
    pub limit: Option<i64>,
}

/// STAND-IN (task_queries, AWM-728): `queryQuestions`, newest first (`created_at`, then rowid).
pub async fn query(conn: &mut Conn, f: &Filter<'_>) -> R<Vec<QuestionView>> {
    let mut sql = String::from(
        "SELECT q.*, a.name AS asked_by_name, tu.name AS to_user_name, au.name AS answered_by_user_name \
         FROM questions q LEFT JOIN agents a ON a.id = q.asked_by_agent_id \
         LEFT JOIN users tu ON tu.id = q.to_user_id LEFT JOIN users au ON au.id = q.answered_by_user_id WHERE 1 = 1",
    );
    let mut binds: Vec<&str> = Vec::new();
    for (col, v) in [
        ("q.id", f.id),
        ("q.task_id", f.task_id),
        ("q.project_id", f.project_id),
        ("q.status", f.status),
        ("q.provisional", f.provisional),
    ] {
        if let Some(v) = v {
            sql.push_str(&format!(" AND {col} = ?"));
            binds.push(v);
        }
    }
    if let Some(id) = f.asked_by_or_under {
        // UNION (not UNION ALL) also ends a corrupt parent cycle.
        sql.push_str(
            " AND q.asked_by_agent_id IN (WITH RECURSIVE tree(id) AS (VALUES (? COLLATE \"C\") UNION \
             SELECT c.id FROM agents c JOIN tree ON c.parent_agent_id = tree.id) SELECT id FROM tree)",
        );
        binds.push(id);
    }
    if let Some(since) = f.answered_after {
        sql.push_str(" AND q.answered_at > ?");
        binds.push(since);
    }
    if let Some(ids) = f.project_ids {
        let marks = vec!["?"; ids.len()].join(", ");
        sql.push_str(&format!(" AND q.project_id IN ({marks})"));
        binds.extend(ids.iter().map(String::as_str));
    }
    if f.live_task {
        sql.push_str(
            " AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = q.task_id AND t.deleted_at IS NULL)",
        );
    }
    sql.push_str(" ORDER BY q.created_at DESC, q.rowid DESC");
    if let Some(n) = f.limit {
        sql.push_str(&format!(" LIMIT {n}"));
    }
    let mut q = crate::query_as::<_, QuestionView>(AssertSqlSafe(sql));
    for b in binds {
        q = q.bind(b);
    }
    q.fetch_all(conn).await
}

pub async fn get(conn: &mut Conn, id: &str) -> R<Option<QuestionView>> {
    let f = Filter {
        id: Some(id),
        ..Filter::default()
    };
    Ok(query(conn, &f).await?.into_iter().next())
}

pub async fn count_open(conn: &mut Conn, task_id: &str) -> R<i64> {
    crate::query_scalar("SELECT COUNT(*) FROM questions WHERE task_id = ? AND status = 'open'")
        .bind(task_id)
        .fetch_one(conn)
        .await
}

/// When each open question of the agent for the same addressee was asked, oldest first; provisional and trashed-task
/// ones are left out (the owner was not asked about them).
pub async fn open_asked_at(
    conn: &mut Conn,
    agent_id: &str,
    to_user_id: Option<&str>,
) -> R<Vec<String>> {
    crate::query_scalar(
        "SELECT q.created_at FROM questions q JOIN tasks t ON t.id = q.task_id WHERE q.asked_by_agent_id = ? \
         AND q.to_user_id IS NOT DISTINCT FROM ? AND q.status = 'open' AND q.provisional IS NULL AND t.deleted_at IS NULL \
         ORDER BY q.created_at",
    )
    .bind(agent_id)
    .bind(to_user_id)
    .fetch_all(conn)
    .await
}

/// `(task_id, deleted_at)` of a subtask.
pub async fn subtask_owner(conn: &mut Conn, id: &str) -> R<Option<(String, Option<String>)>> {
    crate::query_as("SELECT task_id, deleted_at FROM subtasks WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn insert(conn: &mut Conn, r: &QuestionsRow) -> R<()> {
    crate::query(
        "INSERT INTO questions (id, project_id, task_id, subtask_id, asked_by_agent_id, question, options, status, answer, \
         answered_by_agent_id, answered_at, created_at, updated_at, to_user_id, answered_by_user_id, kind, cancel_reason, \
         recommended, if_no_answer, provisional, topic) \
         VALUES (?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&r.id)
    .bind(&r.project_id)
    .bind(&r.task_id)
    .bind(&r.subtask_id)
    .bind(&r.asked_by_agent_id)
    .bind(&r.question)
    .bind(&r.options)
    .bind(&r.status)
    .bind(&r.answer)
    .bind(&r.answered_by_agent_id)
    .bind(&r.answered_at)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .bind(&r.to_user_id)
    .bind(&r.answered_by_user_id)
    .bind(&r.kind)
    .bind(&r.cancel_reason)
    .bind(&r.recommended)
    .bind(&r.if_no_answer)
    .bind(&r.provisional)
    .bind(&r.topic)
    .execute(conn)
    .await?;
    Ok(())
}

/// Marks a question answered; `provisional` = the verdict on a provisional answer (`None` for a plain question).
pub async fn answer(
    conn: &mut Conn,
    id: &str,
    answer: &str,
    by_agent: Option<&str>,
    by_user: Option<&str>,
    provisional: Option<&str>,
    ts: &str,
) -> R<()> {
    crate::query(
        "UPDATE questions SET status = 'answered', answer = ?, answered_by_agent_id = ?, answered_by_user_id = ?, \
         provisional = ?, answered_at = ?, updated_at = ? WHERE id = ?",
    )
    .bind(answer)
    .bind(by_agent)
    .bind(by_user)
    .bind(provisional)
    .bind(ts)
    .bind(ts)
    .bind(id)
    .execute(conn)
    .await?;
    Ok(())
}

/// Marks a question cancelled; `reason` `None` leaves `cancel_reason` as it is.
pub async fn cancel(conn: &mut Conn, id: &str, reason: Option<&str>, ts: &str) -> R<()> {
    crate::query(
        "UPDATE questions SET status = 'cancelled', cancel_reason = COALESCE(?, cancel_reason), answered_at = ?, \
         updated_at = ? WHERE id = ?",
    )
    .bind(reason)
    .bind(ts)
    .bind(ts)
    .bind(id)
    .execute(conn)
    .await?;
    Ok(())
}

pub async fn project_names(conn: &mut Conn, ids: &[String]) -> R<Vec<(String, String)>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT id, name FROM projects WHERE id IN ({})",
        vec!["?"; ids.len()].join(", ")
    );
    let mut q = crate::query_as(AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// STAND-IN (task_queries `taskKeySql`, AWM-728): `(id, key, title)` of the tasks.
pub async fn task_refs(
    conn: &mut Conn,
    ids: &[String],
) -> R<Vec<(String, Option<String>, String)>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT t.id, (SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number, t.title \
         FROM tasks t WHERE t.id IN ({})",
        vec!["?"; ids.len()].join(", ")
    );
    let mut q = crate::query_as(AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// `(id, project_id, created_at)` of the owner-action tasks that wait for the human (`GET /api/waiting`); `project_ids`
/// as in `Filter`.
pub async fn owner_tasks(
    conn: &mut Conn,
    project_ids: Option<&[String]>,
) -> R<Vec<(String, String, String)>> {
    let mut sql = String::from(
        "SELECT id, project_id, created_at FROM tasks WHERE owner_action = TRUE AND status <> 'done' \
         AND archived_at IS NULL AND deleted_at IS NULL",
    );
    if let Some(ids) = project_ids {
        let marks = vec!["?"; ids.len()].join(", ");
        sql.push_str(&format!(" AND project_id IN ({marks})"));
    }
    let mut q = crate::query_as(AssertSqlSafe(sql));
    for id in project_ids.unwrap_or_default() {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// `FROM` / `WHERE` of the handoff half of `GET /api/waiting`: one row `a` per `summary.ownerActions[]` item (with a text)
/// of a done, live task. Shared with `projects::owner_action_counts`.
pub(super) const HANDOFF_ACTIONS: &str = "FROM tasks t, \
     json_each(CASE WHEN json_valid(t.summary) THEN t.summary ELSE '{}' END, '$.ownerActions') a \
     WHERE t.status = 'done' AND t.archived_at IS NULL AND t.deleted_at IS NULL \
     AND json_type(t.summary, a.fullkey || '.text') = 'text'";

/// [`HANDOFF_ACTIONS`] on PostgreSQL: `a` has `value` (the item) and `n` (its place, from 1).
pub(super) const HANDOFF_ACTIONS_PG: &str = "FROM tasks t, \
     jsonb_array_elements(CASE WHEN jsonb_typeof(t.summary->'ownerActions') = 'array' \
     THEN t.summary->'ownerActions' ELSE '[]' END) WITH ORDINALITY AS a(value, n) \
     WHERE t.status = 'done' AND t.archived_at IS NULL AND t.deleted_at IS NULL \
     AND jsonb_typeof(a.value->'text') = 'string'";

/// `(task id, project_id, task key, task title, since, index of the action, text)`.
pub type HandoffAction = (String, String, Option<String>, String, String, i64, String);

/// The owner actions of handoffs that wait for the human; `since` = when the handoff was written. `project_ids` as in
/// `Filter`.
pub async fn handoff_actions(
    conn: &mut Conn,
    project_ids: Option<&[String]>,
) -> R<Vec<HandoffAction>> {
    let (since, index, text, from) = if conn.is_pg() {
        (
            "t.summary->>'createdAt'",
            "a.n - 1",
            "a.value->>'text'",
            HANDOFF_ACTIONS_PG,
        )
    } else {
        (
            "json_extract(t.summary, '$.createdAt')",
            "a.key",
            "json_extract(t.summary, a.fullkey || '.text')",
            HANDOFF_ACTIONS,
        )
    };
    let mut sql = format!(
        "SELECT t.id, t.project_id, \
         (SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number, \
         t.title, COALESCE({since}, t.updated_at), \
         {index}, {text} {from}"
    );
    if let Some(ids) = project_ids {
        let marks = vec!["?"; ids.len()].join(", ");
        sql.push_str(&format!(" AND t.project_id IN ({marks})"));
    }
    let mut q = crate::query_as(AssertSqlSafe(sql));
    for id in project_ids.unwrap_or_default() {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}

/// `(prerequisite id, id, key, title, status)` of the live, not done dependents of the tasks, board order.
pub async fn open_dependents(
    conn: &mut Conn,
    ids: &[String],
) -> R<Vec<(String, String, Option<String>, String, String)>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT d.depends_on_task_id, t.id, (SELECT p.key FROM projects p WHERE p.id = t.project_id) || '-' || t.number, \
         t.title, t.status FROM task_dependencies d JOIN tasks t ON t.id = d.task_id \
         WHERE t.deleted_at IS NULL AND t.status <> 'done' AND d.depends_on_task_id IN ({}) \
         ORDER BY t.position, t.created_at, t.id",
        vec!["?"; ids.len()].join(", ")
    );
    let mut q = crate::query_as(AssertSqlSafe(sql));
    for id in ids {
        q = q.bind(id);
    }
    q.fetch_all(conn).await
}
