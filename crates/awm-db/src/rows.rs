//! Row types of the tables, one struct per table (first generated from the Node server's drizzle schema; maintained
//! by hand since AWM-771: add the field with its migration). Field = column, in table order; TEXT -> `String`, INTEGER ->
//! `i64` (`bool` for drizzle `mode: boolean` columns), REAL -> `f64`, BLOB -> `Vec<u8>`; a nullable column is an
//! `Option`. JSON columns stay `String` (the services parse them with the types of `awm-shared`). No embedding
//! tables (ADR-8). The same structs read SQLite and PostgreSQL rows ([`crate::cols`]). `COLS` lists the columns for building `SELECT` lists.
#![allow(missing_docs)]

use crate::cols::Cols;
use sqlx::FromRow;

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

impl<'r, R: Cols> FromRow<'r, R> for ProjectsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            name: row.col("name")?,
            root_path: row.col("root_path")?,
            description: row.col("description")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
            repo_url: row.col("repo_url")?,
            definition_of_done: row.col("definition_of_done")?,
            github_repo: row.col("github_repo")?,
            agent_cleanup: row.col("agent_cleanup")?,
            review_required: row.col("review_required")?,
            wip_limit: row.col("wip_limit")?,
            root_paths: row.col("root_paths")?,
            key: row.col("key")?,
            next_task_number: row.col("next_task_number")?,
            visibility: row.col("visibility")?,
            pr_merge_action: row.col("pr_merge_action")?,
            pr_key_match: row.col("pr_key_match")?,
            pr_sync_etag: row.col("pr_sync_etag")?,
            gates: row.col("gates")?,
            require_criteria: row.col("require_criteria")?,
            auto_resume: row.col("auto_resume")?,
            budget_usd: row.col("budget_usd")?,
            tool_trace: row.col("tool_trace")?,
            owner_away: row.col("owner_away")?,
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

impl<'r, R: Cols> FromRow<'r, R> for ProjectNotesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.col("project_id")?,
            text: row.col("text")?,
            version: row.col("version")?,
            updated_by_agent_id: row.col("updated_by_agent_id")?,
            updated_by_name: row.col("updated_by_name")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TaskTemplatesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            name: row.col("name")?,
            description: row.col("description")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
            label_ids: row.col("label_ids")?,
            task_description: row.col("task_description")?,
            criteria: row.col("criteria")?,
            priority: row.col("priority")?,
            estimate: row.col("estimate")?,
            steps: row.col("steps")?,
            params: row.col("params")?,
            verification: row.col("verification")?,
            app_type_id: row.col("app_type_id")?,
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

impl<'r, R: Cols> FromRow<'r, R> for MilestonesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            name: row.col("name")?,
            description: row.col("description")?,
            due_date: row.col("due_date")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
            app_type_id: row.col("app_type_id")?,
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

impl<'r, R: Cols> FromRow<'r, R> for SprintsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            name: row.col("name")?,
            goal: row.col("goal")?,
            start_date: row.col("start_date")?,
            end_date: row.col("end_date")?,
            state: row.col("state")?,
            started_at: row.col("started_at")?,
            completed_at: row.col("completed_at")?,
            completed_stats: row.col("completed_stats")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
            capacity_hours: row.col("capacity_hours")?,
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

impl<'r, R: Cols> FromRow<'r, R> for LabelsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            name: row.col("name")?,
            color: row.col("color")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for AppTypesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            name: row.col("name")?,
            color: row.col("color")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for CustomFieldsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            name: row.col("name")?,
            r#type: row.col("type")?,
            options: row.col("options")?,
            on_card: row.col("on_card")?,
            in_list: row.col("in_list")?,
            filterable: row.col("filterable")?,
            required: row.col("required")?,
            position: row.col("position")?,
            archived_at: row.col("archived_at")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TaskFieldValuesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            task_id: row.col("task_id")?,
            field_id: row.col("field_id")?,
            value_text: row.col("value_text")?,
            value_num: row.col("value_num")?,
            value_json: row.col("value_json")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for AgentsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            name: row.col("name")?,
            project_id: row.col("project_id")?,
            session_label: row.col("session_label")?,
            registered_at: row.col("registered_at")?,
            last_seen_at: row.col("last_seen_at")?,
            stale_at: row.col("stale_at")?,
            removed_at: row.col("removed_at")?,
            role: row.col("role")?,
            paused_at: row.col("paused_at")?,
            pause_reason: row.col("pause_reason")?,
            paused_by: row.col("paused_by")?,
            stop_requested_at: row.col("stop_requested_at")?,
            stop_reason: row.col("stop_reason")?,
            secret_hash: row.col("secret_hash")?,
            parent_agent_id: row.col("parent_agent_id")?,
            description: row.col("description")?,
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

