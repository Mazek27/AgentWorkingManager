//! Row types of the tables, one struct per table (first generated from the Node server's drizzle schema; maintained
//! by hand since AWM-771: add the field with its migration). Field = column, in table order; TEXT -> `String`, INTEGER ->
//! `i64` (`bool` for drizzle `mode: boolean` columns), REAL -> `f64`, BLOB -> `Vec<u8>`; a nullable column is an
//! `Option`. JSON columns stay `String` (the services parse them with the types of `awm-shared`). No embedding
//! tables (ADR-8). `COLS` lists the columns for building `SELECT` lists.
#![allow(missing_docs)]

use sqlx::sqlite::SqliteRow;
use sqlx::{FromRow, Row};

/// `projects`.
#[derive(Debug, Clone, PartialEq)]
pub struct ProjectsRow {
    pub id: String,
    pub name: String,
    pub root_path: Option<String>,
    pub description: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub repo_url: Option<String>,
    pub definition_of_done: String,
    pub github_repo: Option<String>,
    pub agent_cleanup: String,
    pub review_required: bool,
    pub wip_limit: i64,
    pub root_paths: String,
    pub key: Option<String>,
    pub next_task_number: i64,
    pub visibility: String,
    pub pr_merge_action: String,
    pub pr_key_match: bool,
    pub pr_sync_etag: Option<String>,
    pub gates: String,
    pub require_criteria: bool,
    pub auto_resume: String,
    pub budget_usd: Option<f64>,
    pub tool_trace: bool,
    /// JSON `{"until": ISO | null}`; NULL = the owner is present.
    pub owner_away: Option<String>,
}

impl ProjectsRow {
    pub const TABLE: &str = "projects";
    pub const COLS: &str = "id, name, root_path, description, created_at, updated_at, repo_url, definition_of_done, github_repo, agent_cleanup, review_required, wip_limit, root_paths, key, next_task_number, visibility, pr_merge_action, pr_key_match, pr_sync_etag, gates, require_criteria, auto_resume, budget_usd, tool_trace, owner_away";
}

impl<'r> FromRow<'r, SqliteRow> for ProjectsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            name: row.try_get("name")?,
            root_path: row.try_get("root_path")?,
            description: row.try_get("description")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            repo_url: row.try_get("repo_url")?,
            definition_of_done: row.try_get("definition_of_done")?,
            github_repo: row.try_get("github_repo")?,
            agent_cleanup: row.try_get("agent_cleanup")?,
            review_required: row.try_get("review_required")?,
            wip_limit: row.try_get("wip_limit")?,
            root_paths: row.try_get("root_paths")?,
            key: row.try_get("key")?,
            next_task_number: row.try_get("next_task_number")?,
            visibility: row.try_get("visibility")?,
            pr_merge_action: row.try_get("pr_merge_action")?,
            pr_key_match: row.try_get("pr_key_match")?,
            pr_sync_etag: row.try_get("pr_sync_etag")?,
            gates: row.try_get("gates")?,
            require_criteria: row.try_get("require_criteria")?,
            auto_resume: row.try_get("auto_resume")?,
            budget_usd: row.try_get("budget_usd")?,
            tool_trace: row.try_get("tool_trace")?,
            owner_away: row.try_get("owner_away")?,
        })
    }
}

/// `project_notes`.
#[derive(Debug, Clone, PartialEq)]
pub struct ProjectNotesRow {
    pub project_id: String,
    pub text: String,
    pub version: i64,
    pub updated_by_agent_id: Option<String>,
    pub updated_by_name: Option<String>,
    pub updated_at: String,
}

impl ProjectNotesRow {
    pub const TABLE: &str = "project_notes";
    pub const COLS: &str = "project_id, text, version, updated_by_agent_id, updated_by_name, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for ProjectNotesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.try_get("project_id")?,
            text: row.try_get("text")?,
            version: row.try_get("version")?,
            updated_by_agent_id: row.try_get("updated_by_agent_id")?,
            updated_by_name: row.try_get("updated_by_name")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `task_templates`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskTemplatesRow {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub description: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub label_ids: String,
    pub task_description: Option<String>,
    pub criteria: String,
    pub priority: Option<String>,
    pub estimate: Option<String>,
    pub steps: String,
    pub params: String,
    pub verification: String,
    pub app_type_id: Option<String>,
}

impl TaskTemplatesRow {
    pub const TABLE: &str = "task_templates";
    pub const COLS: &str = "id, project_id, name, description, created_at, updated_at, label_ids, task_description, criteria, priority, estimate, steps, params, verification, app_type_id";
}

impl<'r> FromRow<'r, SqliteRow> for TaskTemplatesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            name: row.try_get("name")?,
            description: row.try_get("description")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            label_ids: row.try_get("label_ids")?,
            task_description: row.try_get("task_description")?,
            criteria: row.try_get("criteria")?,
            priority: row.try_get("priority")?,
            estimate: row.try_get("estimate")?,
            steps: row.try_get("steps")?,
            params: row.try_get("params")?,
            verification: row.try_get("verification")?,
            app_type_id: row.try_get("app_type_id")?,
        })
    }
}

/// `milestones`.
#[derive(Debug, Clone, PartialEq)]
pub struct MilestonesRow {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub description: Option<String>,
    pub due_date: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub app_type_id: Option<String>,
}

impl MilestonesRow {
    pub const TABLE: &str = "milestones";
    pub const COLS: &str = "id, project_id, name, description, due_date, created_at, updated_at, app_type_id";
}

impl<'r> FromRow<'r, SqliteRow> for MilestonesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            name: row.try_get("name")?,
            description: row.try_get("description")?,
            due_date: row.try_get("due_date")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            app_type_id: row.try_get("app_type_id")?,
        })
    }
}

/// `sprints`.
#[derive(Debug, Clone, PartialEq)]
pub struct SprintsRow {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub goal: Option<String>,
    pub start_date: String,
    pub end_date: String,
    pub state: String,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
    pub completed_stats: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub capacity_hours: Option<f64>,
}

impl SprintsRow {
    pub const TABLE: &str = "sprints";
    pub const COLS: &str = "id, project_id, name, goal, start_date, end_date, state, started_at, completed_at, completed_stats, created_at, updated_at, capacity_hours";
}

impl<'r> FromRow<'r, SqliteRow> for SprintsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            name: row.try_get("name")?,
            goal: row.try_get("goal")?,
            start_date: row.try_get("start_date")?,
            end_date: row.try_get("end_date")?,
            state: row.try_get("state")?,
            started_at: row.try_get("started_at")?,
            completed_at: row.try_get("completed_at")?,
            completed_stats: row.try_get("completed_stats")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            capacity_hours: row.try_get("capacity_hours")?,
        })
    }
}

/// `labels`.
#[derive(Debug, Clone, PartialEq)]
pub struct LabelsRow {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub color: String,
    pub created_at: String,
    pub updated_at: String,
}

