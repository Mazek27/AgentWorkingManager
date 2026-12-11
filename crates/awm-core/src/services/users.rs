//! Named users (`services/users.ts`, CONTRACT "Users"): the humans behind the UI. Global (not per project), so no
//! activity rows and no bus events; the UI refetches after its own writes. Tokens are stored as sha256 hex only and
//! returned once when issued. SQL lives in `awm_db::repo::users`.

use super::container::{Service, Services};
use super::context::ServiceContext;
use super::request_user::RequestUser;
use crate::errors::AwmError;
use crate::util::{iso, new_id, now};
use awm_db::repo::users as repo;
use awm_db::rows::UsersRow;
use awm_shared::model_d::{CreateUserInput, UpdateUserInput, User, UserRole, UserTokenResult};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Duration, Utc};
use sha2::{Digest, Sha256};
use std::fmt::Write;
use std::sync::{Arc, Mutex};

/// `lastSeenAt` is written at most this often per user (every authenticated request would otherwise write).
pub const USER_SEEN_THROTTLE_MS: i64 = 60_000;

/// Name of the bootstrap user (the server token) unless taken.
pub const BOOTSTRAP_USER_NAME: &str = "admin";

/// A user with a freshly issued token (`IssuedToken`): the token is shown once.
pub type IssuedToken = UserTokenResult;

/// sha256 hex of the utf-8 token: the only form a user (device, invite) token is stored in.
pub fn hash_token(token: &str) -> String {
    let mut out = String::with_capacity(64);
    for b in Sha256::digest(token.as_bytes()) {
        let _ = write!(out, "{b:02x}");
    }
    out
}

/// A new secret token: 32 OS-random bytes, base64url without padding (43 characters), as Node
/// `randomBytes(32).toString('base64url')`. User, invite and device tokens use it.
pub fn new_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("the OS random source failed");
    URL_SAFE_NO_PAD.encode(bytes)
}

/// JS `encodeURIComponent`.
fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

/// The login path of a token: the web UI logs in from `#token=` and scrubs it from the address bar.
pub fn login_path(token: &str) -> String {
    format!("/#token={}", encode_uri_component(token))
}

/// The user as `viewer` may see it (CONTRACT "Users"): `email` only for an admin, the anonymous local owner (`None`
/// viewer) or the user itself, else `None`. Node defaults `viewer` to `currentUser()`: pass
/// `current_user().as_ref()`.
pub fn mask_user(user: User, viewer: Option<&RequestUser>) -> User {
    match viewer {
        Some(v) if user.email.is_some() && v.role != UserRole::Admin && v.id != user.id => User {
            email: None,
            ..user
        },
        _ => user,
    }
}

/// `mask_user` for an [`IssuedToken`] (the user inside it).
pub fn mask_issued(issued: IssuedToken, viewer: Option<&RequestUser>) -> IssuedToken {
    IssuedToken {
        user: mask_user(issued.user, viewer),
        ..issued
    }
}

fn role_str(role: UserRole) -> String {
    serde_json::to_value(role)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn to_user(row: UsersRow) -> Result<User, AwmError> {
    let role = serde_json::from_value(row.role.clone().into())
        .map_err(|e| AwmError::Internal(format!("user {}: bad role: {e}", row.id)))?;
    Ok(User {
        id: row.id,
        name: row.name,
        role,
        is_bootstrap: row.is_bootstrap,
        created_at: row.created_at,
        last_seen_at: row.last_seen_at,
        deactivated_at: row.deactivated_at,
        email: row.email,
    })
}

fn to_request_user(row: &UsersRow) -> Result<RequestUser, AwmError> {
    let user = to_user(row.clone())?;
    Ok(RequestUser {
        id: user.id,
        name: user.name,
        role: user.role,
        project_scope: None,
    })
}

/// Settings of the users service; tests inject a clock (Node `opts.now`) for the `lastSeenAt` throttle.
#[derive(Clone)]
pub struct UsersConfig {
    pub now: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
}

impl Default for UsersConfig {
    fn default() -> Self {
        Self {
            now: Arc::new(Utc::now),
        }
    }
}

type Listener = Arc<dyn Fn(&str) + Send + Sync>;
type Listeners = Arc<Mutex<Vec<(u64, Listener)>>>;

#[derive(Clone)]
pub struct UsersService {
    ctx: ServiceContext,
    clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    listeners: Listeners,
    next_listener: Arc<Mutex<u64>>,
}

impl Service for UsersService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            clock: svc.config::<UsersConfig>().now.clone(),
            listeners: Arc::default(),
            next_listener: Arc::default(),
        }
    }
}

type Tx = awm_db::Tx<awm_shared::model_d::ServerEvent>;

/// Notifies the `on_change` listeners once the surrounding transaction commits (dropped on rollback).
fn changed(tx: &mut Tx, listeners: &Listeners, user_id: &str) {
    let (listeners, id) = (listeners.clone(), user_id.to_string());
    tx.after_commit(move || {
        let snapshot: Vec<Listener> = listeners
            .lock()
            .unwrap()
            .iter()
            .map(|(_, f)| f.clone())
            .collect();
        for f in snapshot {
            f(&id);
        }
    });
}