impl<'r, R: Cols> FromRow<'r, R> for UsersRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            name: row.col("name")?,
            token_hash: row.col("token_hash")?,
            role: row.col("role")?,
            is_bootstrap: row.col("is_bootstrap")?,
            created_at: row.col("created_at")?,
            last_seen_at: row.col("last_seen_at")?,
            deactivated_at: row.col("deactivated_at")?,
            email: row.col("email")?,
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

impl<'r, R: Cols> FromRow<'r, R> for InvitesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            token_hash: row.col("token_hash")?,
            role: row.col("role")?,
            project_ids: row.col("project_ids")?,
            email: row.col("email")?,
            created_by: row.col("created_by")?,
            created_at: row.col("created_at")?,
            expires_at: row.col("expires_at")?,
            used_at: row.col("used_at")?,
            used_by_user_id: row.col("used_by_user_id")?,
            revoked_at: row.col("revoked_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for ProjectMembersRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.col("project_id")?,
            user_id: row.col("user_id")?,
            role: row.col("role")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TasksRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            title: row.col("title")?,
            description: row.col("description")?,
            status: row.col("status")?,
            assigned_agent_id: row.col("assigned_agent_id")?,
            notes: row.col("notes")?,
            position: row.col("position")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
            summary: row.col("summary")?,
            files: row.col("files")?,
            commits: row.col("commits")?,
            dod_check: row.col("dod_check")?,
            archived_at: row.col("archived_at")?,
            external_ref: row.col("external_ref")?,
            deleted_at: row.col("deleted_at")?,
            milestone_id: row.col("milestone_id")?,
            priority: row.col("priority")?,
            prs: row.col("prs")?,
            estimate: row.col("estimate")?,
            parent_id: row.col("parent_id")?,
            number: row.col("number")?,
            due_date: row.col("due_date")?,
            sprint_id: row.col("sprint_id")?,
            gate_check: row.col("gate_check")?,
            budget_usd: row.col("budget_usd")?,
            app_type_id: row.col("app_type_id")?,
            owner_action: row.col("owner_action")?,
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

impl<'r, R: Cols> FromRow<'r, R> for PrStatusesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            url: row.col("url")?,
            repo: row.col("repo")?,
            number: row.col("number")?,
            title: row.col("title")?,
            state: row.col("state")?,
            checks: row.col("checks")?,
            head_sha: row.col("head_sha")?,
            merged_at: row.col("merged_at")?,
            etag: row.col("etag")?,
            error: row.col("error")?,
            fetched_at: row.col("fetched_at")?,
            checked_at: row.col("checked_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for CommitMetaRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.col("project_id")?,
            sha: row.col("sha")?,
            subject: row.col("subject")?,
            author: row.col("author")?,
            author_login: row.col("author_login")?,
            committed_at: row.col("committed_at")?,
            source: row.col("source")?,
            fetched_at: row.col("fetched_at")?,
            error: row.col("error")?,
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

impl<'r, R: Cols> FromRow<'r, R> for SubtasksRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            task_id: row.col("task_id")?,
            title: row.col("title")?,
            status: row.col("status")?,
            notes: row.col("notes")?,
            position: row.col("position")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
            files: row.col("files")?,
            commits: row.col("commits")?,
            deleted_at: row.col("deleted_at")?,
            effort: row.col("effort")?,
            estimate: row.col("estimate")?,
            model: row.col("model")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TaskCriteriaRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            task_id: row.col("task_id")?,
            text: row.col("text")?,
            done: row.col("done")?,
            position: row.col("position")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for NoteVersionsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            task_id: row.col("task_id")?,
            subtask_id: row.col("subtask_id")?,
            body: row.col("body")?,
            agent_id: row.col("agent_id")?,
            agent_name: row.col("agent_name")?,
            created_at: row.col("created_at")?,
            user_id: row.col("user_id")?,
            user_name: row.col("user_name")?,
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

impl<'r, R: Cols> FromRow<'r, R> for NoteEntriesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            task_id: row.col("task_id")?,
            subtask_id: row.col("subtask_id")?,
            body: row.col("body")?,
            agent_id: row.col("agent_id")?,
            agent_name: row.col("agent_name")?,
            created_at: row.col("created_at")?,
            user_id: row.col("user_id")?,
            user_name: row.col("user_name")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TaskCommentsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            task_id: row.col("task_id")?,
            body: row.col("body")?,
            agent_id: row.col("agent_id")?,
            agent_name: row.col("agent_name")?,
            user_id: row.col("user_id")?,
            user_name: row.col("user_name")?,
            created_at: row.col("created_at")?,
            edited_at: row.col("edited_at")?,
            deleted_at: row.col("deleted_at")?,
            parent_comment_id: row.col("parent_comment_id")?,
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

impl<'r, R: Cols> FromRow<'r, R> for ReactionsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            target_kind: row.col("target_kind")?,
            target_id: row.col("target_id")?,
            emoji: row.col("emoji")?,
            agent_id: row.col("agent_id")?,
            user_id: row.col("user_id")?,
            name: row.col("name")?,
            created_at: row.col("created_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for CommentMentionsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            comment_id: row.col("comment_id")?,
            target_kind: row.col("target_kind")?,
            target_id: row.col("target_id")?,
            target_name: row.col("target_name")?,
            task_id: row.col("task_id")?,
            created_at: row.col("created_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TaskDocumentsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            task_id: row.col("task_id")?,
            subtask_id: row.col("subtask_id")?,
            name: row.col("name")?,
            content: row.col("content")?,
            size: row.col("size")?,
            version: row.col("version")?,
            agent_id: row.col("agent_id")?,
            agent_name: row.col("agent_name")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
            user_id: row.col("user_id")?,
            user_name: row.col("user_name")?,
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

impl<'r, R: Cols> FromRow<'r, R> for DocumentVersionsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            document_id: row.col("document_id")?,
            version: row.col("version")?,
            content: row.col("content")?,
            size: row.col("size")?,
            agent_id: row.col("agent_id")?,
            agent_name: row.col("agent_name")?,
            created_at: row.col("created_at")?,
            user_id: row.col("user_id")?,
            user_name: row.col("user_name")?,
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

impl<'r, R: Cols> FromRow<'r, R> for DecisionsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            number: row.col("number")?,
            title: row.col("title")?,
            context: row.col("context")?,
            decision: row.col("decision")?,
            consequences: row.col("consequences")?,
            status: row.col("status")?,
            supersedes_id: row.col("supersedes_id")?,
            task_id: row.col("task_id")?,
            agent_id: row.col("agent_id")?,
            agent_name: row.col("agent_name")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
            decided_at: row.col("decided_at")?,
            user_id: row.col("user_id")?,
            user_name: row.col("user_name")?,
            topic: row.col("topic")?,
            limits: row.col("limits")?,
            valid_until: row.col("valid_until")?,
            revoked_at: row.col("revoked_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for DecisionVotesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            decision_id: row.col("decision_id")?,
            project_id: row.col("project_id")?,
            voter_kind: row.col("voter_kind")?,
            voter_id: row.col("voter_id")?,
            voter_name: row.col("voter_name")?,
            vote: row.col("vote")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TaskDependenciesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            task_id: row.col("task_id")?,
            depends_on_task_id: row.col("depends_on_task_id")?,
            created_at: row.col("created_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TaskRelationsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            task_id: row.col("task_id")?,
            related_task_id: row.col("related_task_id")?,
            kind: row.col("kind")?,
            created_at: row.col("created_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TaskPrSourcesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            task_id: row.col("task_id")?,
            url: row.col("url")?,
            source: row.col("source")?,
            matched_key: row.col("matched_key")?,
            matched_in: row.col("matched_in")?,
            linked_at: row.col("linked_at")?,
            removed_at: row.col("removed_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TaskLabelsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            task_id: row.col("task_id")?,
            label_id: row.col("label_id")?,
            created_at: row.col("created_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for QuestionsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            task_id: row.col("task_id")?,
            subtask_id: row.col("subtask_id")?,
            asked_by_agent_id: row.col("asked_by_agent_id")?,
            question: row.col("question")?,
            options: row.col("options")?,
            status: row.col("status")?,
            answer: row.col("answer")?,
            answered_by_agent_id: row.col("answered_by_agent_id")?,
            answered_at: row.col("answered_at")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
            to_user_id: row.col("to_user_id")?,
            answered_by_user_id: row.col("answered_by_user_id")?,
            kind: row.col("kind")?,
            cancel_reason: row.col("cancel_reason")?,
            recommended: row.col("recommended")?,
            if_no_answer: row.col("if_no_answer")?,
            provisional: row.col("provisional")?,
            topic: row.col("topic")?,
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

impl<'r, R: Cols> FromRow<'r, R> for MessagesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            seq: row.col("seq")?,
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            from_agent_id: row.col("from_agent_id")?,
            from_name: row.col("from_name")?,
            to_agent_id: row.col("to_agent_id")?,
            to_name: row.col("to_name")?,
            text: row.col("text")?,
            created_at: row.col("created_at")?,
            from_user_id: row.col("from_user_id")?,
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

impl<'r, R: Cols> FromRow<'r, R> for MessageCursorsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            agent_id: row.col("agent_id")?,
            last_read_seq: row.col("last_read_seq")?,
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

impl<'r, R: Cols> FromRow<'r, R> for ActivityRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            task_id: row.col("task_id")?,
            subtask_id: row.col("subtask_id")?,
            agent_id: row.col("agent_id")?,
            agent_name: row.col("agent_name")?,
            r#type: row.col("type")?,
            payload: row.col("payload")?,
            created_at: row.col("created_at")?,
            user_id: row.col("user_id")?,
            user_name: row.col("user_name")?,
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

impl<'r, R: Cols> FromRow<'r, R> for WebhooksRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            name: row.col("name")?,
            url: row.col("url")?,
            format: row.col("format")?,
            events: row.col("events")?,
            to_statuses: row.col("to_statuses")?,
            secret: row.col("secret")?,
            headers: row.col("headers")?,
            enabled: row.col("enabled")?,
            consecutive_failures: row.col("consecutive_failures")?,
            disabled_reason: row.col("disabled_reason")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
            user_id: row.col("user_id")?,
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

impl<'r, R: Cols> FromRow<'r, R> for WebhookDeliveriesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            webhook_id: row.col("webhook_id")?,
            project_id: row.col("project_id")?,
            activity_id: row.col("activity_id")?,
            event: row.col("event")?,
            envelope: row.col("envelope")?,
            status: row.col("status")?,
            attempts: row.col("attempts")?,
            next_attempt_at: row.col("next_attempt_at")?,
            lease_until: row.col("lease_until")?,
            last_attempt_at: row.col("last_attempt_at")?,
            response_status: row.col("response_status")?,
            response_snippet: row.col("response_snippet")?,
            error: row.col("error")?,
            duration_ms: row.col("duration_ms")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for PushSubscriptionsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            endpoint: row.col("endpoint")?,
            p256dh: row.col("p256dh")?,
            auth: row.col("auth")?,
            kinds: row.col("kinds")?,
            user_id: row.col("user_id")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
            last_success_at: row.col("last_success_at")?,
            last_error: row.col("last_error")?,
            consecutive_failures: row.col("consecutive_failures")?,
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

impl<'r, R: Cols> FromRow<'r, R> for MailDeliveriesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            user_id: row.col("user_id")?,
            to_email: row.col("to_email")?,
            kind: row.col("kind")?,
            project_id: row.col("project_id")?,
            payload: row.col("payload")?,
            status: row.col("status")?,
            send_after: row.col("send_after")?,
            attempts: row.col("attempts")?,
            next_attempt_at: row.col("next_attempt_at")?,
            lease_until: row.col("lease_until")?,
            last_attempt_at: row.col("last_attempt_at")?,
            error: row.col("error")?,
            message_id: row.col("message_id")?,
            batch_id: row.col("batch_id")?,
            created_at: row.col("created_at")?,
            sent_at: row.col("sent_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TaskWatchersRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            task_id: row.col("task_id")?,
            user_id: row.col("user_id")?,
            project_id: row.col("project_id")?,
            source: row.col("source")?,
            created_at: row.col("created_at")?,
            unwatched_at: row.col("unwatched_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TaskDueNotificationsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            task_id: row.col("task_id")?,
            state: row.col("state")?,
            due_date: row.col("due_date")?,
            notified_at: row.col("notified_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for UserNotificationSettingsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            user_id: row.col("user_id")?,
            scope: row.col("scope")?,
            settings: row.col("settings")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for NotificationsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            user_id: row.col("user_id")?,
            project_id: row.col("project_id")?,
            task_id: row.col("task_id")?,
            subtask_id: row.col("subtask_id")?,
            activity_id: row.col("activity_id")?,
            kind: row.col("kind")?,
            reason: row.col("reason")?,
            title: row.col("title")?,
            body: row.col("body")?,
            url: row.col("url")?,
            actor_name: row.col("actor_name")?,
            created_at: row.col("created_at")?,
            read_at: row.col("read_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for SchedulesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            name: row.col("name")?,
            cron: row.col("cron")?,
            timezone: row.col("timezone")?,
            title: row.col("title")?,
            description: row.col("description")?,
            template_id: row.col("template_id")?,
            milestone_id: row.col("milestone_id")?,
            enabled: row.col("enabled")?,
            last_run_at: row.col("last_run_at")?,
            next_run_at: row.col("next_run_at")?,
            last_task_id: row.col("last_task_id")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
            label_ids: row.col("label_ids")?,
            consecutive_failures: row.col("consecutive_failures")?,
            last_error: row.col("last_error")?,
            last_failed_at: row.col("last_failed_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for ProjectDigestsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.col("project_id")?,
            cron: row.col("cron")?,
            timezone: row.col("timezone")?,
            webhook_id: row.col("webhook_id")?,
            last_run_at: row.col("last_run_at")?,
            next_run_at: row.col("next_run_at")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
            consecutive_failures: row.col("consecutive_failures")?,
            last_error: row.col("last_error")?,
            last_failed_at: row.col("last_failed_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for ProjectDigestNoticesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.col("project_id")?,
            reason: row.col("reason")?,
            webhook_name: row.col("webhook_name")?,
            created_at: row.col("created_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for ProjectReviewsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.col("project_id")?,
            enabled: row.col("enabled")?,
            cron: row.col("cron")?,
            timezone: row.col("timezone")?,
            stale_days: row.col("stale_days")?,
            question_days: row.col("question_days")?,
            min_steps: row.col("min_steps")?,
            duplicate_threshold: row.col("duplicate_threshold")?,
            allow_proposals: row.col("allow_proposals")?,
            post_message: row.col("post_message")?,
            last_run_at: row.col("last_run_at")?,
            next_run_at: row.col("next_run_at")?,
            last_result: row.col("last_result")?,
            consecutive_failures: row.col("consecutive_failures")?,
            last_error: row.col("last_error")?,
            last_failed_at: row.col("last_failed_at")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
            unassign_days: row.col("unassign_days")?,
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

impl<'r, R: Cols> FromRow<'r, R> for ViewsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            name: row.col("name")?,
            tab: row.col("tab")?,
            query: row.col("query")?,
            is_default: row.col("is_default")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for LeasesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            name: row.col("name")?,
            holder: row.col("holder")?,
            expires_at: row.col("expires_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for WorkersRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            agent_id: row.col("agent_id")?,
            project_id: row.col("project_id")?,
            host: row.col("host")?,
            slot: row.col("slot")?,
            pid: row.col("pid")?,
            version: row.col("version")?,
            label_id: row.col("label_id")?,
            config: row.col("config")?,
            started_at: row.col("started_at")?,
            stopped_at: row.col("stopped_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for ProjectLeasesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.col("project_id")?,
            name: row.col("name")?,
            holder_agent_id: row.col("holder_agent_id")?,
            task_id: row.col("task_id")?,
            note: row.col("note")?,
            ttl_seconds: row.col("ttl_seconds")?,
            acquired_at: row.col("acquired_at")?,
            renewed_at: row.col("renewed_at")?,
            expires_at: row.col("expires_at")?,
            process_bound: row.col("process_bound")?,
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

impl<'r, R: Cols> FromRow<'r, R> for ProjectLeaseWaitersRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            name: row.col("name")?,
            agent_id: row.col("agent_id")?,
            task_id: row.col("task_id")?,
            note: row.col("note")?,
            ttl_seconds: row.col("ttl_seconds")?,
            enqueued_at: row.col("enqueued_at")?,
            seen_at: row.col("seen_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for ProjectCountersRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            project_id: row.col("project_id")?,
            name: row.col("name")?,
            kind: row.col("kind")?,
            width: row.col("width")?,
            floor: row.col("floor")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for NumberReservationsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            counter: row.col("counter")?,
            value: row.col("value")?,
            task_id: row.col("task_id")?,
            agent_id: row.col("agent_id")?,
            user_id: row.col("user_id")?,
            note: row.col("note")?,
            status: row.col("status")?,
            release_reason: row.col("release_reason")?,
            created_at: row.col("created_at")?,
            released_at: row.col("released_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TaskPathReservationsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            task_id: row.col("task_id")?,
            project_id: row.col("project_id")?,
            agent_id: row.col("agent_id")?,
            pattern: row.col("pattern")?,
            created_at: row.col("created_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for HandoffFeedbackRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            task_id: row.col("task_id")?,
            project_id: row.col("project_id")?,
            handoff_created_at: row.col("handoff_created_at")?,
            kind: row.col("kind")?,
            reason: row.col("reason")?,
            comment: row.col("comment")?,
            user_id: row.col("user_id")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for ServerSettingsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            key: row.col("key")?,
            value: row.col("value")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for ServerEventsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            seq: row.col("seq")?,
            project_id: row.col("project_id")?,
            origin: row.col("origin")?,
            payload: row.col("payload")?,
            created_at: row.col("created_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for WorkerRunsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            agent_id: row.col("agent_id")?,
            project_id: row.col("project_id")?,
            task_id: row.col("task_id")?,
            attempt: row.col("attempt")?,
            phase: row.col("phase")?,
            phase_at: row.col("phase_at")?,
            last_output_at: row.col("last_output_at")?,
            branch: row.col("branch")?,
            worktree: row.col("worktree")?,
            session_id: row.col("session_id")?,
            pr_url: row.col("pr_url")?,
            outcome: row.col("outcome")?,
            error: row.col("error")?,
            escalated: row.col("escalated")?,
            started_at: row.col("started_at")?,
            finished_at: row.col("finished_at")?,
            exit_code: row.col("exit_code")?,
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

impl<'r, R: Cols> FromRow<'r, R> for DevicesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            name: row.col("name")?,
            status: row.col("status")?,
            user_id: row.col("user_id")?,
            token_hash: row.col("token_hash")?,
            request_secret_hash: row.col("request_secret_hash")?,
            created_at: row.col("created_at")?,
            approved_at: row.col("approved_at")?,
            approved_by_user_id: row.col("approved_by_user_id")?,
            token_issued_at: row.col("token_issued_at")?,
            rejected_at: row.col("rejected_at")?,
            revoked_at: row.col("revoked_at")?,
            last_seen_at: row.col("last_seen_at")?,
            last_ip: row.col("last_ip")?,
            user_agent: row.col("user_agent")?,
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

impl<'r, R: Cols> FromRow<'r, R> for DeviceSessionsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            device_id: row.col("device_id")?,
            host: row.col("host")?,
            token_hash: row.col("token_hash")?,
            created_at: row.col("created_at")?,
            last_seen_at: row.col("last_seen_at")?,
            last_ip: row.col("last_ip")?,
            revoked_at: row.col("revoked_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for DeviceCodesRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            code_hash: row.col("code_hash")?,
            device_id: row.col("device_id")?,
            host: row.col("host")?,
            rd: row.col("rd")?,
            created_at: row.col("created_at")?,
            expires_at: row.col("expires_at")?,
            used_at: row.col("used_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TaskChecksRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            task_id: row.col("task_id")?,
            subtask_id: row.col("subtask_id")?,
            agent_id: row.col("agent_id")?,
            kind: row.col("kind")?,
            status: row.col("status")?,
            command: row.col("command")?,
            duration_ms: row.col("duration_ms")?,
            total: row.col("total")?,
            failures: row.col("failures")?,
            retried_pass: row.col("retried_pass")?,
            created_at: row.col("created_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for FlakyTestsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            file: row.col("file")?,
            name: row.col("name")?,
            count: row.col("count")?,
            first_seen: row.col("first_seen")?,
            last_seen: row.col("last_seen")?,
            task_ids: row.col("task_ids")?,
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

impl<'r, R: Cols> FromRow<'r, R> for TipsReportsRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.col("id")?,
            project_id: row.col("project_id")?,
            day: row.col("day")?,
            json: row.col("json")?,
            markdown: row.col("markdown")?,
            created_at: row.col("created_at")?,
            updated_at: row.col("updated_at")?,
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

impl<'r, R: Cols> FromRow<'r, R> for AgentParksRow {
    fn from_row(row: &'r R) -> Result<Self, sqlx::Error> {
        Ok(Self {
            agent_id: row.col("agent_id")?,
            task_id: row.col("task_id")?,
            subtask_id: row.col("subtask_id")?,
            kind: row.col("kind")?,
            target: row.col("target")?,
            resume: row.col("resume")?,
            session_id: row.col("session_id")?,
            harness_agent_id: row.col("harness_agent_id")?,
            since: row.col("since")?,
            deadline: row.col("deadline")?,
            wake_claimed_at: row.col("wake_claimed_at")?,
        })
    }
}