impl LabelsRow {
    pub const TABLE: &str = "labels";
    pub const COLS: &str = "id, project_id, name, color, created_at, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for LabelsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            name: row.try_get("name")?,
            color: row.try_get("color")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `app_types`.
#[derive(Debug, Clone, PartialEq)]
pub struct AppTypesRow {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub color: String,
    pub created_at: String,
    pub updated_at: String,
}

impl AppTypesRow {
    pub const TABLE: &str = "app_types";
    pub const COLS: &str = "id, project_id, name, color, created_at, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for AppTypesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            name: row.try_get("name")?,
            color: row.try_get("color")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `custom_fields`.
#[derive(Debug, Clone, PartialEq)]
pub struct CustomFieldsRow {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub r#type: String,
    pub options: String,
    pub on_card: bool,
    pub in_list: bool,
    pub filterable: bool,
    pub required: bool,
    pub position: i64,
    pub archived_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl CustomFieldsRow {
    pub const TABLE: &str = "custom_fields";
    pub const COLS: &str = "id, project_id, name, type, options, on_card, in_list, filterable, required, position, archived_at, created_at, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for CustomFieldsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            name: row.try_get("name")?,
            r#type: row.try_get("type")?,
            options: row.try_get("options")?,
            on_card: row.try_get("on_card")?,
            in_list: row.try_get("in_list")?,
            filterable: row.try_get("filterable")?,
            required: row.try_get("required")?,
            position: row.try_get("position")?,
            archived_at: row.try_get("archived_at")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `task_field_values`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskFieldValuesRow {
    pub task_id: String,
    pub field_id: String,
    pub value_text: Option<String>,
    pub value_num: Option<f64>,
    pub value_json: Option<String>,
    pub updated_at: String,
}

impl TaskFieldValuesRow {
    pub const TABLE: &str = "task_field_values";
    pub const COLS: &str = "task_id, field_id, value_text, value_num, value_json, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for TaskFieldValuesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            task_id: row.try_get("task_id")?,
            field_id: row.try_get("field_id")?,
            value_text: row.try_get("value_text")?,
            value_num: row.try_get("value_num")?,
            value_json: row.try_get("value_json")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `agents`.
#[derive(Debug, Clone, PartialEq)]
pub struct AgentsRow {
    pub id: String,
    pub name: String,
    pub project_id: String,
    pub session_label: Option<String>,
    pub registered_at: String,
    pub last_seen_at: String,
    pub stale_at: Option<String>,
    pub removed_at: Option<String>,
    pub role: Option<String>,
    pub paused_at: Option<String>,
    pub pause_reason: Option<String>,
    pub paused_by: Option<String>,
    pub stop_requested_at: Option<String>,
    pub stop_reason: Option<String>,
    pub secret_hash: Option<String>,
    pub parent_agent_id: Option<String>,
    pub description: Option<String>,
}

impl AgentsRow {
    pub const TABLE: &str = "agents";
    pub const COLS: &str = "id, name, project_id, session_label, registered_at, last_seen_at, stale_at, removed_at, role, paused_at, pause_reason, paused_by, stop_requested_at, stop_reason, secret_hash, parent_agent_id, description";
}

impl<'r> FromRow<'r, SqliteRow> for AgentsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            name: row.try_get("name")?,
            project_id: row.try_get("project_id")?,
            session_label: row.try_get("session_label")?,
            registered_at: row.try_get("registered_at")?,
            last_seen_at: row.try_get("last_seen_at")?,
            stale_at: row.try_get("stale_at")?,
            removed_at: row.try_get("removed_at")?,
            role: row.try_get("role")?,
            paused_at: row.try_get("paused_at")?,
            pause_reason: row.try_get("pause_reason")?,
            paused_by: row.try_get("paused_by")?,
            stop_requested_at: row.try_get("stop_requested_at")?,
            stop_reason: row.try_get("stop_reason")?,
            secret_hash: row.try_get("secret_hash")?,
            parent_agent_id: row.try_get("parent_agent_id")?,
            description: row.try_get("description")?,
        })
    }
}

/// `users`.
#[derive(Debug, Clone, PartialEq)]
pub struct UsersRow {
    pub id: String,
    pub name: String,
    pub token_hash: String,
    pub role: String,
    pub is_bootstrap: bool,
    pub created_at: String,
    pub last_seen_at: Option<String>,
    pub deactivated_at: Option<String>,
    pub email: Option<String>,
}

impl UsersRow {
    pub const TABLE: &str = "users";
    pub const COLS: &str = "id, name, token_hash, role, is_bootstrap, created_at, last_seen_at, deactivated_at, email";
}

impl<'r> FromRow<'r, SqliteRow> for UsersRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            name: row.try_get("name")?,
            token_hash: row.try_get("token_hash")?,
            role: row.try_get("role")?,
            is_bootstrap: row.try_get("is_bootstrap")?,
            created_at: row.try_get("created_at")?,
            last_seen_at: row.try_get("last_seen_at")?,
            deactivated_at: row.try_get("deactivated_at")?,
            email: row.try_get("email")?,
        })
    }
}

/// `invites`.
#[derive(Debug, Clone, PartialEq)]
pub struct InvitesRow {
    pub id: String,
    pub token_hash: String,
    pub role: String,
    pub project_ids: String,
    pub email: Option<String>,
    pub created_by: Option<String>,
    pub created_at: String,
    pub expires_at: String,
    pub used_at: Option<String>,
    pub used_by_user_id: Option<String>,
    pub revoked_at: Option<String>,
}

impl InvitesRow {
    pub const TABLE: &str = "invites";
    pub const COLS: &str = "id, token_hash, role, project_ids, email, created_by, created_at, expires_at, used_at, used_by_user_id, revoked_at";
}

impl<'r> FromRow<'r, SqliteRow> for InvitesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            token_hash: row.try_get("token_hash")?,
            role: row.try_get("role")?,
            project_ids: row.try_get("project_ids")?,
            email: row.try_get("email")?,
            created_by: row.try_get("created_by")?,
            created_at: row.try_get("created_at")?,
            expires_at: row.try_get("expires_at")?,
            used_at: row.try_get("used_at")?,
            used_by_user_id: row.try_get("used_by_user_id")?,
            revoked_at: row.try_get("revoked_at")?,
        })
    }
}

/// `project_members`.
#[derive(Debug, Clone, PartialEq)]
pub struct ProjectMembersRow {
    pub project_id: String,
    pub user_id: String,
    pub role: String,
    pub created_at: String,
    pub updated_at: String,
}

impl ProjectMembersRow {
    pub const TABLE: &str = "project_members";
    pub const COLS: &str = "project_id, user_id, role, created_at, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for ProjectMembersRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.try_get("project_id")?,
            user_id: row.try_get("user_id")?,
            role: row.try_get("role")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `tasks`.
#[derive(Debug, Clone, PartialEq)]
pub struct TasksRow {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub description: Option<String>,
    pub status: String,
    pub assigned_agent_id: Option<String>,
    pub notes: Option<String>,
    pub position: i64,
    pub created_at: String,
    pub updated_at: String,
    pub summary: Option<String>,
    pub files: String,
    pub commits: String,
    pub dod_check: Option<String>,
    pub archived_at: Option<String>,
    pub external_ref: Option<String>,
    pub deleted_at: Option<String>,
    pub milestone_id: Option<String>,
    pub priority: String,
    pub prs: String,
    pub estimate: Option<String>,
    pub parent_id: Option<String>,
    pub number: Option<i64>,
    pub due_date: Option<String>,
    pub sprint_id: Option<String>,
    pub gate_check: Option<String>,
    pub budget_usd: Option<f64>,
    pub app_type_id: Option<String>,
    pub owner_action: bool,
}

impl TasksRow {
    pub const TABLE: &str = "tasks";
    pub const COLS: &str = "id, project_id, title, description, status, assigned_agent_id, notes, position, created_at, updated_at, summary, files, commits, dod_check, archived_at, external_ref, deleted_at, milestone_id, priority, prs, estimate, parent_id, number, due_date, sprint_id, gate_check, budget_usd, app_type_id, owner_action";
}

impl<'r> FromRow<'r, SqliteRow> for TasksRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            title: row.try_get("title")?,
            description: row.try_get("description")?,
            status: row.try_get("status")?,
            assigned_agent_id: row.try_get("assigned_agent_id")?,
            notes: row.try_get("notes")?,
            position: row.try_get("position")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            summary: row.try_get("summary")?,
            files: row.try_get("files")?,
            commits: row.try_get("commits")?,
            dod_check: row.try_get("dod_check")?,
            archived_at: row.try_get("archived_at")?,
            external_ref: row.try_get("external_ref")?,
            deleted_at: row.try_get("deleted_at")?,
            milestone_id: row.try_get("milestone_id")?,
            priority: row.try_get("priority")?,
            prs: row.try_get("prs")?,
            estimate: row.try_get("estimate")?,
            parent_id: row.try_get("parent_id")?,
            number: row.try_get("number")?,
            due_date: row.try_get("due_date")?,
            sprint_id: row.try_get("sprint_id")?,
            gate_check: row.try_get("gate_check")?,
            budget_usd: row.try_get("budget_usd")?,
            app_type_id: row.try_get("app_type_id")?,
            owner_action: row.try_get("owner_action")?,
        })
    }
}

/// `pr_statuses`.
#[derive(Debug, Clone, PartialEq)]
pub struct PrStatusesRow {
    pub url: String,
    pub repo: String,
    pub number: i64,
    pub title: Option<String>,
    pub state: String,
    pub checks: String,
    pub head_sha: Option<String>,
    pub merged_at: Option<String>,
    pub etag: Option<String>,
    pub error: Option<String>,
    pub fetched_at: String,
    pub checked_at: Option<String>,
}

impl PrStatusesRow {
    pub const TABLE: &str = "pr_statuses";
    pub const COLS: &str = "url, repo, number, title, state, checks, head_sha, merged_at, etag, error, fetched_at, checked_at";
}

impl<'r> FromRow<'r, SqliteRow> for PrStatusesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            url: row.try_get("url")?,
            repo: row.try_get("repo")?,
            number: row.try_get("number")?,
            title: row.try_get("title")?,
            state: row.try_get("state")?,
            checks: row.try_get("checks")?,
            head_sha: row.try_get("head_sha")?,
            merged_at: row.try_get("merged_at")?,
            etag: row.try_get("etag")?,
            error: row.try_get("error")?,
            fetched_at: row.try_get("fetched_at")?,
            checked_at: row.try_get("checked_at")?,
        })
    }
}

