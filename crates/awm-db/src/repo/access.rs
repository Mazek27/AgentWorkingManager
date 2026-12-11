//! Queries of the `access` service (`services/access.ts`): project visibility and members. The projects / users
//! lookups it needs are written here (the services that own them are ported separately).

use crate::rows::ProjectMembersRow;
use sqlx::sqlite::SqliteRow;
use sqlx::{AssertSqlSafe, FromRow, Row, SqliteConnection};

type R<T> = Result<T, sqlx::Error>;

/// `(id, name, visibility)` of a project.
pub type ProjectHead = (String, String, String);

pub async fn project_head(conn: &mut SqliteConnection, id: &str) -> R<Option<ProjectHead>> {
    sqlx::query_as("SELECT id, name, visibility FROM projects WHERE id = ?")
        .bind(id)
        .fetch_optional(conn)
        .await
}

pub async fn member(
    conn: &mut SqliteConnection,
    project_id: &str,
    user_id: &str,
) -> R<Option<ProjectMembersRow>> {
    sqlx::query_as("SELECT * FROM project_members WHERE project_id = ? AND user_id = ?")
        .bind(project_id)
        .bind(user_id)
        .fetch_optional(conn)
        .await
}

/// The owning project id of a resource: `sql` is one of the constant statements of the service (`SELECT project_id
/// .. WHERE id = ?`), never user input.
pub async fn project_id_of(
    conn: &mut SqliteConnection,
    sql: &'static str,
    id: &str,
) -> R<Option<String>> {
    sqlx::query_scalar(AssertSqlSafe(sql))
        .bind(id)
        .fetch_optional(conn)
        .await
}

/// The project of the task `<key>-<number>` (key case-insensitive).
pub async fn project_id_by_task_key(
    conn: &mut SqliteConnection,
    key: &str,
    number: i64,
) -> R<Option<String>> {
    // -- dialect: sqlite (COLLATE NOCASE)
    sqlx::query_scalar(
        "SELECT t.project_id FROM tasks t JOIN projects p ON p.id = t.project_id \
         WHERE p.key = ? COLLATE NOCASE AND t.number = ?",
    )
    .bind(key)
    .bind(number)
    .fetch_optional(conn)
    .await
}

/// Open projects plus the ones `user_id` has a membership row in.
pub async fn visible_project_ids(conn: &mut SqliteConnection, user_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar(
        "SELECT id FROM projects WHERE visibility = 'open' \
         OR id IN (SELECT project_id FROM project_members WHERE user_id = ?)",
    )
    .bind(user_id)
    .fetch_all(conn)
    .await
}

/// Owners whose user is active and not a viewer.
pub async fn active_owner_ids(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<String>> {
    sqlx::query_scalar(
        "SELECT m.user_id FROM project_members m JOIN users u ON u.id = m.user_id \
         WHERE m.project_id = ? AND m.role = 'owner' AND u.deactivated_at IS NULL \
         AND u.role IN ('admin', 'member')",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

/// A member joined with its user.
#[derive(Debug, Clone)]
pub struct MemberJoin {
    pub project_id: String,
    pub user_id: String,
    pub user_name: String,
    pub user_role: String,
    pub deactivated_at: Option<String>,
    pub role: String,
    pub created_at: String,
    pub updated_at: String,
}

impl<'r> FromRow<'r, SqliteRow> for MemberJoin {
    fn from_row(row: &'r SqliteRow) -> R<Self> {
        Ok(Self {
            project_id: row.try_get("project_id")?,
            user_id: row.try_get("user_id")?,
            user_name: row.try_get("user_name")?,
            user_role: row.try_get("user_role")?,
            deactivated_at: row.try_get("deactivated_at")?,
            role: row.try_get("role")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

pub async fn members(conn: &mut SqliteConnection, project_id: &str) -> R<Vec<MemberJoin>> {
    sqlx::query_as(
        "SELECT m.project_id, m.user_id, u.name AS user_name, u.role AS user_role, u.deactivated_at, \
         m.role, m.created_at, m.updated_at \
         FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id = ?",
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
}

pub async fn set_visibility(
    conn: &mut SqliteConnection,
    project_id: &str,
    visibility: &str,
    updated_at: &str,
) -> R<()> {
    sqlx::query("UPDATE projects SET visibility = ?, updated_at = ? WHERE id = ?")
        .bind(visibility)
        .bind(updated_at)
        .bind(project_id)
        .execute(conn)
        .await?;
    Ok(())
}

pub async fn insert_member(conn: &mut SqliteConnection, row: &ProjectMembersRow) -> R<()> {
    sqlx::query(
        "INSERT INTO project_members (project_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&row.project_id)
    .bind(&row.user_id)
    .bind(&row.role)
    .bind(&row.created_at)
    .bind(&row.updated_at)
    .execute(conn)
    .await?;
    Ok(())
}

pub async fn set_member_role(
    conn: &mut SqliteConnection,
    project_id: &str,
    user_id: &str,
    role: &str,
    updated_at: &str,
) -> R<()> {
    sqlx::query(
        "UPDATE project_members SET role = ?, updated_at = ? WHERE project_id = ? AND user_id = ?",
    )
    .bind(role)
    .bind(updated_at)
    .bind(project_id)
    .bind(user_id)
    .execute(conn)
    .await?;
    Ok(())
}

pub async fn delete_member(conn: &mut SqliteConnection, project_id: &str, user_id: &str) -> R<()> {
    sqlx::query("DELETE FROM project_members WHERE project_id = ? AND user_id = ?")
        .bind(project_id)
        .bind(user_id)
        .execute(conn)
        .await?;
    Ok(())
}

/// `(user_id, project_id, project_name, role)` of every membership row.
pub type MembershipRow = (String, String, String, String);

pub async fn memberships(conn: &mut SqliteConnection) -> R<Vec<MembershipRow>> {
    sqlx::query_as(
        "SELECT m.user_id, m.project_id, p.name, m.role FROM project_members m JOIN projects p ON p.id = m.project_id",
    )
    .fetch_all(conn)
    .await
}
