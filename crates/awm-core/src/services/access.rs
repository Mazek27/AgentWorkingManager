//! Per-project access (`services/access.ts`, CONTRACT "Project access"): project visibility (`open` | `restricted`)
//! and members (owner | member) on top of the instance-wide users. The single source of the rules; the REST guard, the
//! WebSocket filter, the MCP args check, the cross-project reads and Web Push only call it. SQL lives in
//! `awm_db::repo::access`.
//!
//! Reads take a connection (`tx.conn()` inside a transaction, a pool connection otherwise). A `principal` argument
//! of `None` means "the request's user" (`current_user()`, the Node default); `Some(&None)` is the anonymous principal
//! (sees everything), `Some(&Some(user))` a named one. Hidden resources answer the same NotFound as an unknown id.

use super::activity::{ActivityService, RecordActivityInput};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::request_user::{RequestUser, current_user};
use crate::errors::AwmError;
use crate::util::now;
use awm_db::Tx;
use awm_db::repo::access as repo;
use awm_db::rows::ProjectMembersRow;
use awm_db::sqlx::SqliteConnection;
use awm_shared::helpers::task_key::parse_task_key;
use awm_shared::model_a::{ActivityType, ProjectVisibility};
use awm_shared::model_d::{
    ProjectAccess, ProjectMember, ProjectMemberRole, ServerEvent, ServerEventType, UserMembership,
    UserRole,
};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::Arc;

/// Who asks: the request's named user, or `None` for an anonymous principal that passed the auth guard (auth off, a
/// loopback peer) and for in-process callers (CLI, sweeps, schedulers). `None` sees everything.
pub type Principal = Option<RequestUser>;

/// The set of project ids a principal sees.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VisibleProjects {
    /// Every project (Node `'*'`).
    All,
    Some(HashSet<String>),
}

impl VisibleProjects {
    /// Whether `project_id` is in the visible set.
    pub fn is_visible(&self, project_id: &str) -> bool {
        match self {
            Self::All => true,
            Self::Some(ids) => ids.contains(project_id),
        }
    }
}

/// `isVisible(visible, projectId)`.
pub fn is_visible(visible: &VisibleProjects, project_id: &str) -> bool {
    visible.is_visible(project_id)
}

/// Resources addressed by id whose owning project decides access.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AccessKind {
    Project,
    Task,
    Subtask,
    Criterion,
    Question,
    Document,
    Decision,
    Label,
    AppType,
    Field,
    Milestone,
    Sprint,
    Schedule,
    Template,
    Webhook,
    WebhookDelivery,
    Agent,
    WorkerRun,
    View,
    Comment,
    Message,
}

pub const ACCESS_KINDS: [AccessKind; 21] = [
    AccessKind::Project,
    AccessKind::Task,
    AccessKind::Subtask,
    AccessKind::Criterion,
    AccessKind::Question,
    AccessKind::Document,
    AccessKind::Decision,
    AccessKind::Label,
    AccessKind::AppType,
    AccessKind::Field,
    AccessKind::Milestone,
    AccessKind::Sprint,
    AccessKind::Schedule,
    AccessKind::Template,
    AccessKind::Webhook,
    AccessKind::WebhookDelivery,
    AccessKind::Agent,
    AccessKind::WorkerRun,
    AccessKind::View,
    AccessKind::Comment,
    AccessKind::Message,
];