/// `commit_meta`.
#[derive(Debug, Clone, PartialEq)]
pub struct CommitMetaRow {
    pub project_id: String,
    pub sha: String,
    pub subject: Option<String>,
    pub author: Option<String>,
    pub author_login: Option<String>,
    pub committed_at: Option<String>,
    pub source: String,
    pub fetched_at: String,
    pub error: Option<String>,
}

impl CommitMetaRow {
    pub const TABLE: &str = "commit_meta";
    pub const COLS: &str = "project_id, sha, subject, author, author_login, committed_at, source, fetched_at, error";
}

impl<'r> FromRow<'r, SqliteRow> for CommitMetaRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.try_get("project_id")?,
            sha: row.try_get("sha")?,
            subject: row.try_get("subject")?,
            author: row.try_get("author")?,
            author_login: row.try_get("author_login")?,
            committed_at: row.try_get("committed_at")?,
            source: row.try_get("source")?,
            fetched_at: row.try_get("fetched_at")?,
            error: row.try_get("error")?,
        })
    }
}

/// `subtasks`.
#[derive(Debug, Clone, PartialEq)]
pub struct SubtasksRow {
    pub id: String,
    pub task_id: String,
    pub title: String,
    pub status: String,
    pub notes: Option<String>,
    pub position: i64,
    pub created_at: String,
    pub updated_at: String,
    pub files: String,
    pub commits: String,
    pub deleted_at: Option<String>,
    pub effort: Option<String>,
    pub estimate: Option<String>,
    pub model: Option<String>,
}

impl SubtasksRow {
    pub const TABLE: &str = "subtasks";
    pub const COLS: &str = "id, task_id, title, status, notes, position, created_at, updated_at, files, commits, deleted_at, effort, estimate, model";
}

impl<'r> FromRow<'r, SqliteRow> for SubtasksRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            task_id: row.try_get("task_id")?,
            title: row.try_get("title")?,
            status: row.try_get("status")?,
            notes: row.try_get("notes")?,
            position: row.try_get("position")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            files: row.try_get("files")?,
            commits: row.try_get("commits")?,
            deleted_at: row.try_get("deleted_at")?,
            effort: row.try_get("effort")?,
            estimate: row.try_get("estimate")?,
            model: row.try_get("model")?,
        })
    }
}

/// `task_criteria`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskCriteriaRow {
    pub id: String,
    pub task_id: String,
    pub text: String,
    pub done: bool,
    pub position: i64,
    pub created_at: String,
    pub updated_at: String,
}

impl TaskCriteriaRow {
    pub const TABLE: &str = "task_criteria";
    pub const COLS: &str = "id, task_id, text, done, position, created_at, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for TaskCriteriaRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            task_id: row.try_get("task_id")?,
            text: row.try_get("text")?,
            done: row.try_get("done")?,
            position: row.try_get("position")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `note_versions`.
#[derive(Debug, Clone, PartialEq)]
pub struct NoteVersionsRow {
    pub id: String,
    pub task_id: String,
    pub subtask_id: Option<String>,
    pub body: String,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub created_at: String,
    pub user_id: Option<String>,
    pub user_name: Option<String>,
}

impl NoteVersionsRow {
    pub const TABLE: &str = "note_versions";
    pub const COLS: &str = "id, task_id, subtask_id, body, agent_id, agent_name, created_at, user_id, user_name";
}

impl<'r> FromRow<'r, SqliteRow> for NoteVersionsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            task_id: row.try_get("task_id")?,
            subtask_id: row.try_get("subtask_id")?,
            body: row.try_get("body")?,
            agent_id: row.try_get("agent_id")?,
            agent_name: row.try_get("agent_name")?,
            created_at: row.try_get("created_at")?,
            user_id: row.try_get("user_id")?,
            user_name: row.try_get("user_name")?,
        })
    }
}

/// `note_entries`.
#[derive(Debug, Clone, PartialEq)]
pub struct NoteEntriesRow {
    pub id: String,
    pub task_id: String,
    pub subtask_id: Option<String>,
    pub body: String,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub created_at: String,
    pub user_id: Option<String>,
    pub user_name: Option<String>,
}

impl NoteEntriesRow {
    pub const TABLE: &str = "note_entries";
    pub const COLS: &str = "id, task_id, subtask_id, body, agent_id, agent_name, created_at, user_id, user_name";
}

impl<'r> FromRow<'r, SqliteRow> for NoteEntriesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            task_id: row.try_get("task_id")?,
            subtask_id: row.try_get("subtask_id")?,
            body: row.try_get("body")?,
            agent_id: row.try_get("agent_id")?,
            agent_name: row.try_get("agent_name")?,
            created_at: row.try_get("created_at")?,
            user_id: row.try_get("user_id")?,
            user_name: row.try_get("user_name")?,
        })
    }
}

/// `task_comments`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskCommentsRow {
    pub id: String,
    pub task_id: String,
    pub body: String,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub user_id: Option<String>,
    pub user_name: Option<String>,
    pub created_at: String,
    pub edited_at: Option<String>,
    pub deleted_at: Option<String>,
    pub parent_comment_id: Option<String>,
}

impl TaskCommentsRow {
    pub const TABLE: &str = "task_comments";
    pub const COLS: &str = "id, task_id, body, agent_id, agent_name, user_id, user_name, created_at, edited_at, deleted_at, parent_comment_id";
}

impl<'r> FromRow<'r, SqliteRow> for TaskCommentsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            task_id: row.try_get("task_id")?,
            body: row.try_get("body")?,
            agent_id: row.try_get("agent_id")?,
            agent_name: row.try_get("agent_name")?,
            user_id: row.try_get("user_id")?,
            user_name: row.try_get("user_name")?,
            created_at: row.try_get("created_at")?,
            edited_at: row.try_get("edited_at")?,
            deleted_at: row.try_get("deleted_at")?,
            parent_comment_id: row.try_get("parent_comment_id")?,
        })
    }
}

/// `reactions`.
#[derive(Debug, Clone, PartialEq)]
pub struct ReactionsRow {
    pub id: String,
    pub project_id: String,
    pub target_kind: String,
    pub target_id: String,
    pub emoji: String,
    pub agent_id: Option<String>,
    pub user_id: Option<String>,
    pub name: Option<String>,
    pub created_at: String,
}

impl ReactionsRow {
    pub const TABLE: &str = "reactions";
    pub const COLS: &str = "id, project_id, target_kind, target_id, emoji, agent_id, user_id, name, created_at";
}

impl<'r> FromRow<'r, SqliteRow> for ReactionsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            target_kind: row.try_get("target_kind")?,
            target_id: row.try_get("target_id")?,
            emoji: row.try_get("emoji")?,
            agent_id: row.try_get("agent_id")?,
            user_id: row.try_get("user_id")?,
            name: row.try_get("name")?,
            created_at: row.try_get("created_at")?,
        })
    }
}

/// `comment_mentions`.
#[derive(Debug, Clone, PartialEq)]
pub struct CommentMentionsRow {
    pub comment_id: String,
    pub target_kind: String,
    pub target_id: String,
    pub target_name: String,
    pub task_id: String,
    pub created_at: String,
}

impl CommentMentionsRow {
    pub const TABLE: &str = "comment_mentions";
    pub const COLS: &str = "comment_id, target_kind, target_id, target_name, task_id, created_at";
}

impl<'r> FromRow<'r, SqliteRow> for CommentMentionsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            comment_id: row.try_get("comment_id")?,
            target_kind: row.try_get("target_kind")?,
            target_id: row.try_get("target_id")?,
            target_name: row.try_get("target_name")?,
            task_id: row.try_get("task_id")?,
            created_at: row.try_get("created_at")?,
        })
    }
}

/// `task_documents`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskDocumentsRow {
    pub id: String,
    pub project_id: String,
    pub task_id: String,
    pub subtask_id: Option<String>,
    pub name: String,
    pub content: String,
    pub size: i64,
    pub version: i64,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub user_id: Option<String>,
    pub user_name: Option<String>,
}

impl TaskDocumentsRow {
    pub const TABLE: &str = "task_documents";
    pub const COLS: &str = "id, project_id, task_id, subtask_id, name, content, size, version, agent_id, agent_name, created_at, updated_at, user_id, user_name";
}

impl<'r> FromRow<'r, SqliteRow> for TaskDocumentsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            task_id: row.try_get("task_id")?,
            subtask_id: row.try_get("subtask_id")?,
            name: row.try_get("name")?,
            content: row.try_get("content")?,
            size: row.try_get("size")?,
            version: row.try_get("version")?,
            agent_id: row.try_get("agent_id")?,
            agent_name: row.try_get("agent_name")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            user_id: row.try_get("user_id")?,
            user_name: row.try_get("user_name")?,
        })
    }
}

