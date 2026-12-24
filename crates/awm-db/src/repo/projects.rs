//! Queries of the `projects` service (`services/projects.ts`). Rows come back as `awm_db::rows` types; the service
//! converts them to `awm-shared` entities.

use super::questions::{HANDOFF_ACTIONS, HANDOFF_ACTIONS_PG};
use crate::Conn;
use crate::rows::{ProjectNotesRow, ProjectsRow};
use sqlx::AssertSqlSafe;

type R<T> = Result<T, sqlx::Error>;

pub async fn get(conn: &mut Conn, id: &str) -> R<Option<ProjectsRow>> {
    crate::query_as("SELECT * FROM projects WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// `projects.name` is declared COLLATE NOCASE, so this lookup is case-insensitive.
pub async fn get_by_name(conn: &mut Conn, name: &str) -> R<Option<ProjectsRow>> {
    crate::query_as("SELECT * FROM projects WHERE lower(name) = lower(? COLLATE \"C\")")
        .bind(name)
        .fetch_optional(conn)
        .await
}

pub async fn get_by_key(conn: &mut Conn, key: &str) -> R<Option<ProjectsRow>> {
    // -- dialect: sqlite (COLLATE NOCASE, like the unique index projects_key_uq)
    crate::query_as("SELECT * FROM projects WHERE lower(key) = lower(? COLLATE \"C\")")
        .bind(key)
        .fetch_optional(conn)
        .await
}

/// Every project key in use (input of `derive_project_key`).
pub async fn keys(conn: &mut Conn) -> R<Vec<String>> {
    let rows: Vec<(String,)> = crate::query_as("SELECT key FROM projects WHERE key IS NOT NULL")
        .fetch_all(conn)
        .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

/// `(id, repo_url)` of every project with a repository (compared in memory with `same_repo_url`).
pub async fn repo_urls(conn: &mut Conn) -> R<Vec<(String, String)>> {
    crate::query_as("SELECT id, repo_url FROM projects WHERE repo_url IS NOT NULL")
        .fetch_all(conn)
        .await
}

pub async fn list(conn: &mut Conn) -> R<Vec<ProjectsRow>> {
    crate::query_as("SELECT * FROM projects ORDER BY lower(name)")
        .fetch_all(conn)
        .await
}

/// Insert of every column the API owns; `pr_sync_etag` stays NULL.
pub async fn insert(conn: &mut Conn, r: &ProjectsRow) -> R<()> {
    crate::query(
        "INSERT INTO projects (id, name, root_path, description, created_at, updated_at, repo_url, definition_of_done, \
         github_repo, agent_cleanup, review_required, wip_limit, root_paths, key, next_task_number, visibility, \
         pr_merge_action, pr_key_match, gates, require_criteria, auto_resume, budget_usd, tool_trace, owner_away) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?::jsonb, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?::jsonb, ?, ?::jsonb, ?, ?, ?::jsonb)",
    )
    .bind(&r.id)
    .bind(&r.name)
    .bind(&r.root_path)
    .bind(&r.description)
    .bind(&r.created_at)
    .bind(&r.updated_at)
    .bind(&r.repo_url)
    .bind(&r.definition_of_done)
    .bind(&r.github_repo)
    .bind(&r.agent_cleanup)
    .bind(r.review_required)
    .bind(r.wip_limit)
    .bind(&r.root_paths)
    .bind(&r.key)
    .bind(r.next_task_number)
    .bind(&r.visibility)
    .bind(&r.pr_merge_action)
    .bind(r.pr_key_match)
    .bind(&r.gates)
    .bind(r.require_criteria)
    .bind(&r.auto_resume)
    .bind(r.budget_usd)
    .bind(r.tool_trace)
    .bind(&r.owner_away)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Writes the settings columns of `r` (not the task counter, visibility or the PR sync etag, which other services own).
pub async fn update(conn: &mut Conn, r: &ProjectsRow) -> R<()> {
    crate::query(
        "UPDATE projects SET name = ?, key = ?, root_path = ?, root_paths = ?::jsonb, repo_url = ?, github_repo = ?, \
         description = ?, definition_of_done = ?::jsonb, agent_cleanup = ?::jsonb, auto_resume = ?::jsonb, wip_limit = ?, \
         review_required = ?, require_criteria = ?, pr_key_match = ?, tool_trace = ?, budget_usd = ?, owner_away = ?::jsonb, \
         pr_merge_action = ?, gates = ?::jsonb, updated_at = ? WHERE id = ?",
    )
    .bind(&r.name)
    .bind(&r.key)
    .bind(&r.root_path)
    .bind(&r.root_paths)
    .bind(&r.repo_url)
    .bind(&r.github_repo)
    .bind(&r.description)
    .bind(&r.definition_of_done)
    .bind(&r.agent_cleanup)
    .bind(&r.auto_resume)
    .bind(r.wip_limit)
    .bind(r.review_required)
    .bind(r.require_criteria)
    .bind(r.pr_key_match)
    .bind(r.tool_trace)
    .bind(r.budget_usd)
    .bind(&r.owner_away)
    .bind(&r.pr_merge_action)
    .bind(&r.gates)
    .bind(&r.updated_at)
    .bind(&r.id)
    .execute(conn)
    .await
    .map(|_| ())
}

/// `(type, payload)` of the `project.dod_seeded` / `project.updated` rows (the history the DoD seeding checks).
pub async fn dod_history(conn: &mut Conn, project_id: &str) -> R<Vec<(String, String)>> {
    crate::query_as(
        "SELECT type, payload::text FROM activity WHERE project_id = ? AND type IN ('project.dod_seeded', 'project.updated')",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

pub async fn notes(conn: &mut Conn, project_id: &str) -> R<Option<ProjectNotesRow>> {
    crate::query_as("SELECT * FROM project_notes WHERE project_id = ?")
        .bind(project_id)
        .fetch_optional(conn)
        .await
}

pub async fn upsert_notes(conn: &mut Conn, r: &ProjectNotesRow) -> R<()> {
    crate::query(
        "INSERT INTO project_notes (project_id, text, version, updated_by_agent_id, updated_by_name, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?) \
         ON CONFLICT (project_id) DO UPDATE SET text = excluded.text, version = excluded.version, \
         updated_by_agent_id = excluded.updated_by_agent_id, updated_by_name = excluded.updated_by_name, \
         updated_at = excluded.updated_at",
    )
    .bind(&r.project_id)
    .bind(&r.text)
    .bind(r.version)
    .bind(&r.updated_by_agent_id)
    .bind(&r.updated_by_name)
    .bind(&r.updated_at)
    .execute(conn)
    .await
    .map(|_| ())
}

/// `(id, name)` of agent `id`.
pub async fn agent(conn: &mut Conn, id: &str) -> R<Option<(String, String)>> {
    crate::query_as("SELECT id, name FROM agents WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

// --- listing counts (`list`): `(project_id, status, n)` of live, non-archived tasks

pub async fn task_counts(conn: &mut Conn) -> R<Vec<(String, String, i64)>> {
    crate::query_as(
        "SELECT project_id, status, COUNT(*) FROM tasks WHERE archived_at IS NULL AND deleted_at IS NULL \
         GROUP BY project_id, status",
    )
    .fetch_all(conn)
    .await
}

pub async fn archived_counts(conn: &mut Conn) -> R<Vec<(String, i64)>> {
    crate::query_as(
        "SELECT project_id, COUNT(*) FROM tasks WHERE archived_at IS NOT NULL AND deleted_at IS NULL \
         GROUP BY project_id",
    )
    .fetch_all(conn)
    .await
}

pub async fn open_question_counts(conn: &mut Conn) -> R<Vec<(String, i64)>> {
    crate::query_as(
        "SELECT q.project_id, COUNT(*) FROM questions q JOIN tasks t ON t.id = q.task_id \
         WHERE q.status = 'open' AND t.deleted_at IS NULL GROUP BY q.project_id",
    )
    .fetch_all(conn)
    .await
}

/// Owner-action tasks and handoff owner actions per project, the non-question part of `GET /api/waiting` (same rules as
/// `questions::owner_tasks` / `questions::handoff_actions`).
pub async fn owner_action_counts(conn: &mut Conn) -> R<Vec<(String, i64)>> {
    let handoffs = if conn.is_pg() {
        HANDOFF_ACTIONS_PG
    } else {
        HANDOFF_ACTIONS
    };
    let sql = format!(
        "SELECT project_id, COUNT(*) FROM (SELECT project_id FROM tasks WHERE owner_action = TRUE AND status <> 'done' \
         AND archived_at IS NULL AND deleted_at IS NULL UNION ALL SELECT t.project_id {handoffs}) AS waiting \
         GROUP BY project_id"
    );
    crate::query_as(AssertSqlSafe(sql)).fetch_all(conn).await
}

/// `orphanedTask` of `task-queries.ts` (NOT_ORPHANABLE_STATUSES = done, in_review).
pub async fn orphaned_counts(conn: &mut Conn) -> R<Vec<(String, i64)>> {
    crate::query_as(
        "SELECT project_id, COUNT(*) FROM tasks WHERE archived_at IS NULL AND deleted_at IS NULL \
         AND status NOT IN ('done', 'in_review') \
         AND EXISTS (SELECT 1 FROM agents a WHERE a.id = tasks.assigned_agent_id AND a.stale_at IS NOT NULL) \
         GROUP BY project_id",
    )
    .fetch_all(conn)
    .await
}

pub async fn member_counts(conn: &mut Conn) -> R<Vec<(String, i64)>> {
    crate::query_as(
        "SELECT m.project_id, COUNT(*) FROM project_members m JOIN users u ON u.id = m.user_id \
         WHERE u.deactivated_at IS NULL GROUP BY m.project_id",
    )
    .fetch_all(conn)
    .await
}

// --- access, only as far as `projects.ts` needs it (AccessService: canSeeProject / addCreator)

/// `visibility` of project `id`.
pub async fn visibility(conn: &mut Conn, id: &str) -> R<Option<String>> {
    let r: Option<(String,)> = crate::query_as("SELECT visibility FROM projects WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await?;
    Ok(r.map(|r| r.0))
}

/// Whether `user_id` has a membership row in the project.
pub async fn is_member(conn: &mut Conn, project_id: &str, user_id: &str) -> R<bool> {
    let r: Option<(i64,)> = crate::query_as(
        "SELECT 1::bigint FROM project_members WHERE project_id = ? AND user_id = ?",
    )
    .bind(project_id)
    .bind(user_id)
    .fetch_optional(conn)
    .await?;
    Ok(r.is_some())
}

/// `(name, role, deactivated)` of user `id`.
pub async fn user(conn: &mut Conn, id: &str) -> R<Option<(String, String, bool)>> {
    let r: Option<(String, String, Option<String>)> =
        crate::query_as("SELECT name, role, deactivated_at FROM users WHERE id = ?")
            .bind(id)
            .fetch_optional(conn)
            .await?;
    Ok(r.map(|(n, role, d)| (n, role, d.is_some())))
}

pub async fn insert_member(
    conn: &mut Conn,
    project_id: &str,
    user_id: &str,
    role: &str,
    ts: &str,
) -> R<()> {
    crate::query(
        "INSERT INTO project_members (project_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(project_id)
    .bind(user_id)
    .bind(role)
    .bind(ts)
    .bind(ts)
    .execute(conn)
    .await
    .map(|_| ())
}

// --- delete

/// `(live tasks, archived ones among them, decisions)` of project `id`: what blocks its deletion besides the notes.
/// Trashed tasks are not counted.
pub async fn delete_blockers(conn: &mut Conn, id: &str) -> R<(i64, i64, i64)> {
    crate::query_as(
        "SELECT (SELECT COUNT(*) FROM tasks WHERE project_id = ?1 AND deleted_at IS NULL), \
         (SELECT COUNT(*) FROM tasks WHERE project_id = ?1 AND deleted_at IS NULL AND archived_at IS NOT NULL), \
         (SELECT COUNT(*) FROM decisions WHERE project_id = ?1)",
    )
    .bind(id)
    .fetch_one(conn)
    .await
}

/// Deletes project `id` with every row that names it. The caller checks [`delete_blockers`] in the same transaction:
/// this removes live tasks too.
pub async fn delete(conn: &mut Conn, id: &str) -> R<()> {
    // Tables whose `project_id` has no ON DELETE CASCADE. Tasks first (their children cascade), agents after the rows
    // that name them, search_docs after the rows whose triggers maintain it.
    for sql in [
        "DELETE FROM tasks WHERE project_id = ?",
        "DELETE FROM task_documents WHERE project_id = ?",
        "DELETE FROM task_path_reservations WHERE project_id = ?",
        "DELETE FROM task_watchers WHERE project_id = ?",
        "DELETE FROM handoff_feedback WHERE project_id = ?",
        "DELETE FROM questions WHERE project_id = ?",
        "DELETE FROM messages WHERE project_id = ?",
        "DELETE FROM reactions WHERE project_id = ?",
        "DELETE FROM agents WHERE project_id = ?",
        "DELETE FROM webhook_deliveries WHERE project_id = ?",
        "DELETE FROM mail_deliveries WHERE project_id = ?",
        "DELETE FROM notifications WHERE project_id = ?",
        "DELETE FROM user_notification_settings WHERE scope = ?",
        "DELETE FROM commit_meta WHERE project_id = ?",
        "DELETE FROM activity WHERE project_id = ?",
        // An invite for this project only goes away: with the id taken out, `[]` would read as an unscoped invite.
        "DELETE FROM invites WHERE project_ids <> '[]' \
         AND NOT EXISTS (SELECT 1 FROM json_each(project_ids) WHERE value <> ?)",
        "UPDATE invites SET project_ids = (SELECT json_group_array(value) FROM json_each(project_ids) WHERE value <> ?1) \
         WHERE EXISTS (SELECT 1 FROM json_each(project_ids) WHERE value = ?1)",
        "DELETE FROM projects WHERE id = ?",
        "DELETE FROM search_docs WHERE project_id = ?",
    ] {
        // shortcut: PostgreSQL has no search tables yet (AWM-775).
        if conn.is_pg() && sql.contains("search_docs") {
            continue;
        }
        crate::query(sql).bind(id).execute(&mut *conn).await?;
    }
    Ok(())
}