impl AccessKind {
    /// The `SELECT project_id` by id and the entity word of the handler's own NotFound (same 404 text).
    fn source(self) -> (&'static str, &'static str) {
        use AccessKind::*;
        match self {
            Project => ("SELECT id FROM projects WHERE id = ?", "Project"),
            // Deleted tasks / subtasks included: restore and the trash routes address them by id.
            Task => ("SELECT project_id FROM tasks WHERE id = ?", "Task"),
            Subtask => (
                "SELECT t.project_id FROM subtasks s JOIN tasks t ON t.id = s.task_id WHERE s.id = ?",
                "Subtask",
            ),
            Criterion => (
                "SELECT t.project_id FROM task_criteria c JOIN tasks t ON t.id = c.task_id WHERE c.id = ?",
                "Criterion",
            ),
            Question => ("SELECT project_id FROM questions WHERE id = ?", "Question"),
            Document => (
                "SELECT project_id FROM task_documents WHERE id = ?",
                "Document",
            ),
            Decision => ("SELECT project_id FROM decisions WHERE id = ?", "Decision"),
            Label => ("SELECT project_id FROM labels WHERE id = ?", "Label"),
            AppType => ("SELECT project_id FROM app_types WHERE id = ?", "App type"),
            Field => ("SELECT project_id FROM custom_fields WHERE id = ?", "Field"),
            Milestone => (
                "SELECT project_id FROM milestones WHERE id = ?",
                "Milestone",
            ),
            Sprint => ("SELECT project_id FROM sprints WHERE id = ?", "Sprint"),
            Schedule => ("SELECT project_id FROM schedules WHERE id = ?", "Schedule"),
            Template => (
                "SELECT project_id FROM task_templates WHERE id = ?",
                "Template",
            ),
            Webhook => ("SELECT project_id FROM webhooks WHERE id = ?", "Webhook"),
            WebhookDelivery => (
                "SELECT project_id FROM webhook_deliveries WHERE id = ?",
                "Webhook delivery",
            ),
            Agent => ("SELECT project_id FROM agents WHERE id = ?", "Agent"),
            WorkerRun => (
                "SELECT project_id FROM worker_runs WHERE id = ?",
                "Worker run",
            ),
            View => ("SELECT project_id FROM views WHERE id = ?", "View"),
            Comment => (
                "SELECT t.project_id FROM task_comments c JOIN tasks t ON t.id = c.task_id WHERE c.id = ?",
                "Comment",
            ),
            Message => ("SELECT project_id FROM messages WHERE id = ?", "Message"),
        }
    }
}

pub const MANAGE_FORBIDDEN: &str = "Forbidden: only a project owner or an admin can manage access";
pub const RESTRICTED_NEEDS_OWNER: &str =
    "A restricted project needs at least one owner; add one first";
pub const LAST_OWNER: &str = "A restricted project needs at least one owner";

/// Outside the principal's OAuth project scope (absent scope = every project).
fn out_of_scope(p: &RequestUser, project_id: &str) -> bool {
    p.project_scope
        .as_ref()
        .is_some_and(|s| !s.iter().any(|x| x == project_id))
}

/// Whether `principal` sees the project: anonymous and admins see every project (within a token scope), everyone sees
/// an open project, a restricted one needs a membership row.
pub fn can_see(
    principal: &Principal,
    project_id: &str,
    visibility: ProjectVisibility,
    member_role: Option<ProjectMemberRole>,
) -> bool {
    let Some(p) = principal else { return true };
    if out_of_scope(p, project_id) {
        return false;
    }
    p.role == UserRole::Admin || visibility == ProjectVisibility::Open || member_role.is_some()
}

/// Whether `principal` may change the project's visibility and members: anonymous, an admin or a project owner.
pub fn can_manage(
    principal: &Principal,
    project_id: &str,
    visibility: ProjectVisibility,
    member_role: Option<ProjectMemberRole>,
) -> bool {
    can_see(principal, project_id, visibility, member_role)
        && match principal {
            None => true,
            Some(p) => p.role == UserRole::Admin || member_role == Some(ProjectMemberRole::Owner),
        }
}

/// `serde_json` parse of a stored enum text into `$t` (a macro: `serde` itself is not a dependency of this crate).
macro_rules! parse_enum {
    ($t:ty, $what:expr, $s:expr) => {
        serde_json::from_value::<$t>(Value::String($s.to_string()))
            .map_err(|e| AwmError::Internal(format!("bad {} {:?}: {e}", $what, $s)))
    };
}

/// The stored text of a serde enum value.
macro_rules! enum_str {
    ($v:expr) => {
        serde_json::to_value($v)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default()
    };
}

/// The project row as the rules need it.
struct Project {
    id: String,
    visibility: ProjectVisibility,
}