/// `document_versions`.
#[derive(Debug, Clone, PartialEq)]
pub struct DocumentVersionsRow {
    pub id: String,
    pub document_id: String,
    pub version: i64,
    pub content: String,
    pub size: i64,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub created_at: String,
    pub user_id: Option<String>,
    pub user_name: Option<String>,
}

impl DocumentVersionsRow {
    pub const TABLE: &str = "document_versions";
    pub const COLS: &str = "id, document_id, version, content, size, agent_id, agent_name, created_at, user_id, user_name";
}

impl<'r> FromRow<'r, SqliteRow> for DocumentVersionsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            document_id: row.try_get("document_id")?,
            version: row.try_get("version")?,
            content: row.try_get("content")?,
            size: row.try_get("size")?,
            agent_id: row.try_get("agent_id")?,
            agent_name: row.try_get("agent_name")?,
            created_at: row.try_get("created_at")?,
            user_id: row.try_get("user_id")?,
            user_name: row.try_get("user_name")?,
        })
    }
}

/// `decisions`.
#[derive(Debug, Clone, PartialEq)]
pub struct DecisionsRow {
    pub id: String,
    pub project_id: String,
    pub number: i64,
    pub title: String,
    pub context: Option<String>,
    pub decision: String,
    pub consequences: Option<String>,
    pub status: String,
    pub supersedes_id: Option<String>,
    pub task_id: Option<String>,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub decided_at: Option<String>,
    pub user_id: Option<String>,
    pub user_name: Option<String>,
    /// Set on a standing grant only.
    pub topic: Option<String>,
    pub limits: Option<String>,
    pub valid_until: Option<String>,
    pub revoked_at: Option<String>,
}

impl DecisionsRow {
    pub const TABLE: &str = "decisions";
    pub const COLS: &str = "id, project_id, number, title, context, decision, consequences, status, supersedes_id, task_id, agent_id, agent_name, created_at, updated_at, decided_at, user_id, user_name, topic, limits, valid_until, revoked_at";
}

impl<'r> FromRow<'r, SqliteRow> for DecisionsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            number: row.try_get("number")?,
            title: row.try_get("title")?,
            context: row.try_get("context")?,
            decision: row.try_get("decision")?,
            consequences: row.try_get("consequences")?,
            status: row.try_get("status")?,
            supersedes_id: row.try_get("supersedes_id")?,
            task_id: row.try_get("task_id")?,
            agent_id: row.try_get("agent_id")?,
            agent_name: row.try_get("agent_name")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            decided_at: row.try_get("decided_at")?,
            user_id: row.try_get("user_id")?,
            user_name: row.try_get("user_name")?,
            topic: row.try_get("topic")?,
            limits: row.try_get("limits")?,
            valid_until: row.try_get("valid_until")?,
            revoked_at: row.try_get("revoked_at")?,
        })
    }
}

/// `decision_votes`.
#[derive(Debug, Clone, PartialEq)]
pub struct DecisionVotesRow {
    pub id: String,
    pub decision_id: String,
    pub project_id: String,
    pub voter_kind: String,
    pub voter_id: String,
    pub voter_name: Option<String>,
    pub vote: String,
    pub created_at: String,
    pub updated_at: String,
}

impl DecisionVotesRow {
    pub const TABLE: &str = "decision_votes";
    pub const COLS: &str = "id, decision_id, project_id, voter_kind, voter_id, voter_name, vote, created_at, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for DecisionVotesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            decision_id: row.try_get("decision_id")?,
            project_id: row.try_get("project_id")?,
            voter_kind: row.try_get("voter_kind")?,
            voter_id: row.try_get("voter_id")?,
            voter_name: row.try_get("voter_name")?,
            vote: row.try_get("vote")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `task_dependencies`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskDependenciesRow {
    pub task_id: String,
    pub depends_on_task_id: String,
    pub created_at: String,
}

impl TaskDependenciesRow {
    pub const TABLE: &str = "task_dependencies";
    pub const COLS: &str = "task_id, depends_on_task_id, created_at";
}

impl<'r> FromRow<'r, SqliteRow> for TaskDependenciesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            task_id: row.try_get("task_id")?,
            depends_on_task_id: row.try_get("depends_on_task_id")?,
            created_at: row.try_get("created_at")?,
        })
    }
}

/// `task_relations`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskRelationsRow {
    pub task_id: String,
    pub related_task_id: String,
    pub kind: String,
    pub created_at: String,
}

impl TaskRelationsRow {
    pub const TABLE: &str = "task_relations";
    pub const COLS: &str = "task_id, related_task_id, kind, created_at";
}

impl<'r> FromRow<'r, SqliteRow> for TaskRelationsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            task_id: row.try_get("task_id")?,
            related_task_id: row.try_get("related_task_id")?,
            kind: row.try_get("kind")?,
            created_at: row.try_get("created_at")?,
        })
    }
}

/// `task_pr_sources`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskPrSourcesRow {
    pub task_id: String,
    pub url: String,
    pub source: String,
    pub matched_key: Option<String>,
    pub matched_in: Option<String>,
    pub linked_at: String,
    pub removed_at: Option<String>,
}

impl TaskPrSourcesRow {
    pub const TABLE: &str = "task_pr_sources";
    pub const COLS: &str = "task_id, url, source, matched_key, matched_in, linked_at, removed_at";
}

impl<'r> FromRow<'r, SqliteRow> for TaskPrSourcesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            task_id: row.try_get("task_id")?,
            url: row.try_get("url")?,
            source: row.try_get("source")?,
            matched_key: row.try_get("matched_key")?,
            matched_in: row.try_get("matched_in")?,
            linked_at: row.try_get("linked_at")?,
            removed_at: row.try_get("removed_at")?,
        })
    }
}

/// `task_labels`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskLabelsRow {
    pub task_id: String,
    pub label_id: String,
    pub created_at: String,
}

impl TaskLabelsRow {
    pub const TABLE: &str = "task_labels";
    pub const COLS: &str = "task_id, label_id, created_at";
}

impl<'r> FromRow<'r, SqliteRow> for TaskLabelsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            task_id: row.try_get("task_id")?,
            label_id: row.try_get("label_id")?,
            created_at: row.try_get("created_at")?,
        })
    }
}

/// `questions`.
#[derive(Debug, Clone, PartialEq)]
pub struct QuestionsRow {
    pub id: String,
    pub project_id: String,
    pub task_id: String,
    pub subtask_id: Option<String>,
    pub asked_by_agent_id: Option<String>,
    pub question: String,
    pub options: Option<String>,
    pub status: String,
    pub answer: Option<String>,
    pub answered_by_agent_id: Option<String>,
    pub answered_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub to_user_id: Option<String>,
    pub answered_by_user_id: Option<String>,
    pub kind: Option<String>,
    pub cancel_reason: Option<String>,
    pub recommended: Option<String>,
    pub if_no_answer: Option<String>,
    /// NULL | `pending` | `confirmed` | `overturned`.
    pub provisional: Option<String>,
    pub topic: Option<String>,
}

impl QuestionsRow {
    pub const TABLE: &str = "questions";
    pub const COLS: &str = "id, project_id, task_id, subtask_id, asked_by_agent_id, question, options, status, answer, answered_by_agent_id, answered_at, created_at, updated_at, to_user_id, answered_by_user_id, kind, cancel_reason, recommended, if_no_answer, provisional, topic";
}

impl<'r> FromRow<'r, SqliteRow> for QuestionsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            task_id: row.try_get("task_id")?,
            subtask_id: row.try_get("subtask_id")?,
            asked_by_agent_id: row.try_get("asked_by_agent_id")?,
            question: row.try_get("question")?,
            options: row.try_get("options")?,
            status: row.try_get("status")?,
            answer: row.try_get("answer")?,
            answered_by_agent_id: row.try_get("answered_by_agent_id")?,
            answered_at: row.try_get("answered_at")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            to_user_id: row.try_get("to_user_id")?,
            answered_by_user_id: row.try_get("answered_by_user_id")?,
            kind: row.try_get("kind")?,
            cancel_reason: row.try_get("cancel_reason")?,
            recommended: row.try_get("recommended")?,
            if_no_answer: row.try_get("if_no_answer")?,
            provisional: row.try_get("provisional")?,
            topic: row.try_get("topic")?,
        })
    }
}

/// `messages`.
#[derive(Debug, Clone, PartialEq)]
pub struct MessagesRow {
    pub seq: i64,
    pub id: String,
    pub project_id: String,
    pub from_agent_id: Option<String>,
    pub from_name: Option<String>,
    pub to_agent_id: Option<String>,
    pub to_name: Option<String>,
    pub text: String,
    pub created_at: String,
    pub from_user_id: Option<String>,
}

impl MessagesRow {
    pub const TABLE: &str = "messages";
    pub const COLS: &str = "seq, id, project_id, from_agent_id, from_name, to_agent_id, to_name, text, created_at, from_user_id";
}