async fn must_row(tx: &mut Tx, id: &str) -> Result<UsersRow, AwmError> {
    repo::by_id(tx.conn(), id)
        .await?
        .ok_or_else(|| AwmError::not_found("User", id, None))
}

async fn assert_name_free(
    tx: &mut Tx,
    name: &str,
    except_id: Option<&str>,
) -> Result<(), AwmError> {
    match repo::by_name(tx.conn(), name.trim()).await? {
        Some(other) if Some(other.id.as_str()) != except_id => Err(AwmError::Conflict(format!(
            "A user named \"{}\" already exists",
            other.name
        ))),
        _ => Ok(()),
    }
}

impl UsersService {
    /// Every user (deactivated ones too), by name.
    pub async fn list(&self) -> Result<Vec<User>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        repo::list(&mut conn)
            .await?
            .into_iter()
            .map(to_user)
            .collect()
    }

    pub async fn get(&self, id: &str) -> Result<Option<User>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        repo::by_id(&mut conn, id).await?.map(to_user).transpose()
    }

    pub async fn must_get(&self, id: &str) -> Result<User, AwmError> {
        self.get(id)
            .await?
            .ok_or_else(|| AwmError::not_found("User", id, None))
    }

    /// Names of the active users, sorted case-insensitively (register_agent `users`).
    pub async fn active_names(&self) -> Result<Vec<String>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        Ok(repo::active_names(&mut conn).await?)
    }

    /// Registers an in-process listener called with the user id after a committed change that can affect a session's
    /// access: `update` (rename, role, deactivate / reactivate, email), `issue_token`, `ensure_bootstrap`. The
    /// WebSocket hub uses it to re-check its open sockets at once. Returns the unsubscribe function. Changes made by
    /// another process on the same DB (the CLI, the other blue/green colour) are not seen here.
    pub fn on_change(
        &self,
        listener: impl Fn(&str) + Send + Sync + 'static,
    ) -> impl FnOnce() + Send + Sync + 'static {
        let id = {
            let mut n = self.next_listener.lock().unwrap();
            *n += 1;
            *n
        };
        self.listeners
            .lock()
            .unwrap()
            .push((id, Arc::new(listener)));
        let listeners = self.listeners.clone();
        move || listeners.lock().unwrap().retain(|(i, _)| *i != id)
    }

    /// The active user named `name` (case-insensitive); NotFound listing the valid names otherwise.
    pub async fn resolve_active(&self, name: &str) -> Result<User, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        match repo::by_name(&mut conn, name.trim()).await? {
            Some(r) if r.deactivated_at.is_none() => to_user(r),
            _ => {
                let names = repo::active_names(&mut conn).await?;
                let hint = if names.is_empty() {
                    "no named users on this board".to_string()
                } else {
                    format!("active users: {}", names.join(", "))
                };
                Err(AwmError::not_found("User", name, Some(&hint)))
            }
        }
    }

    /// Creates a user and issues its first token. Conflict when the name is taken.
    pub async fn create(&self, input: CreateUserInput) -> Result<IssuedToken, AwmError> {
        let token = new_token();
        let hash = hash_token(&token);
        let row = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let name = input.name.trim().to_string();
                    assert_name_free(tx, &name, None).await?;
                    let row = UsersRow {
                        id: new_id(),
                        name,
                        token_hash: hash,
                        role: role_str(input.role),
                        is_bootstrap: false,
                        created_at: now(),
                        last_seen_at: None,
                        deactivated_at: None,
                        email: input.email,
                    };
                    Ok(repo::insert(tx.conn(), &row).await?)
                })
            })
            .await?;
        Ok(IssuedToken {
            user: to_user(row)?,
            login_path: login_path(&token),
            token,
        })
    }

    /// Renames, changes the role, deactivates (`active: false`) or reactivates a user. The bootstrap user cannot be
    /// demoted or deactivated (it is the server token; change the token file instead), and the last active admin
    /// cannot lose the role or be deactivated.
    pub async fn update(&self, id: &str, input: UpdateUserInput) -> Result<User, AwmError> {
        let (listeners, id) = (self.listeners.clone(), id.to_string());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = must_row(tx, &id).await?;
                    let demote = input.role.is_some_and(|r| r != UserRole::Admin);
                    let deactivate = input.active == Some(false) && cur.deactivated_at.is_none();
                    if cur.is_bootstrap && (demote || deactivate) {
                        return Err(AwmError::Conflict(
                            "The bootstrap user (the server token) stays an active admin".into(),
                        ));
                    }
                    if cur.role == "admin"
                        && cur.deactivated_at.is_none()
                        && (demote || deactivate)
                        && repo::count_active_admins(tx.conn()).await? <= 1
                    {
                        return Err(AwmError::Conflict(
                            "At least one active admin must remain".into(),
                        ));
                    }
                    if let Some(name) = &input.name {
                        assert_name_free(tx, name, Some(&id)).await?;
                    }
                    // Node builds a patch object; an empty one returns the row untouched (and notifies nobody).
                    let mut next = cur.clone();
                    let mut patched = false;
                    if let Some(name) = &input.name {
                        next.name = name.trim().to_string();
                        patched = true;
                    }
                    if let Some(role) = input.role {
                        next.role = role_str(role);
                        patched = true;
                    }
                    if let Some(email) = input.email {
                        next.email = email;
                        patched = true;
                    }
                    if deactivate {
                        next.deactivated_at = Some(now());
                        patched = true;
                    }
                    if input.active == Some(true) {
                        next.deactivated_at = None;
                        patched = true;
                    }
                    if !patched {
                        return to_user(cur);
                    }
                    changed(tx, &listeners, &id);
                    to_user(repo::update_profile(tx.conn(), &next).await?)
                })
            })
            .await
    }

    /// Sets (or, with `None`, clears) the user's email address; `email` is already normalised by `EmailSchema`.
    pub async fn set_email(&self, id: &str, email: Option<String>) -> Result<User, AwmError> {
        self.update(
            id,
            UpdateUserInput {
                name: None,
                role: None,
                active: None,
                email: Some(email),
            },
        )
        .await
    }

    /// Issues a new token (a new login link); the old one stops working. Not for the bootstrap user.
    pub async fn issue_token(&self, id: &str) -> Result<IssuedToken, AwmError> {
        let token = new_token();
        let (listeners, id, hash) = (self.listeners.clone(), id.to_string(), hash_token(&token));
        let row = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = must_row(tx, &id).await?;
                    if cur.is_bootstrap {
                        return Err(AwmError::InvalidInput(
                            "The bootstrap user logs in with the server token (~/.awm/token)"
                                .into(),
                        ));
                    }
                    changed(tx, &listeners, &id);
                    Ok(repo::set_token_hash(tx.conn(), &id, &hash).await?)
                })
            })
            .await?;
        Ok(IssuedToken {
            user: to_user(row)?,
            login_path: login_path(&token),
            token,
        })
    }

    /// The active user holding `token`, else `None`. Touches `lastSeenAt` at most every [`USER_SEEN_THROTTLE_MS`] (a
    /// single conditional UPDATE, no read-modify-write).
    pub async fn authenticate(&self, token: &str) -> Result<Option<RequestUser>, AwmError> {
        let Some(user) = self.identify(token).await? else {
            return Ok(None);
        };
        let t = (self.clock)();
        let cutoff = iso(t - Duration::milliseconds(USER_SEEN_THROTTLE_MS));
        let mut conn = self.ctx.db.pool().acquire().await?;
        repo::touch_last_seen(&mut conn, &user.id, &iso(t), &cutoff).await?;
        Ok(Some(user))
    }

    /// The active user holding `token`, else `None`, without touching `lastSeenAt` (one indexed read): for re-checking
    /// a credential that is already in use, e.g. an open WebSocket's on every heartbeat.
    pub async fn identify(&self, token: &str) -> Result<Option<RequestUser>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        match repo::by_token_hash(&mut conn, &hash_token(token)).await? {
            Some(r) if r.deactivated_at.is_none() => Ok(Some(to_request_user(&r)?)),
            _ => Ok(None),
        }
    }

    /// True when at least one active user exists (login is possible even with authentication off).
    pub async fn has_active_users(&self) -> Result<bool, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        Ok(repo::has_active(&mut conn).await?)
    }

    /// Makes the server token the bootstrap admin's token (CONTRACT "Users": the existing `~/.awm/token` becomes the
    /// first admin). Idempotent, so both blue/green colours may run it: an existing bootstrap user only gets the hash
    /// (and is reactivated / promoted if needed); otherwise one is created as `admin` (`admin-2`, ... when taken). A
    /// plain user already holding this token is turned into the bootstrap user.
    pub async fn ensure_bootstrap(&self, token: &str) -> Result<User, AwmError> {
        let (listeners, hash) = (self.listeners.clone(), hash_token(token));
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let holder = repo::by_token_hash(tx.conn(), &hash).await?;
                    let boot = repo::bootstrap(tx.conn()).await?;
                    if let (Some(h), Some(b)) = (&holder, &boot)
                        && h.id != b.id
                    {
                        repo::clear_bootstrap(tx.conn(), &b.id).await?;
                    }
                    if let Some(target) = holder.or(boot) {
                        changed(tx, &listeners, &target.id);
                        return to_user(repo::make_bootstrap(tx.conn(), &target.id, &hash).await?);
                    }
                    let mut name = BOOTSTRAP_USER_NAME.to_string();
                    let mut i = 2;
                    while repo::by_name(tx.conn(), &name).await?.is_some() {
                        name = format!("{BOOTSTRAP_USER_NAME}-{i}");
                        i += 1;
                    }
                    let row = UsersRow {
                        id: new_id(),
                        name,
                        token_hash: hash,
                        role: role_str(UserRole::Admin),
                        is_bootstrap: true,
                        created_at: now(),
                        last_seen_at: None,
                        deactivated_at: None,
                        email: None,
                    };
                    to_user(repo::insert(tx.conn(), &row).await?)
                })
            })
            .await
    }
}

#[cfg(test)]
mod tests;
