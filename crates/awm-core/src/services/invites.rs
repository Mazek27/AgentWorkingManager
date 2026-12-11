//! Invite links (`services/invites.ts`, CONTRACT "Invites"): single-use, expiring ([`INVITE_TTL_MS`]) links that create
//! a user with the invite's role and project memberships. Only the sha256 of the token is stored, so the link is
//! returned once (`create` / `resend`). Status is derived at read: accepted (usedAt) > revoked > expired > pending; an
//! invite whose creator was deactivated (or, for an admin invite, is no longer an admin) counts as expired. Users are
//! global, so only invites scoped to projects write activity (one row per project). SQL lives in
//! `awm_db::repo::invites`.

use super::access::{AccessService, Principal};
use super::activity::{ActivityService, RecordActivityInput};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::mail::{EnqueueMessageInput, MailService, MailServiceConfig};
use super::request_user::{RequestUser, current_user, run_as_user};
use super::users::{IssuedToken, hash_token, login_path, new_token};
use crate::errors::AwmError;
use crate::util::{iso, new_id};
use awm_db::BoxFut;
use awm_db::repo::invites as repo;
use awm_db::repo::users as users_repo;
use awm_db::rows::{InvitesRow, UsersRow};
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::ActivityType;
use awm_shared::model_d::{
    CreateInviteInput, INVITE_TTL_MS, IdName, Invite, InvitePreview, InvitePreviewProject,
    InviteStatus, ProjectMemberRole, User, UserRole,
};
use chrono::{DateTime, Duration, Utc};
use serde_json::{Map, Value, json};
use std::sync::Arc;

type Tx = awm_db::Tx<awm_shared::model_d::ServerEvent>;

/// `create` / `resend`: the invite plus its new token (shown once) and the link path. REST adds `emailed` via
/// [`InvitesService::deliver`].
#[derive(Debug, Clone, PartialEq)]
pub struct IssuedInvite {
    pub invite: Invite,
    pub token: String,
    pub link_path: String,
}

/// What `deliver` reports: whether the link was queued for e-mail and, if queuing failed, why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteDelivery {
    pub emailed: bool,
    pub email_error: Option<String>,
}

/// A mail as `deliver` builds it (Node `mail.enqueueMessage` input).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailMessage {
    pub to: String,
    pub subject: String,
    pub text: String,
    pub html: String,
}

/// Queues one mail; `Err(message)` is reported as `emailError`. The default is [`mail_service_sender`]
/// (`MailService::enqueue_message`); tests inject a fake through [`InvitesConfig::mail`].
pub type MailSender = Arc<dyn Fn(MailMessage) -> BoxFut<'static, Result<(), String>> + Send + Sync>;

/// The sender backed by the mail outbox (Node `mail.enqueueMessage`): an invalid address answers
/// `Invalid email address: ...` as `emailError`.
pub fn mail_service_sender(mail: Arc<MailService>) -> MailSender {
    Arc::new(move |m| {
        let mail = mail.clone();
        Box::pin(async move {
            mail.enqueue_message(&EnqueueMessageInput {
                to: m.to,
                subject: m.subject,
                text: m.text,
                html: m.html,
                ..Default::default()
            })
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
        })
    })
}

/// Settings of the invites service (Node `opts`); tests inject a clock for the expiry.
#[derive(Clone)]
pub struct InvitesConfig {
    pub now: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    /// SMTP is configured: only then `deliver` queues a mail.
    pub mail_enabled: bool,
    /// The board's public base URL (`AWM_PUBLIC_URL` / the listening URL); `deliver` falls back to its `origin`.
    pub public_url: Option<Arc<dyn Fn() -> Option<String> + Send + Sync>>,
    /// Overrides the mail hook (tests); default: the mail outbox ([`mail_service_sender`]).
    pub mail: Option<MailSender>,
}

impl Default for InvitesConfig {
    fn default() -> Self {
        Self {
            now: Arc::new(Utc::now),
            mail_enabled: false,
            public_url: None,
            mail: None,
        }
    }
}

/// The web page that accepts an invite: `/invite/<token>` (prefix it with the board's origin).
pub fn invite_link_path(token: &str) -> String {
    format!("/invite/{token}")
}