impl<'r> FromRow<'r, SqliteRow> for MessagesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            seq: row.try_get("seq")?,
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            from_agent_id: row.try_get("from_agent_id")?,
            from_name: row.try_get("from_name")?,
            to_agent_id: row.try_get("to_agent_id")?,
            to_name: row.try_get("to_name")?,
            text: row.try_get("text")?,
            created_at: row.try_get("created_at")?,
            from_user_id: row.try_get("from_user_id")?,
        })
    }
}

/// `message_cursors`.
#[derive(Debug, Clone, PartialEq)]
pub struct MessageCursorsRow {
    pub agent_id: String,
    pub last_read_seq: i64,
}

impl MessageCursorsRow {
    pub const TABLE: &str = "message_cursors";
    pub const COLS: &str = "agent_id, last_read_seq";
}

impl<'r> FromRow<'r, SqliteRow> for MessageCursorsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            agent_id: row.try_get("agent_id")?,
            last_read_seq: row.try_get("last_read_seq")?,
        })
    }
}

/// `activity`.
#[derive(Debug, Clone, PartialEq)]
pub struct ActivityRow {
    pub id: String,
    pub project_id: String,
    pub task_id: Option<String>,
    pub subtask_id: Option<String>,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub r#type: String,
    pub payload: String,
    pub created_at: String,
    pub user_id: Option<String>,
    pub user_name: Option<String>,
}

impl ActivityRow {
    pub const TABLE: &str = "activity";
    pub const COLS: &str = "id, project_id, task_id, subtask_id, agent_id, agent_name, type, payload, created_at, user_id, user_name";
}

impl<'r> FromRow<'r, SqliteRow> for ActivityRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            task_id: row.try_get("task_id")?,
            subtask_id: row.try_get("subtask_id")?,
            agent_id: row.try_get("agent_id")?,
            agent_name: row.try_get("agent_name")?,
            r#type: row.try_get("type")?,
            payload: row.try_get("payload")?,
            created_at: row.try_get("created_at")?,
            user_id: row.try_get("user_id")?,
            user_name: row.try_get("user_name")?,
        })
    }
}

/// `webhooks`.
#[derive(Debug, Clone, PartialEq)]
pub struct WebhooksRow {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub url: String,
    pub format: String,
    pub events: String,
    pub to_statuses: Option<String>,
    pub secret: Option<String>,
    pub headers: Option<String>,
    pub enabled: bool,
    pub consecutive_failures: i64,
    pub disabled_reason: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub user_id: Option<String>,
}

impl WebhooksRow {
    pub const TABLE: &str = "webhooks";
    pub const COLS: &str = "id, project_id, name, url, format, events, to_statuses, secret, headers, enabled, consecutive_failures, disabled_reason, created_at, updated_at, user_id";
}

impl<'r> FromRow<'r, SqliteRow> for WebhooksRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            name: row.try_get("name")?,
            url: row.try_get("url")?,
            format: row.try_get("format")?,
            events: row.try_get("events")?,
            to_statuses: row.try_get("to_statuses")?,
            secret: row.try_get("secret")?,
            headers: row.try_get("headers")?,
            enabled: row.try_get("enabled")?,
            consecutive_failures: row.try_get("consecutive_failures")?,
            disabled_reason: row.try_get("disabled_reason")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            user_id: row.try_get("user_id")?,
        })
    }
}

/// `webhook_deliveries`.
#[derive(Debug, Clone, PartialEq)]
pub struct WebhookDeliveriesRow {
    pub id: String,
    pub webhook_id: String,
    pub project_id: String,
    pub activity_id: Option<String>,
    pub event: String,
    pub envelope: String,
    pub status: String,
    pub attempts: i64,
    pub next_attempt_at: Option<String>,
    pub lease_until: Option<String>,
    pub last_attempt_at: Option<String>,
    pub response_status: Option<i64>,
    pub response_snippet: Option<String>,
    pub error: Option<String>,
    pub duration_ms: Option<i64>,
    pub created_at: String,
    pub updated_at: String,
}

impl WebhookDeliveriesRow {
    pub const TABLE: &str = "webhook_deliveries";
    pub const COLS: &str = "id, webhook_id, project_id, activity_id, event, envelope, status, attempts, next_attempt_at, lease_until, last_attempt_at, response_status, response_snippet, error, duration_ms, created_at, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for WebhookDeliveriesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            webhook_id: row.try_get("webhook_id")?,
            project_id: row.try_get("project_id")?,
            activity_id: row.try_get("activity_id")?,
            event: row.try_get("event")?,
            envelope: row.try_get("envelope")?,
            status: row.try_get("status")?,
            attempts: row.try_get("attempts")?,
            next_attempt_at: row.try_get("next_attempt_at")?,
            lease_until: row.try_get("lease_until")?,
            last_attempt_at: row.try_get("last_attempt_at")?,
            response_status: row.try_get("response_status")?,
            response_snippet: row.try_get("response_snippet")?,
            error: row.try_get("error")?,
            duration_ms: row.try_get("duration_ms")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `push_subscriptions`.
#[derive(Debug, Clone, PartialEq)]
pub struct PushSubscriptionsRow {
    pub id: String,
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    pub kinds: String,
    pub user_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub last_success_at: Option<String>,
    pub last_error: Option<String>,
    pub consecutive_failures: i64,
}

impl PushSubscriptionsRow {
    pub const TABLE: &str = "push_subscriptions";
    pub const COLS: &str = "id, endpoint, p256dh, auth, kinds, user_id, created_at, updated_at, last_success_at, last_error, consecutive_failures";
}

impl<'r> FromRow<'r, SqliteRow> for PushSubscriptionsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            endpoint: row.try_get("endpoint")?,
            p256dh: row.try_get("p256dh")?,
            auth: row.try_get("auth")?,
            kinds: row.try_get("kinds")?,
            user_id: row.try_get("user_id")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            last_success_at: row.try_get("last_success_at")?,
            last_error: row.try_get("last_error")?,
            consecutive_failures: row.try_get("consecutive_failures")?,
        })
    }
}

/// `mail_deliveries`.
#[derive(Debug, Clone, PartialEq)]
pub struct MailDeliveriesRow {
    pub id: String,
    pub user_id: Option<String>,
    pub to_email: String,
    pub kind: String,
    pub project_id: Option<String>,
    pub payload: String,
    pub status: String,
    pub send_after: String,
    pub attempts: i64,
    pub next_attempt_at: Option<String>,
    pub lease_until: Option<String>,
    pub last_attempt_at: Option<String>,
    pub error: Option<String>,
    pub message_id: Option<String>,
    pub batch_id: Option<String>,
    pub created_at: String,
    pub sent_at: Option<String>,
}

impl MailDeliveriesRow {
    pub const TABLE: &str = "mail_deliveries";
    pub const COLS: &str = "id, user_id, to_email, kind, project_id, payload, status, send_after, attempts, next_attempt_at, lease_until, last_attempt_at, error, message_id, batch_id, created_at, sent_at";
}

impl<'r> FromRow<'r, SqliteRow> for MailDeliveriesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            user_id: row.try_get("user_id")?,
            to_email: row.try_get("to_email")?,
            kind: row.try_get("kind")?,
            project_id: row.try_get("project_id")?,
            payload: row.try_get("payload")?,
            status: row.try_get("status")?,
            send_after: row.try_get("send_after")?,
            attempts: row.try_get("attempts")?,
            next_attempt_at: row.try_get("next_attempt_at")?,
            lease_until: row.try_get("lease_until")?,
            last_attempt_at: row.try_get("last_attempt_at")?,
            error: row.try_get("error")?,
            message_id: row.try_get("message_id")?,
            batch_id: row.try_get("batch_id")?,
            created_at: row.try_get("created_at")?,
            sent_at: row.try_get("sent_at")?,
        })
    }
}

/// `task_watchers`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskWatchersRow {
    pub task_id: String,
    pub user_id: String,
    pub project_id: String,
    pub source: String,
    pub created_at: String,
    pub unwatched_at: Option<String>,
}

impl TaskWatchersRow {
    pub const TABLE: &str = "task_watchers";
    pub const COLS: &str = "task_id, user_id, project_id, source, created_at, unwatched_at";
}

impl<'r> FromRow<'r, SqliteRow> for TaskWatchersRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            task_id: row.try_get("task_id")?,
            user_id: row.try_get("user_id")?,
            project_id: row.try_get("project_id")?,
            source: row.try_get("source")?,
            created_at: row.try_get("created_at")?,
            unwatched_at: row.try_get("unwatched_at")?,
        })
    }
}

/// `task_due_notifications`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskDueNotificationsRow {
    pub task_id: String,
    pub state: String,
    pub due_date: String,
    pub notified_at: String,
}