async fn project_row(conn: &mut SqliteConnection, id: &str) -> Result<Option<Project>, AwmError> {
    match repo::project_head(conn, id).await? {
        Some((id, _name, v)) => Ok(Some(Project {
            id,
            visibility: parse_enum!(ProjectVisibility, "visibility", v)?,
        })),
        None => Ok(None),
    }
}

fn who(principal: Option<&Principal>) -> Principal {
    match principal {
        Some(p) => p.clone(),
        None => current_user(),
    }
}

async fn role_of(
    conn: &mut SqliteConnection,
    principal: &Principal,
    project_id: &str,
) -> Result<Option<ProjectMemberRole>, AwmError> {
    let Some(p) = principal else { return Ok(None) };
    match repo::member(conn, project_id, &p.id).await? {
        Some(m) => Ok(Some(parse_enum!(ProjectMemberRole, "member role", m.role)?)),
        None => Ok(None),
    }
}

/// JS `a.localeCompare(b, undefined, { sensitivity: 'base' })`, approximated by a case-insensitive comparison.
fn base_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_lowercase().cmp(&b.to_lowercase())
}

#[derive(Clone)]
pub struct AccessService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
}

impl Service for AccessService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
        }
    }
}

impl AccessService {
    /// The owning project of a resource; `None` when the id is unknown. A task may also be named by its key
    /// (`AWM-12`).
    pub async fn project_of(
        &self,
        conn: &mut SqliteConnection,
        kind: AccessKind,
        id: &str,
    ) -> Result<Option<String>, AwmError> {
        let found = repo::project_id_of(conn, kind.source().0, id).await?;
        if found.is_some() || kind != AccessKind::Task {
            return Ok(found);
        }
        match parse_task_key(id) {
            Some(k) => {
                Ok(repo::project_id_by_task_key(conn, &k.project_key, k.number as i64).await?)
            }
            None => Ok(None),
        }
    }

    /// Whether the principal sees the project; false for an unknown project.
    pub async fn can_see_project(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
        principal: Option<&Principal>,
    ) -> Result<bool, AwmError> {
        let p = who(principal);
        let Some(project) = project_row(conn, project_id).await? else {
            return Ok(false);
        };
        let role = role_of(conn, &p, project_id).await?;
        Ok(can_see(&p, &project.id, project.visibility, role))
    }

    /// `All` for anonymous / an unscoped admin; else the open projects plus the restricted ones with a row (∩ scope).
    pub async fn visible_project_ids(
        &self,
        conn: &mut SqliteConnection,
        principal: Option<&Principal>,
    ) -> Result<VisibleProjects, AwmError> {
        let Some(p) = who(principal) else {
            return Ok(VisibleProjects::All);
        };
        if p.role == UserRole::Admin {
            return Ok(match p.project_scope {
                None => VisibleProjects::All,
                Some(s) => VisibleProjects::Some(s.into_iter().collect()),
            });
        }
        let ids = repo::visible_project_ids(conn, &p.id).await?;
        Ok(VisibleProjects::Some(
            ids.into_iter()
                .filter(|id| p.project_scope.as_ref().is_none_or(|s| s.contains(id)))
                .collect(),
        ))
    }

    /// Rows of visible projects only; `project_id_of` names the project id of a row (`row.projectId`, or `row.id` of
    /// a project row).
    pub async fn filter_visible<T>(
        &self,
        conn: &mut SqliteConnection,
        rows: Vec<T>,
        project_id_of: impl Fn(&T) -> &str,
        principal: Option<&Principal>,
    ) -> Result<Vec<T>, AwmError> {
        let visible = self.visible_project_ids(conn, principal).await?;
        Ok(rows
            .into_iter()
            .filter(|r| visible.is_visible(project_id_of(r)))
            .collect())
    }