/// 409 text of an invite that cannot be accepted (CONTRACT "Invites"); `None` for a pending one.
pub fn invite_conflict(status: InviteStatus) -> Option<&'static str> {
    match status {
        InviteStatus::Pending => None,
        InviteStatus::Expired => Some("This invite has expired"),
        InviteStatus::Accepted => Some("This invite was already used"),
        InviteStatus::Revoked => Some("This invite was revoked"),
    }
}

fn conflict(status: InviteStatus) -> AwmError {
    AwmError::Conflict(invite_conflict(status).unwrap_or_default().into())
}

pub const INVITE_FORBIDDEN: &str = "Forbidden: only an admin or a project owner can invite";
pub const INVITE_ADMIN_FORBIDDEN: &str = "Forbidden: only an admin can invite admins";
pub const INVITE_NEEDS_PROJECT: &str =
    "Forbidden: a project owner must invite into at least one project they own";

/// Node `escapeHtml` (`mail/templates.ts`).
fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

fn is_admin(p: &Principal) -> bool {
    p.as_ref().is_none_or(|u| u.role == UserRole::Admin)
}

fn who(principal: Option<&Principal>) -> Principal {
    match principal {
        Some(p) => p.clone(),
        None => current_user(),
    }
}

fn role_str(role: UserRole) -> String {
    serde_json::to_value(role)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn parse_role(s: &str) -> Result<UserRole, AwmError> {
    serde_json::from_value(Value::String(s.to_string()))
        .map_err(|e| AwmError::Internal(format!("bad user role {s:?}: {e}")))
}

fn project_ids_of(row: &InvitesRow) -> Result<Vec<String>, AwmError> {
    serde_json::from_str(&row.project_ids)
        .map_err(|e| AwmError::Internal(format!("invite {}: bad project_ids: {e}", row.id)))
}

/// Still-existing projects of `ids` with their names, in the invite's order.
async fn existing_projects(
    conn: &mut SqliteConnection,
    ids: &[String],
) -> Result<Vec<IdName>, AwmError> {
    let mut out = Vec::new();
    for id in ids {
        if let Some(name) = repo::project_name(conn, id).await? {
            out.push(IdName {
                id: id.clone(),
                name,
            });
        }
    }
    Ok(out)
}

/// The creator can no longer grant this invite: deactivated / deleted, or an admin invite from a non-admin.
async fn creator_lapsed(conn: &mut SqliteConnection, row: &InvitesRow) -> Result<bool, AwmError> {
    let Some(created_by) = &row.created_by else {
        return Ok(false);
    };
    Ok(match users_repo::by_id(conn, created_by).await? {
        None => true,
        Some(c) if c.deactivated_at.is_some() => true,
        Some(c) => row.role == "admin" && c.role != "admin",
    })
}

async fn status_of(
    conn: &mut SqliteConnection,
    row: &InvitesRow,
    t: DateTime<Utc>,
) -> Result<InviteStatus, AwmError> {
    Ok(if row.used_at.is_some() {
        InviteStatus::Accepted
    } else if row.revoked_at.is_some() {
        InviteStatus::Revoked
    } else if DateTime::parse_from_rfc3339(&row.expires_at)
        .is_ok_and(|e| e.timestamp_millis() <= t.timestamp_millis())
        || creator_lapsed(conn, row).await?
    {
        InviteStatus::Expired
    } else {
        InviteStatus::Pending
    })
}

async fn to_invite(
    conn: &mut SqliteConnection,
    row: &InvitesRow,
    t: DateTime<Utc>,
) -> Result<Invite, AwmError> {
    let project_ids = project_ids_of(row)?;
    let created_by = match &row.created_by {
        Some(id) => {
            let name = users_repo::by_id(conn, id).await?.map(|u| u.name);
            Some(IdName {
                id: id.clone(),
                name: name.unwrap_or_else(|| id.clone()),
            })
        }
        None => None,
    };
    let used_by_name = match &row.used_by_user_id {
        Some(id) => users_repo::by_id(conn, id).await?.map(|u| u.name),
        None => None,
    };
    Ok(Invite {
        id: row.id.clone(),
        role: parse_role(&row.role)?,
        projects: existing_projects(conn, &project_ids).await?,
        project_ids,
        email: row.email.clone(),
        created_by,
        created_at: row.created_at.clone(),
        expires_at: row.expires_at.clone(),
        used_at: row.used_at.clone(),
        used_by_user_id: row.used_by_user_id.clone(),
        used_by_name,
        revoked_at: row.revoked_at.clone(),
        status: status_of(conn, row, t).await?,
    })
}

/// Owner of at least one project (within the principal's project scope, if any).
async fn owns_any_project(conn: &mut SqliteConnection, p: &RequestUser) -> Result<bool, AwmError> {
    Ok(repo::owned_project_ids(conn, &p.id)
        .await?
        .iter()
        .any(|id| {
            p.project_scope
                .as_ref()
                .is_none_or(|s| s.iter().any(|x| x == id))
        }))
}

async fn can_invite_in(conn: &mut SqliteConnection, p: &Principal) -> Result<bool, AwmError> {
    match p {
        None => Ok(true),
        Some(u) if u.role == UserRole::Admin => Ok(true),
        Some(u) if u.role == UserRole::Viewer => Ok(false),
        Some(u) => owns_any_project(conn, u).await,
    }
}

#[derive(Clone)]
pub struct InvitesService {
    ctx: ServiceContext,
    access: Arc<AccessService>,
    activity: Arc<ActivityService>,
    cfg: Arc<InvitesConfig>,
    mail: MailSender,
    /// SMTP is configured (`InvitesConfig::mail_enabled` or `MailServiceConfig::enabled`).
    mail_enabled: bool,
}

impl Service for InvitesService {
    fn build(svc: &Services) -> Self {
        let cfg = svc.config::<InvitesConfig>();
        Self {
            mail: cfg
                .mail
                .clone()
                .unwrap_or_else(|| mail_service_sender(svc.get::<MailService>())),
            mail_enabled: cfg.mail_enabled || svc.config::<MailServiceConfig>().enabled,
            ctx: svc.ctx().clone(),
            access: svc.get::<AccessService>(),
            activity: svc.get::<ActivityService>(),
            cfg,
        }
    }
}

impl InvitesService {
    fn clock(&self) -> DateTime<Utc> {
        (self.cfg.now)()
    }

    /// Unknown token: the message never echoes the token.
    async fn must_by_token(
        conn: &mut SqliteConnection,
        token: &str,
    ) -> Result<InvitesRow, AwmError> {
        repo::by_token_hash(conn, &hash_token(token))
            .await?
            .ok_or_else(|| AwmError::not_found("Invite", "unknown or replaced link", None))
    }

    /// Admin / anonymous: any role, any (existing, visible) projects, may be unscoped. Anyone else: role member or
    /// viewer only, at least one project, every project managed by them (`access.assert_manage`: hidden or unknown
    /// -> 404, not an owner -> 403).
    async fn assert_may_invite(
        &self,
        conn: &mut SqliteConnection,
        p: &Principal,
        role: UserRole,
        project_ids: &[String],
    ) -> Result<(), AwmError> {
        if !is_admin(p) && !can_invite_in(conn, p).await? {
            return Err(AwmError::Forbidden(INVITE_FORBIDDEN.into()));
        }
        for pid in project_ids {
            self.access.assert_manage(conn, pid, Some(p)).await?;
        }
        if is_admin(p) {
            return Ok(());
        }
        if role == UserRole::Admin {
            return Err(AwmError::Forbidden(INVITE_ADMIN_FORBIDDEN.into()));
        }
        if project_ids.is_empty() {
            return Err(AwmError::Forbidden(INVITE_NEEDS_PROJECT.into()));
        }
        Ok(())
    }

    /// resend / revoke / get: admin / anonymous any invite; an inviter only their own (others' answer 404 like
    /// unknown ids).
    async fn must_manageable(
        conn: &mut SqliteConnection,
        id: &str,
        p: &Principal,
    ) -> Result<InvitesRow, AwmError> {
        if !is_admin(p) && !can_invite_in(conn, p).await? {
            return Err(AwmError::Forbidden(INVITE_FORBIDDEN.into()));
        }
        match repo::by_id(conn, id).await? {
            Some(row)
                if is_admin(p)
                    || p.as_ref()
                        .is_some_and(|u| row.created_by.as_ref() == Some(&u.id)) =>
            {
                Ok(row)
            }
            _ => Err(AwmError::not_found("Invite", id, None)),
        }
    }

    async fn record_invited(
        &self,
        tx: &mut Tx,
        row: &InvitesRow,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let ids = project_ids_of(row)?;
        for p in existing_projects(tx.conn(), &ids).await? {
            let mut payload = Map::new();
            payload.insert("inviteId".into(), json!(row.id));
            payload.insert("role".into(), json!(row.role));
            payload.insert("email".into(), json!(row.email));
            let mut input = RecordActivityInput::new(p.id, ActivityType::UserInvited, payload);
            input.agent_id = actor.agent_id.clone();
            self.activity.record(tx, input, Default::default()).await?;
        }
        Ok(())
    }

    /// Whether the principal may create invites (`AuthMe.canInvite`): anonymous, an admin or an owner of any project.
    pub async fn can_invite(&self, principal: Option<&Principal>) -> Result<bool, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        can_invite_in(&mut conn, &who(principal)).await
    }

    /// The derived status of `row` at `t` (default now).
    pub async fn status_of(
        &self,
        conn: &mut SqliteConnection,
        row: &InvitesRow,
        t: Option<DateTime<Utc>>,
    ) -> Result<InviteStatus, AwmError> {
        status_of(conn, row, t.unwrap_or_else(|| self.clock())).await
    }

    /// E-mails a fresh link (create / resend) when the invite has an address and SMTP is on. A failure to queue keeps
    /// the invite and is returned as `email_error`. Neither the token nor the link is logged or put into activity
    /// (only the outbox row stores the body).
    pub async fn deliver(&self, issued: &IssuedInvite, origin: Option<&str>) -> InviteDelivery {
        let no = InviteDelivery {
            emailed: false,
            email_error: None,
        };
        let invite = &issued.invite;
        let (Some(email), true) = (&invite.email, self.mail_enabled) else {
            return no;
        };
        let public = self
            .cfg
            .public_url
            .as_ref()
            .and_then(|f| f())
            .filter(|s| !s.is_empty());
        let base = public
            .or_else(|| origin.map(str::to_string))
            .unwrap_or_default();
        let link = format!("{}{}", base.trim_end_matches('/'), issued.link_path);
        let inviter = invite.created_by.as_ref().map(|c| c.name.as_str());
        let expires = invite.expires_at.chars().take(10).collect::<String>();
        let project_names: Vec<&str> = invite.projects.iter().map(|p| p.name.as_str()).collect();
        let role = role_str(invite.role);
        let headline = match inviter {
            Some(i) => format!("{i} invited you to AWM."),
            None => "You have been invited to AWM.".to_string(),
        };
        let mut lines = vec![headline.clone(), format!("Role: {role}")];
        if !project_names.is_empty() {
            lines.push(format!("Projects: {}", project_names.join(", ")));
        }
        lines.push(String::new());
        lines.push(format!(
            "Open this link to join (it works once and expires on {expires}):"
        ));
        lines.push(link.clone());
        let html = format!(
            "<p>{}</p><p>Role: {}{}</p><p><a href=\"{}\">Accept the invite</a><br><small>It works once and expires on {}.</small></p>",
            escape_html(&headline),
            escape_html(&role),
            if project_names.is_empty() {
                String::new()
            } else {
                format!("<br>Projects: {}", escape_html(&project_names.join(", ")))
            },
            escape_html(&link),
            escape_html(&expires),
        );
        let msg = MailMessage {
            to: email.clone(),
            subject: format!("{} invited you to AWM", inviter.unwrap_or("Someone")),
            text: lines.join("\n"),
            html,
        };
        match (self.mail)(msg).await {
            Ok(()) => InviteDelivery {
                emailed: true,
                email_error: None,
            },
            Err(e) => InviteDelivery {
                emailed: false,
                email_error: Some(e),
            },
        }
    }

    /// Creates an invite (CONTRACT "Invites"); the token is returned only here and by `resend`.
    pub async fn create(
        &self,
        input: CreateInviteInput,
        actor: &Actor,
    ) -> Result<IssuedInvite, AwmError> {
        let p = who(None);
        let role = input.role;
        let mut project_ids: Vec<String> = Vec::new();
        for id in input.project_ids {
            if !project_ids.contains(&id) {
                project_ids.push(id);
            }
        }
        let email = input
            .email
            .map(|e| e.trim().to_string())
            .filter(|e| !e.is_empty());
        let token = new_token();
        let (this, actor, t) = (self.clone(), actor.clone(), self.clock());
        let hash = hash_token(&token);
        let invite = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    this.assert_may_invite(tx.conn(), &p, role, &project_ids)
                        .await?;
                    let row = repo::insert(
                        tx.conn(),
                        &InvitesRow {
                            id: new_id(),
                            token_hash: hash,
                            role: role_str(role),
                            project_ids: serde_json::to_string(&project_ids)
                                .map_err(|e| AwmError::Internal(e.to_string()))?,
                            email,
                            created_by: p.as_ref().map(|u| u.id.clone()),
                            created_at: iso(t),
                            expires_at: iso(t + Duration::milliseconds(INVITE_TTL_MS as i64)),
                            used_at: None,
                            used_by_user_id: None,
                            revoked_at: None,
                        },
                    )
                    .await?;
                    this.record_invited(tx, &row, &actor).await?;
                    to_invite(tx.conn(), &row, t).await
                })
            })
            .await?;
        Ok(IssuedInvite {
            invite,
            link_path: invite_link_path(&token),
            token,
        })
    }

    /// Newest first: admin / anonymous every invite, anyone else the ones they created.
    pub async fn list(&self, principal: Option<&Principal>) -> Result<Vec<Invite>, AwmError> {
        let p = who(principal);
        let mut conn = self.ctx.db.pool().acquire().await?;
        if !is_admin(&p) && !can_invite_in(&mut conn, &p).await? {
            return Err(AwmError::Forbidden(INVITE_FORBIDDEN.into()));
        }
        let rows = match &p {
            Some(u) if u.role != UserRole::Admin => repo::list_by_creator(&mut conn, &u.id).await?,
            _ => repo::list_all(&mut conn).await?,
        };
        let t = self.clock();
        let mut out = Vec::new();
        for r in &rows {
            out.push(to_invite(&mut conn, r, t).await?);
        }
        Ok(out)
    }

    /// One invite by id, same visibility as `list`.
    pub async fn get(&self, id: &str, principal: Option<&Principal>) -> Result<Invite, AwmError> {
        let p = who(principal);
        let mut conn = self.ctx.db.pool().acquire().await?;
        let row = Self::must_manageable(&mut conn, id, &p).await?;
        to_invite(&mut conn, &row, self.clock()).await
    }

    /// Public: what the invitee sees before accepting, for every status. NotFound for an unknown token.
    pub async fn preview(&self, token: &str) -> Result<InvitePreview, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        let row = Self::must_by_token(&mut conn, token).await?;
        let invited_by = match &row.created_by {
            Some(id) => users_repo::by_id(&mut conn, id).await?.map(|u| u.name),
            None => None,
        };
        let ids = project_ids_of(&row)?;
        Ok(InvitePreview {
            status: status_of(&mut conn, &row, self.clock()).await?,
            role: parse_role(&row.role)?,
            invited_by,
            expires_at: row.expires_at.clone(),
            projects: existing_projects(&mut conn, &ids)
                .await?
                .into_iter()
                .map(|p| InvitePreviewProject { name: p.name })
                .collect(),
            email: row.email.clone(),
        })
    }

    /// Public: creates the user (invite role), adds it as `member` of every still-existing project and marks the
    /// invite used, all in one transaction. Not pending -> Conflict; a taken name -> Conflict and the invite stays
    /// usable. The conditional UPDATE makes a concurrent second accept fail.
    pub async fn accept(&self, token: &str, name: &str) -> Result<IssuedToken, AwmError> {
        let (this, token, name, t) = (
            self.clone(),
            token.to_string(),
            name.trim().to_string(),
            self.clock(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let row = Self::must_by_token(tx.conn(), &token).await?;
                    let status = status_of(tx.conn(), &row, t).await?;
                    if status != InviteStatus::Pending {
                        return Err(conflict(status));
                    }
                    // `users.create` inside this transaction (the users service has no in-transaction variant).
                    if let Some(other) = users_repo::by_name(tx.conn(), &name).await? {
                        return Err(AwmError::Conflict(format!(
                            "A user named \"{}\" already exists",
                            other.name
                        )));
                    }
                    let secret = new_token();
                    let user_row = users_repo::insert(
                        tx.conn(),
                        &UsersRow {
                            id: new_id(),
                            name,
                            token_hash: hash_token(&secret),
                            role: row.role.clone(),
                            is_bootstrap: false,
                            created_at: crate::util::now(),
                            last_seen_at: None,
                            deactivated_at: None,
                            email: None,
                        },
                    )
                    .await?;
                    let role = parse_role(&user_row.role)?;
                    let changed =
                        repo::mark_used(tx.conn(), &row.id, &iso(t), &user_row.id).await?;
                    if changed == 0 {
                        return Err(conflict(InviteStatus::Accepted));
                    }
                    let new_user = RequestUser {
                        id: user_row.id.clone(),
                        name: user_row.name.clone(),
                        role,
                        project_scope: None,
                    };
                    // Attributed to the new user, not to the anonymous request.
                    let ids = project_ids_of(&row)?;
                    let (uid, uname, invite_id) =
                        (new_user.id.clone(), new_user.name.clone(), row.id.clone());
                    run_as_user(Some(new_user), async {
                        for p in existing_projects(tx.conn(), &ids).await? {
                            this.access
                                .add_member_in(
                                    tx,
                                    &p.id,
                                    &uid,
                                    ProjectMemberRole::Member,
                                    &Actor::default(),
                                )
                                .await?;
                            let mut payload = Map::new();
                            payload.insert("inviteId".into(), json!(invite_id));
                            payload.insert("userId".into(), json!(uid));
                            payload.insert("userName".into(), json!(uname));
                            this.activity
                                .record(
                                    tx,
                                    RecordActivityInput::new(
                                        p.id,
                                        ActivityType::InviteAccepted,
                                        payload,
                                    ),
                                    Default::default(),
                                )
                                .await?;
                        }
                        Ok::<(), AwmError>(())
                    })
                    .await?;
                    Ok(IssuedToken {
                        user: User {
                            id: user_row.id,
                            name: user_row.name,
                            role,
                            is_bootstrap: user_row.is_bootstrap,
                            created_at: user_row.created_at,
                            last_seen_at: user_row.last_seen_at,
                            deactivated_at: user_row.deactivated_at,
                            email: user_row.email,
                        },
                        login_path: login_path(&secret),
                        token: secret,
                    })
                })
            })
            .await
    }

    /// New link (the old one stops working) and a new expiry; pending or expired invites only. When the creator has
    /// lapsed (deactivated / no longer admin), the resender becomes the inviter so the new link works.
    pub async fn resend(&self, id: &str, actor: &Actor) -> Result<IssuedInvite, AwmError> {
        let p = who(None);
        let token = new_token();
        let hash = hash_token(&token);
        let (this, id, actor, t) = (self.clone(), id.to_string(), actor.clone(), self.clock());
        let invite = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let row = Self::must_manageable(tx.conn(), &id, &p).await?;
                    let status = status_of(tx.conn(), &row, t).await?;
                    if matches!(status, InviteStatus::Accepted | InviteStatus::Revoked) {
                        return Err(conflict(status));
                    }
                    if !is_admin(&p) {
                        let ids = project_ids_of(&row)?;
                        let existing: Vec<String> = existing_projects(tx.conn(), &ids)
                            .await?
                            .into_iter()
                            .map(|x| x.id)
                            .collect();
                        this.assert_may_invite(tx.conn(), &p, parse_role(&row.role)?, &existing)
                            .await?;
                    }
                    // A lapsed creator would keep the new link dead: whoever resends it becomes its inviter.
                    let lapsed = creator_lapsed(tx.conn(), &row).await?;
                    let new_creator = lapsed.then(|| p.as_ref().map(|u| u.id.as_str()));
                    let next = repo::rotate(
                        tx.conn(),
                        &id,
                        &hash,
                        &iso(t + Duration::milliseconds(INVITE_TTL_MS as i64)),
                        new_creator,
                    )
                    .await?;
                    this.record_invited(tx, &next, &actor).await?;
                    to_invite(tx.conn(), &next, t).await
                })
            })
            .await?;
        Ok(IssuedInvite {
            invite,
            link_path: invite_link_path(&token),
            token,
        })
    }

    /// Kills a pending invite.
    pub async fn revoke(&self, id: &str) -> Result<Invite, AwmError> {
        let p = who(None);
        let (id, t) = (id.to_string(), self.clock());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let row = Self::must_manageable(tx.conn(), &id, &p).await?;
                    let status = status_of(tx.conn(), &row, t).await?;
                    if status != InviteStatus::Pending {
                        return Err(conflict(status));
                    }
                    let next = repo::revoke(tx.conn(), &id, &iso(t)).await?;
                    to_invite(tx.conn(), &next, t).await
                })
            })
            .await
    }
}

#[cfg(test)]
mod tests;