impl TaskDueNotificationsRow {
    pub const TABLE: &str = "task_due_notifications";
    pub const COLS: &str = "task_id, state, due_date, notified_at";
}

impl<'r> FromRow<'r, SqliteRow> for TaskDueNotificationsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            task_id: row.try_get("task_id")?,
            state: row.try_get("state")?,
            due_date: row.try_get("due_date")?,
            notified_at: row.try_get("notified_at")?,
        })
    }
}

/// `user_notification_settings`.
#[derive(Debug, Clone, PartialEq)]
pub struct UserNotificationSettingsRow {
    pub user_id: String,
    pub scope: String,
    pub settings: String,
    pub updated_at: String,
}

impl UserNotificationSettingsRow {
    pub const TABLE: &str = "user_notification_settings";
    pub const COLS: &str = "user_id, scope, settings, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for UserNotificationSettingsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            user_id: row.try_get("user_id")?,
            scope: row.try_get("scope")?,
            settings: row.try_get("settings")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `notifications`.
#[derive(Debug, Clone, PartialEq)]
pub struct NotificationsRow {
    pub id: String,
    pub user_id: String,
    pub project_id: String,
    pub task_id: Option<String>,
    pub subtask_id: Option<String>,
    pub activity_id: Option<String>,
    pub kind: String,
    pub reason: String,
    pub title: String,
    pub body: String,
    pub url: String,
    pub actor_name: Option<String>,
    pub created_at: String,
    pub read_at: Option<String>,
}

impl NotificationsRow {
    pub const TABLE: &str = "notifications";
    pub const COLS: &str = "id, user_id, project_id, task_id, subtask_id, activity_id, kind, reason, title, body, url, actor_name, created_at, read_at";
}

impl<'r> FromRow<'r, SqliteRow> for NotificationsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            user_id: row.try_get("user_id")?,
            project_id: row.try_get("project_id")?,
            task_id: row.try_get("task_id")?,
            subtask_id: row.try_get("subtask_id")?,
            activity_id: row.try_get("activity_id")?,
            kind: row.try_get("kind")?,
            reason: row.try_get("reason")?,
            title: row.try_get("title")?,
            body: row.try_get("body")?,
            url: row.try_get("url")?,
            actor_name: row.try_get("actor_name")?,
            created_at: row.try_get("created_at")?,
            read_at: row.try_get("read_at")?,
        })
    }
}

/// `schedules`.
#[derive(Debug, Clone, PartialEq)]
pub struct SchedulesRow {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub cron: String,
    pub timezone: String,
    pub title: String,
    pub description: Option<String>,
    pub template_id: Option<String>,
    pub milestone_id: Option<String>,
    pub enabled: bool,
    pub last_run_at: Option<String>,
    pub next_run_at: Option<String>,
    pub last_task_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub label_ids: String,
    pub consecutive_failures: i64,
    pub last_error: Option<String>,
    pub last_failed_at: Option<String>,
}

impl SchedulesRow {
    pub const TABLE: &str = "schedules";
    pub const COLS: &str = "id, project_id, name, cron, timezone, title, description, template_id, milestone_id, enabled, last_run_at, next_run_at, last_task_id, created_at, updated_at, label_ids, consecutive_failures, last_error, last_failed_at";
}

impl<'r> FromRow<'r, SqliteRow> for SchedulesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            name: row.try_get("name")?,
            cron: row.try_get("cron")?,
            timezone: row.try_get("timezone")?,
            title: row.try_get("title")?,
            description: row.try_get("description")?,
            template_id: row.try_get("template_id")?,
            milestone_id: row.try_get("milestone_id")?,
            enabled: row.try_get("enabled")?,
            last_run_at: row.try_get("last_run_at")?,
            next_run_at: row.try_get("next_run_at")?,
            last_task_id: row.try_get("last_task_id")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            label_ids: row.try_get("label_ids")?,
            consecutive_failures: row.try_get("consecutive_failures")?,
            last_error: row.try_get("last_error")?,
            last_failed_at: row.try_get("last_failed_at")?,
        })
    }
}

/// `project_digests`.
#[derive(Debug, Clone, PartialEq)]
pub struct ProjectDigestsRow {
    pub project_id: String,
    pub cron: String,
    pub timezone: String,
    pub webhook_id: String,
    pub last_run_at: String,
    pub next_run_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub consecutive_failures: i64,
    pub last_error: Option<String>,
    pub last_failed_at: Option<String>,
}

impl ProjectDigestsRow {
    pub const TABLE: &str = "project_digests";
    pub const COLS: &str = "project_id, cron, timezone, webhook_id, last_run_at, next_run_at, created_at, updated_at, consecutive_failures, last_error, last_failed_at";
}

impl<'r> FromRow<'r, SqliteRow> for ProjectDigestsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.try_get("project_id")?,
            cron: row.try_get("cron")?,
            timezone: row.try_get("timezone")?,
            webhook_id: row.try_get("webhook_id")?,
            last_run_at: row.try_get("last_run_at")?,
            next_run_at: row.try_get("next_run_at")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            consecutive_failures: row.try_get("consecutive_failures")?,
            last_error: row.try_get("last_error")?,
            last_failed_at: row.try_get("last_failed_at")?,
        })
    }
}

/// `project_digest_notices`.
#[derive(Debug, Clone, PartialEq)]
pub struct ProjectDigestNoticesRow {
    pub project_id: String,
    pub reason: String,
    pub webhook_name: String,
    pub created_at: String,
}

impl ProjectDigestNoticesRow {
    pub const TABLE: &str = "project_digest_notices";
    pub const COLS: &str = "project_id, reason, webhook_name, created_at";
}

impl<'r> FromRow<'r, SqliteRow> for ProjectDigestNoticesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.try_get("project_id")?,
            reason: row.try_get("reason")?,
            webhook_name: row.try_get("webhook_name")?,
            created_at: row.try_get("created_at")?,
        })
    }
}

/// `project_reviews`.
#[derive(Debug, Clone, PartialEq)]
pub struct ProjectReviewsRow {
    pub project_id: String,
    pub enabled: bool,
    pub cron: String,
    pub timezone: String,
    pub stale_days: i64,
    pub question_days: i64,
    pub min_steps: i64,
    pub duplicate_threshold: f64,
    pub allow_proposals: bool,
    pub post_message: bool,
    pub last_run_at: Option<String>,
    pub next_run_at: Option<String>,
    pub last_result: Option<String>,
    pub consecutive_failures: i64,
    pub last_error: Option<String>,
    pub last_failed_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub unassign_days: i64,
}

impl ProjectReviewsRow {
    pub const TABLE: &str = "project_reviews";
    pub const COLS: &str = "project_id, enabled, cron, timezone, stale_days, question_days, min_steps, duplicate_threshold, allow_proposals, post_message, last_run_at, next_run_at, last_result, consecutive_failures, last_error, last_failed_at, created_at, updated_at, unassign_days";
}

impl<'r> FromRow<'r, SqliteRow> for ProjectReviewsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.try_get("project_id")?,
            enabled: row.try_get("enabled")?,
            cron: row.try_get("cron")?,
            timezone: row.try_get("timezone")?,
            stale_days: row.try_get("stale_days")?,
            question_days: row.try_get("question_days")?,
            min_steps: row.try_get("min_steps")?,
            duplicate_threshold: row.try_get("duplicate_threshold")?,
            allow_proposals: row.try_get("allow_proposals")?,
            post_message: row.try_get("post_message")?,
            last_run_at: row.try_get("last_run_at")?,
            next_run_at: row.try_get("next_run_at")?,
            last_result: row.try_get("last_result")?,
            consecutive_failures: row.try_get("consecutive_failures")?,
            last_error: row.try_get("last_error")?,
            last_failed_at: row.try_get("last_failed_at")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            unassign_days: row.try_get("unassign_days")?,
        })
    }
}

/// `views`.
#[derive(Debug, Clone, PartialEq)]
pub struct ViewsRow {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub tab: String,
    pub query: String,
    pub is_default: bool,
    pub created_at: String,
    pub updated_at: String,
}

impl ViewsRow {
    pub const TABLE: &str = "views";
    pub const COLS: &str = "id, project_id, name, tab, query, is_default, created_at, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for ViewsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            name: row.try_get("name")?,
            tab: row.try_get("tab")?,
            query: row.try_get("query")?,
            is_default: row.try_get("is_default")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `leases`.
#[derive(Debug, Clone, PartialEq)]
pub struct LeasesRow {
    pub name: String,
    pub holder: String,
    pub expires_at: String,
}

impl LeasesRow {
    pub const TABLE: &str = "leases";
    pub const COLS: &str = "name, holder, expires_at";
}

impl<'r> FromRow<'r, SqliteRow> for LeasesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            name: row.try_get("name")?,
            holder: row.try_get("holder")?,
            expires_at: row.try_get("expires_at")?,
        })
    }
}