    /// Whether a user (Web Push recipients, comment mentions, watchers) sees the project: `None` = anonymous (true);
    /// an unknown or deactivated user does not.
    pub async fn user_can_see(
        &self,
        conn: &mut SqliteConnection,
        user_id: Option<&str>,
        project_id: &str,
    ) -> Result<bool, AwmError> {
        let Some(user_id) = user_id else {
            return self.can_see_project(conn, project_id, Some(&None)).await;
        };
        let Some(u) = awm_db::repo::users::by_id(conn, user_id).await? else {
            return Ok(false);
        };
        if u.deactivated_at.is_some() {
            return Ok(false);
        }
        let principal = Some(RequestUser {
            id: u.id,
            name: u.name,
            role: parse_enum!(UserRole, "user role", u.role)?,
            project_scope: None,
        });
        self.can_see_project(conn, project_id, Some(&principal))
            .await
    }

    /// Unknown or hidden project: `NotFound("Project not found: <id>")`.
    pub async fn assert_project(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
        principal: Option<&Principal>,
    ) -> Result<(), AwmError> {
        if self.can_see_project(conn, project_id, principal).await? {
            Ok(())
        } else {
            Err(AwmError::not_found("Project", project_id, None))
        }
    }

    /// A hidden resource throws the NotFound its handler gives for an unknown id (`Task not found: <id>`); an unknown
    /// id passes (the handler answers it itself).
    pub async fn assert_resource(
        &self,
        conn: &mut SqliteConnection,
        kind: AccessKind,
        id: &str,
        principal: Option<&Principal>,
    ) -> Result<(), AwmError> {
        let Some(project_id) = self.project_of(conn, kind, id).await? else {
            return Ok(());
        };
        if self.can_see_project(conn, &project_id, principal).await? {
            Ok(())
        } else {
            Err(AwmError::not_found(kind.source().1, id, None))
        }
    }

    /// Hidden -> 404; visible but neither anonymous, admin nor project owner -> Forbidden (403).
    pub async fn assert_manage(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
        principal: Option<&Principal>,
    ) -> Result<(), AwmError> {
        let p = who(principal);
        let project = project_row(conn, project_id).await?;
        let role = role_of(conn, &p, project_id).await?;
        let Some(project) = project.filter(|pr| can_see(&p, &pr.id, pr.visibility, role)) else {
            return Err(AwmError::not_found("Project", project_id, None));
        };
        if !can_manage(&p, &project.id, project.visibility, role) {
            return Err(AwmError::Forbidden(MANAGE_FORBIDDEN.into()));
        }
        Ok(())
    }

    /// 409 when removing / demoting `user_id` would leave a restricted project without an active owner.
    async fn guard_last_owner(
        conn: &mut SqliteConnection,
        project_id: &str,
        visibility: ProjectVisibility,
        user_id: &str,
    ) -> Result<(), AwmError> {
        if visibility != ProjectVisibility::Restricted {
            return Ok(());
        }
        let owners = repo::active_owner_ids(conn, project_id).await?;
        if owners.len() == 1 && owners[0] == user_id {
            return Err(AwmError::Conflict(LAST_OWNER.into()));
        }
        Ok(())
    }

    async fn members(
        conn: &mut SqliteConnection,
        project_id: &str,
    ) -> Result<Vec<ProjectMember>, AwmError> {
        let mut out = Vec::new();
        for r in repo::members(conn, project_id).await? {
            out.push(ProjectMember {
                project_id: r.project_id,
                user_id: r.user_id,
                user_name: r.user_name,
                user_role: parse_enum!(UserRole, "user role", r.user_role)?,
                active: r.deactivated_at.is_none(),
                role: parse_enum!(ProjectMemberRole, "member role", r.role)?,
                created_at: r.created_at,
                updated_at: r.updated_at,
            });
        }
        out.sort_by(|a, b| {
            let rank = |m: &ProjectMember| u8::from(m.role != ProjectMemberRole::Owner);
            rank(a)
                .cmp(&rank(b))
                .then_with(|| base_cmp(&a.user_name, &b.user_name))
        });
        Ok(out)
    }