/// `workers`.
#[derive(Debug, Clone, PartialEq)]
pub struct WorkersRow {
    pub agent_id: String,
    pub project_id: String,
    pub host: String,
    pub slot: i64,
    pub pid: Option<i64>,
    pub version: String,
    pub label_id: Option<String>,
    pub config: String,
    pub started_at: String,
    pub stopped_at: Option<String>,
}

impl WorkersRow {
    pub const TABLE: &str = "workers";
    pub const COLS: &str = "agent_id, project_id, host, slot, pid, version, label_id, config, started_at, stopped_at";
}

impl<'r> FromRow<'r, SqliteRow> for WorkersRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            agent_id: row.try_get("agent_id")?,
            project_id: row.try_get("project_id")?,
            host: row.try_get("host")?,
            slot: row.try_get("slot")?,
            pid: row.try_get("pid")?,
            version: row.try_get("version")?,
            label_id: row.try_get("label_id")?,
            config: row.try_get("config")?,
            started_at: row.try_get("started_at")?,
            stopped_at: row.try_get("stopped_at")?,
        })
    }
}

/// `project_leases`.
#[derive(Debug, Clone, PartialEq)]
pub struct ProjectLeasesRow {
    pub project_id: String,
    pub name: String,
    pub holder_agent_id: String,
    pub task_id: Option<String>,
    pub note: Option<String>,
    pub ttl_seconds: i64,
    pub acquired_at: String,
    pub renewed_at: String,
    pub expires_at: String,
    /// The last renewal came from a host process (`processBound`): the holder turning stale does not release it.
    pub process_bound: bool,
}

impl ProjectLeasesRow {
    pub const TABLE: &str = "project_leases";
    pub const COLS: &str = "project_id, name, holder_agent_id, task_id, note, ttl_seconds, acquired_at, renewed_at, expires_at, process_bound";
}

impl<'r> FromRow<'r, SqliteRow> for ProjectLeasesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.try_get("project_id")?,
            name: row.try_get("name")?,
            holder_agent_id: row.try_get("holder_agent_id")?,
            task_id: row.try_get("task_id")?,
            note: row.try_get("note")?,
            ttl_seconds: row.try_get("ttl_seconds")?,
            acquired_at: row.try_get("acquired_at")?,
            renewed_at: row.try_get("renewed_at")?,
            expires_at: row.try_get("expires_at")?,
            process_bound: row.try_get("process_bound")?,
        })
    }
}

/// `project_lease_waiters`.
#[derive(Debug, Clone, PartialEq)]
pub struct ProjectLeaseWaitersRow {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub agent_id: String,
    pub task_id: Option<String>,
    pub note: Option<String>,
    pub ttl_seconds: i64,
    pub enqueued_at: String,
    pub seen_at: String,
}

impl ProjectLeaseWaitersRow {
    pub const TABLE: &str = "project_lease_waiters";
    pub const COLS: &str = "id, project_id, name, agent_id, task_id, note, ttl_seconds, enqueued_at, seen_at";
}

impl<'r> FromRow<'r, SqliteRow> for ProjectLeaseWaitersRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            name: row.try_get("name")?,
            agent_id: row.try_get("agent_id")?,
            task_id: row.try_get("task_id")?,
            note: row.try_get("note")?,
            ttl_seconds: row.try_get("ttl_seconds")?,
            enqueued_at: row.try_get("enqueued_at")?,
            seen_at: row.try_get("seen_at")?,
        })
    }
}

/// `project_counters`.
#[derive(Debug, Clone, PartialEq)]
pub struct ProjectCountersRow {
    pub project_id: String,
    pub name: String,
    pub kind: String,
    pub width: i64,
    pub floor: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl ProjectCountersRow {
    pub const TABLE: &str = "project_counters";
    pub const COLS: &str = "project_id, name, kind, width, floor, created_at, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for ProjectCountersRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.try_get("project_id")?,
            name: row.try_get("name")?,
            kind: row.try_get("kind")?,
            width: row.try_get("width")?,
            floor: row.try_get("floor")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `number_reservations`.
#[derive(Debug, Clone, PartialEq)]
pub struct NumberReservationsRow {
    pub id: String,
    pub project_id: String,
    pub counter: String,
    pub value: String,
    pub task_id: Option<String>,
    pub agent_id: Option<String>,
    pub user_id: Option<String>,
    pub note: Option<String>,
    pub status: String,
    pub release_reason: Option<String>,
    pub created_at: String,
    pub released_at: Option<String>,
}

impl NumberReservationsRow {
    pub const TABLE: &str = "number_reservations";
    pub const COLS: &str = "id, project_id, counter, value, task_id, agent_id, user_id, note, status, release_reason, created_at, released_at";
}

impl<'r> FromRow<'r, SqliteRow> for NumberReservationsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            counter: row.try_get("counter")?,
            value: row.try_get("value")?,
            task_id: row.try_get("task_id")?,
            agent_id: row.try_get("agent_id")?,
            user_id: row.try_get("user_id")?,
            note: row.try_get("note")?,
            status: row.try_get("status")?,
            release_reason: row.try_get("release_reason")?,
            created_at: row.try_get("created_at")?,
            released_at: row.try_get("released_at")?,
        })
    }
}

/// `task_path_reservations`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskPathReservationsRow {
    pub id: String,
    pub task_id: String,
    pub project_id: String,
    pub agent_id: Option<String>,
    pub pattern: String,
    pub created_at: String,
}

impl TaskPathReservationsRow {
    pub const TABLE: &str = "task_path_reservations";
    pub const COLS: &str = "id, task_id, project_id, agent_id, pattern, created_at";
}

impl<'r> FromRow<'r, SqliteRow> for TaskPathReservationsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            task_id: row.try_get("task_id")?,
            project_id: row.try_get("project_id")?,
            agent_id: row.try_get("agent_id")?,
            pattern: row.try_get("pattern")?,
            created_at: row.try_get("created_at")?,
        })
    }
}

/// `handoff_feedback`.
#[derive(Debug, Clone, PartialEq)]
pub struct HandoffFeedbackRow {
    pub id: String,
    pub task_id: String,
    pub project_id: String,
    pub handoff_created_at: String,
    pub kind: String,
    pub reason: Option<String>,
    pub comment: Option<String>,
    pub user_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl HandoffFeedbackRow {
    pub const TABLE: &str = "handoff_feedback";
    pub const COLS: &str = "id, task_id, project_id, handoff_created_at, kind, reason, comment, user_id, created_at, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for HandoffFeedbackRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            task_id: row.try_get("task_id")?,
            project_id: row.try_get("project_id")?,
            handoff_created_at: row.try_get("handoff_created_at")?,
            kind: row.try_get("kind")?,
            reason: row.try_get("reason")?,
            comment: row.try_get("comment")?,
            user_id: row.try_get("user_id")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `server_settings`.
#[derive(Debug, Clone, PartialEq)]
pub struct ServerSettingsRow {
    pub key: String,
    pub value: String,
    pub updated_at: String,
}

impl ServerSettingsRow {
    pub const TABLE: &str = "server_settings";
    pub const COLS: &str = "key, value, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for ServerSettingsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            key: row.try_get("key")?,
            value: row.try_get("value")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `server_events`.
#[derive(Debug, Clone, PartialEq)]
pub struct ServerEventsRow {
    pub seq: i64,
    pub project_id: Option<String>,
    pub origin: String,
    pub payload: String,
    pub created_at: String,
}

impl ServerEventsRow {
    pub const TABLE: &str = "server_events";
    pub const COLS: &str = "seq, project_id, origin, payload, created_at";
}

impl<'r> FromRow<'r, SqliteRow> for ServerEventsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            seq: row.try_get("seq")?,
            project_id: row.try_get("project_id")?,
            origin: row.try_get("origin")?,
            payload: row.try_get("payload")?,
            created_at: row.try_get("created_at")?,
        })
    }
}

/// `worker_runs`.
#[derive(Debug, Clone, PartialEq)]
pub struct WorkerRunsRow {
    pub id: String,
    pub agent_id: String,
    pub project_id: String,
    pub task_id: String,
    pub attempt: i64,
    pub phase: String,
    pub phase_at: String,
    pub last_output_at: Option<String>,
    pub branch: Option<String>,
    pub worktree: Option<String>,
    pub session_id: Option<String>,
    pub pr_url: Option<String>,
    pub outcome: Option<String>,
    pub error: Option<String>,
    pub escalated: bool,
    pub started_at: String,
    pub finished_at: Option<String>,
    pub exit_code: Option<i64>,
}

impl WorkerRunsRow {
    pub const TABLE: &str = "worker_runs";
    pub const COLS: &str = "id, agent_id, project_id, task_id, attempt, phase, phase_at, last_output_at, branch, worktree, session_id, pr_url, outcome, error, escalated, started_at, finished_at, exit_code";
}

impl<'r> FromRow<'r, SqliteRow> for WorkerRunsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            agent_id: row.try_get("agent_id")?,
            project_id: row.try_get("project_id")?,
            task_id: row.try_get("task_id")?,
            attempt: row.try_get("attempt")?,
            phase: row.try_get("phase")?,
            phase_at: row.try_get("phase_at")?,
            last_output_at: row.try_get("last_output_at")?,
            branch: row.try_get("branch")?,
            worktree: row.try_get("worktree")?,
            session_id: row.try_get("session_id")?,
            pr_url: row.try_get("pr_url")?,
            outcome: row.try_get("outcome")?,
            error: row.try_get("error")?,
            escalated: row.try_get("escalated")?,
            started_at: row.try_get("started_at")?,
            finished_at: row.try_get("finished_at")?,
            exit_code: row.try_get("exit_code")?,
        })
    }
}

/// `devices`.
#[derive(Debug, Clone, PartialEq)]
pub struct DevicesRow {
    pub id: String,
    pub name: String,
    pub status: String,
    pub user_id: Option<String>,
    pub token_hash: Option<String>,
    pub request_secret_hash: Option<String>,
    pub created_at: String,
    pub approved_at: Option<String>,
    pub approved_by_user_id: Option<String>,
    pub token_issued_at: Option<String>,
    pub rejected_at: Option<String>,
    pub revoked_at: Option<String>,
    pub last_seen_at: Option<String>,
    pub last_ip: Option<String>,
    pub user_agent: Option<String>,
}

impl DevicesRow {
    pub const TABLE: &str = "devices";
    pub const COLS: &str = "id, name, status, user_id, token_hash, request_secret_hash, created_at, approved_at, approved_by_user_id, token_issued_at, rejected_at, revoked_at, last_seen_at, last_ip, user_agent";
}

impl<'r> FromRow<'r, SqliteRow> for DevicesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            name: row.try_get("name")?,
            status: row.try_get("status")?,
            user_id: row.try_get("user_id")?,
            token_hash: row.try_get("token_hash")?,
            request_secret_hash: row.try_get("request_secret_hash")?,
            created_at: row.try_get("created_at")?,
            approved_at: row.try_get("approved_at")?,
            approved_by_user_id: row.try_get("approved_by_user_id")?,
            token_issued_at: row.try_get("token_issued_at")?,
            rejected_at: row.try_get("rejected_at")?,
            revoked_at: row.try_get("revoked_at")?,
            last_seen_at: row.try_get("last_seen_at")?,
            last_ip: row.try_get("last_ip")?,
            user_agent: row.try_get("user_agent")?,
        })
    }
}

/// `device_sessions`.
#[derive(Debug, Clone, PartialEq)]
pub struct DeviceSessionsRow {
    pub id: String,
    pub device_id: String,
    pub host: String,
    pub token_hash: String,
    pub created_at: String,
    pub last_seen_at: Option<String>,
    pub last_ip: Option<String>,
    pub revoked_at: Option<String>,
}

impl DeviceSessionsRow {
    pub const TABLE: &str = "device_sessions";
    pub const COLS: &str = "id, device_id, host, token_hash, created_at, last_seen_at, last_ip, revoked_at";
}

impl<'r> FromRow<'r, SqliteRow> for DeviceSessionsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            device_id: row.try_get("device_id")?,
            host: row.try_get("host")?,
            token_hash: row.try_get("token_hash")?,
            created_at: row.try_get("created_at")?,
            last_seen_at: row.try_get("last_seen_at")?,
            last_ip: row.try_get("last_ip")?,
            revoked_at: row.try_get("revoked_at")?,
        })
    }
}

/// `device_codes`.
#[derive(Debug, Clone, PartialEq)]
pub struct DeviceCodesRow {
    pub code_hash: String,
    pub device_id: String,
    pub host: String,
    pub rd: String,
    pub created_at: String,
    pub expires_at: String,
    pub used_at: Option<String>,
}

impl DeviceCodesRow {
    pub const TABLE: &str = "device_codes";
    pub const COLS: &str = "code_hash, device_id, host, rd, created_at, expires_at, used_at";
}

impl<'r> FromRow<'r, SqliteRow> for DeviceCodesRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            code_hash: row.try_get("code_hash")?,
            device_id: row.try_get("device_id")?,
            host: row.try_get("host")?,
            rd: row.try_get("rd")?,
            created_at: row.try_get("created_at")?,
            expires_at: row.try_get("expires_at")?,
            used_at: row.try_get("used_at")?,
        })
    }
}

/// `task_checks`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskChecksRow {
    pub id: String,
    pub task_id: String,
    pub subtask_id: Option<String>,
    pub agent_id: Option<String>,
    pub kind: String,
    pub status: String,
    pub command: String,
    pub duration_ms: Option<i64>,
    pub total: Option<i64>,
    pub failures: String,
    pub retried_pass: String,
    pub created_at: String,
}

impl TaskChecksRow {
    pub const TABLE: &str = "task_checks";
    pub const COLS: &str = "id, task_id, subtask_id, agent_id, kind, status, command, duration_ms, total, failures, retried_pass, created_at";
}

impl<'r> FromRow<'r, SqliteRow> for TaskChecksRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            task_id: row.try_get("task_id")?,
            subtask_id: row.try_get("subtask_id")?,
            agent_id: row.try_get("agent_id")?,
            kind: row.try_get("kind")?,
            status: row.try_get("status")?,
            command: row.try_get("command")?,
            duration_ms: row.try_get("duration_ms")?,
            total: row.try_get("total")?,
            failures: row.try_get("failures")?,
            retried_pass: row.try_get("retried_pass")?,
            created_at: row.try_get("created_at")?,
        })
    }
}

/// `flaky_tests`.
#[derive(Debug, Clone, PartialEq)]
pub struct FlakyTestsRow {
    pub id: String,
    pub project_id: String,
    pub file: String,
    pub name: String,
    pub count: i64,
    pub first_seen: String,
    pub last_seen: String,
    pub task_ids: String,
}

impl FlakyTestsRow {
    pub const TABLE: &str = "flaky_tests";
    pub const COLS: &str = "id, project_id, file, name, count, first_seen, last_seen, task_ids";
}

impl<'r> FromRow<'r, SqliteRow> for FlakyTestsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            file: row.try_get("file")?,
            name: row.try_get("name")?,
            count: row.try_get("count")?,
            first_seen: row.try_get("first_seen")?,
            last_seen: row.try_get("last_seen")?,
            task_ids: row.try_get("task_ids")?,
        })
    }
}

/// `tips_reports`.
#[derive(Debug, Clone, PartialEq)]
pub struct TipsReportsRow {
    pub id: String,
    pub project_id: Option<String>,
    pub day: String,
    pub json: String,
    pub markdown: String,
    pub created_at: String,
    pub updated_at: String,
}

impl TipsReportsRow {
    pub const TABLE: &str = "tips_reports";
    pub const COLS: &str = "id, project_id, day, json, markdown, created_at, updated_at";
}

impl<'r> FromRow<'r, SqliteRow> for TipsReportsRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            project_id: row.try_get("project_id")?,
            day: row.try_get("day")?,
            json: row.try_get("json")?,
            markdown: row.try_get("markdown")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// `agent_parks`.
#[derive(Debug, Clone, PartialEq)]
pub struct AgentParksRow {
    pub agent_id: String,
    pub task_id: String,
    pub subtask_id: Option<String>,
    pub kind: String,
    pub target: String,
    pub resume: String,
    pub session_id: Option<String>,
    pub harness_agent_id: Option<String>,
    pub since: String,
    pub deadline: String,
    pub wake_claimed_at: Option<String>,
}

impl AgentParksRow {
    pub const TABLE: &str = "agent_parks";
    pub const COLS: &str = "agent_id, task_id, subtask_id, kind, target, resume, session_id, harness_agent_id, since, deadline, wake_claimed_at";
}

impl<'r> FromRow<'r, SqliteRow> for AgentParksRow {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            agent_id: row.try_get("agent_id")?,
            task_id: row.try_get("task_id")?,
            subtask_id: row.try_get("subtask_id")?,
            kind: row.try_get("kind")?,
            target: row.try_get("target")?,
            resume: row.try_get("resume")?,
            session_id: row.try_get("session_id")?,
            harness_agent_id: row.try_get("harness_agent_id")?,
            since: row.try_get("since")?,
            deadline: row.try_get("deadline")?,
            wake_claimed_at: row.try_get("wake_claimed_at")?,
        })
    }
}