    /// `GET /api/projects/:id/access`.
    pub async fn get(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
        principal: Option<&Principal>,
    ) -> Result<ProjectAccess, AwmError> {
        let p = who(principal);
        self.assert_project(conn, project_id, Some(&p)).await?;
        let project = project_row(conn, project_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Project", project_id, None))?;
        let my_role = role_of(conn, &p, project_id).await?;
        Ok(ProjectAccess {
            project_id: project_id.to_string(),
            visibility: project.visibility,
            members: Self::members(conn, project_id).await?,
            my_role,
            can_manage: can_manage(&p, &project.id, project.visibility, my_role),
        })
    }

    /// `PATCH /api/projects/:id/access`: manage check, then the visibility change (a no-op when equal).
    pub async fn set_visibility(
        &self,
        project_id: &str,
        visibility: ProjectVisibility,
        actor: &Actor,
    ) -> Result<ProjectAccess, AwmError> {
        let (this, pid, actor) = (self.clone(), project_id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    this.assert_manage(tx.conn(), &pid, None).await?;
                    let project = project_row(tx.conn(), &pid)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Project", &pid, None))?;
                    if project.visibility == visibility {
                        return this.get(tx.conn(), &pid, None).await;
                    }
                    if visibility == ProjectVisibility::Restricted
                        && repo::active_owner_ids(tx.conn(), &pid).await?.is_empty()
                    {
                        return Err(AwmError::Conflict(RESTRICTED_NEEDS_OWNER.into()));
                    }
                    repo::set_visibility(tx.conn(), &pid, &enum_str!(visibility), &now()).await?;
                    this.record(
                        tx,
                        &pid,
                        &actor,
                        "project.visibility_changed",
                        json!({ "from": enum_str!(project.visibility), "to": enum_str!(visibility) }),
                    )
                    .await?;
                    tx.emit(ServerEvent::new(ServerEventType::ProjectChanged, &pid));
                    this.get(tx.conn(), &pid, None).await
                })
            })
            .await
    }

    async fn record(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        actor: &Actor,
        kind: &str,
        payload: Value,
    ) -> Result<(), AwmError> {
        let mut input = RecordActivityInput::new(
            project_id,
            parse_enum!(ActivityType, "activity type", kind)?,
            payload.as_object().cloned().unwrap_or_default(),
        );
        input.agent_id = actor.agent_id.clone();
        self.activity.record(tx, input, Default::default()).await?;
        Ok(())
    }

    /// Grants or changes a role without the manage check (project creation, invites), inside the caller's
    /// transaction. Same-role writes are no-ops.
    pub async fn add_member_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        user_id: &str,
        role: ProjectMemberRole,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let project = project_row(tx.conn(), project_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Project", project_id, None))?;
        let user = awm_db::repo::users::by_id(tx.conn(), user_id)
            .await?
            .ok_or_else(|| AwmError::not_found("User", user_id, None))?;
        if user.deactivated_at.is_some() {
            return Err(AwmError::InvalidInput("User is deactivated".into()));
        }
        if role == ProjectMemberRole::Owner && user.role == "viewer" {
            return Err(AwmError::InvalidInput(
                "A viewer cannot own a project (viewers are read-only)".into(),
            ));
        }
        let cur = repo::member(tx.conn(), project_id, user_id).await?;
        let role_s = enum_str!(role);
        if cur.as_ref().is_some_and(|c| c.role == role_s) {
            return Ok(());
        }
        let ts = now();
        match cur {
            None => {
                repo::insert_member(
                    tx.conn(),
                    &ProjectMembersRow {
                        project_id: project_id.into(),
                        user_id: user_id.into(),
                        role: role_s.clone(),
                        created_at: ts.clone(),
                        updated_at: ts,
                    },
                )
                .await?;
                self.record(
                    tx,
                    project_id,
                    actor,
                    "project.member_added",
                    json!({ "userId": user_id, "userName": user.name, "role": role_s }),
                )
                .await?;
            }
            Some(cur) => {
                if cur.role == "owner" {
                    Self::guard_last_owner(tx.conn(), project_id, project.visibility, user_id)
                        .await?;
                }
                repo::set_member_role(tx.conn(), project_id, user_id, &role_s, &ts).await?;
                self.record(
                    tx,
                    project_id,
                    actor,
                    "project.member_role_changed",
                    json!({ "userId": user_id, "userName": user.name, "from": cur.role, "to": role_s }),
                )
                .await?;
            }
        }
        tx.emit(ServerEvent::new(
            ServerEventType::ProjectChanged,
            project_id,
        ));
        Ok(())
    }

    /// `add_member_in` in its own transaction.
    pub async fn add_member(
        &self,
        project_id: &str,
        user_id: &str,
        role: ProjectMemberRole,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let (this, pid, uid, actor) = (
            self.clone(),
            project_id.to_string(),
            user_id.to_string(),
            actor.clone(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move { this.add_member_in(tx, &pid, &uid, role, &actor).await })
            })
            .await
    }

    /// `PUT /api/projects/:id/members/:userId`: manage check, then `add_member`.
    pub async fn set_member(
        &self,
        project_id: &str,
        user_id: &str,
        role: ProjectMemberRole,
        actor: &Actor,
    ) -> Result<ProjectAccess, AwmError> {
        let (this, pid, uid, actor) = (
            self.clone(),
            project_id.to_string(),
            user_id.to_string(),
            actor.clone(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    this.assert_manage(tx.conn(), &pid, None).await?;
                    this.add_member_in(tx, &pid, &uid, role, &actor).await?;
                    this.get(tx.conn(), &pid, None).await
                })
            })
            .await
    }

    pub async fn remove_member(
        &self,
        project_id: &str,
        user_id: &str,
        actor: &Actor,
    ) -> Result<ProjectAccess, AwmError> {
        let (this, pid, uid, actor) = (
            self.clone(),
            project_id.to_string(),
            user_id.to_string(),
            actor.clone(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    this.assert_manage(tx.conn(), &pid, None).await?;
                    let project = project_row(tx.conn(), &pid)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Project", &pid, None))?;
                    let cur = repo::member(tx.conn(), &pid, &uid)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Project member", &uid, None))?;
                    if cur.role == "owner" {
                        Self::guard_last_owner(tx.conn(), &pid, project.visibility, &uid).await?;
                    }
                    let user_name = awm_db::repo::users::by_id(tx.conn(), &uid)
                        .await?
                        .map_or_else(|| uid.clone(), |u| u.name);
                    repo::delete_member(tx.conn(), &pid, &uid).await?;
                    this.record(
                        tx,
                        &pid,
                        &actor,
                        "project.member_removed",
                        json!({ "userId": uid, "userName": user_name, "role": cur.role }),
                    )
                    .await?;
                    tx.emit(ServerEvent::new(ServerEventType::ProjectChanged, &pid));
                    this.get(tx.conn(), &pid, None).await
                })
            })
            .await
    }

    /// The creator of a project becomes its owner when the request has a named user that exists (a viewer becomes a
    /// member: viewers cannot own). Anonymous creation adds no row. Runs in the caller's transaction.
    pub async fn add_creator(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let Some(user) = current_user() else {
            return Ok(());
        };
        let Some(row) = awm_db::repo::users::by_id(tx.conn(), &user.id).await? else {
            return Ok(());
        };
        if row.deactivated_at.is_some() {
            return Ok(());
        }
        let role = if row.role == "viewer" {
            ProjectMemberRole::Member
        } else {
            ProjectMemberRole::Owner
        };
        self.add_member_in(tx, project_id, &user.id, role, actor)
            .await
    }

    /// `GET /api/users/memberships`: every membership row of a project the principal sees.
    pub async fn memberships(
        &self,
        conn: &mut SqliteConnection,
        principal: Option<&Principal>,
    ) -> Result<Vec<UserMembership>, AwmError> {
        let mut rows = Vec::new();
        for (user_id, project_id, project_name, role) in repo::memberships(conn).await? {
            rows.push(UserMembership {
                user_id,
                project_id,
                project_name,
                role: parse_enum!(ProjectMemberRole, "member role", role)?,
            });
        }
        rows.sort_by(|a, b| base_cmp(&a.project_name, &b.project_name));
        self.filter_visible(conn, rows, |r| r.project_id.as_str(), principal)
            .await
    }
}

#[cfg(test)]
mod tests;
