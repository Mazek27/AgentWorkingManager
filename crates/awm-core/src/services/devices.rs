//! Devices and forward-auth (`services/devices.ts`, CONTRACT "Devices and forward-auth"): a browser asks for access
//! (`create_request`), an admin approves it, the next poll (`poll_request`) issues the global device token once, and the
//! device then gets one session per service host through a one-time callback code (`mint_code` / `consume_code`).
//! `forward_auth` checks a request for Caddy `forward_auth`, reading the device status on every call (a revoke blocks
//! every host at once). Only sha256 hex hashes of tokens, secrets and codes are stored. Every write emits the
//! board-wide `device.changed`; no activity rows. The clock is injectable ([`DevicesConfig`]). SQL lives in
//! `awm_db::repo::devices`.
//!
//! Not here: the rate limit of the public request API (`DEVICE_RATE_LIMIT`, an HTTP-layer concern) and the cookies.

use super::container::{Service, Services};
use super::context::ServiceContext;
use super::request_user::current_user;
use super::users::{hash_token, new_token};
use crate::errors::AwmError;
use crate::util::{iso, new_id};
use awm_db::repo::devices as repo;
use awm_db::rows::{DeviceCodesRow, DeviceSessionsRow, DevicesRow};
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_d::{
    ApproveDeviceInput, BOARD_EVENT_PROJECT_ID, DEVICE_CODE_TTL_MS, DEVICE_PENDING_MAX,
    DEVICE_SEEN_THROTTLE_MS, DEVICE_SESSION_RENEW_MS, DEVICE_SESSION_TOKEN_PREFIX,
    DEVICE_TOKEN_PREFIX, Device, DeviceList, DeviceRequestState, DeviceRequestStatus,
    DeviceSession, IdName, ServerEvent, ServerEventType,
};
use chrono::{DateTime, Utc};
use std::sync::{Arc, Mutex};

/// User agent strings are cut to this many UTF-16 units.
pub const DEVICE_USER_AGENT_MAX: usize = 300;
/// `device_codes` rows older than this are deleted by `sweep_codes` (no correctness depends on it).
pub const DEVICE_CODE_RETENTION_MS: i64 = 24 * 60 * 60 * 1000;

pub const DEVICE_ALREADY_REGISTERED: &str = "This device is already registered";
pub const DEVICE_TOO_MANY_PENDING: &str = "Too many pending device requests";
pub const DEVICE_INVALID_CODE: &str = "Invalid or expired code";

/// A new pending request: the state for the answer and the secret for the `awm_device_request` cookie (shown once).
#[derive(Debug, Clone, PartialEq)]
pub struct CreatedDeviceRequest {
    pub state: DeviceRequestState,
    pub secret: String,
}

/// `poll_request`: the state, the device token when this poll issued it (`awm_device` cookie), and whether the request
/// cookie should be cleared (token issued, or the request was rejected).
#[derive(Debug, Clone, PartialEq)]
pub struct PolledDeviceRequest {
    pub state: DeviceRequestState,
    pub token: Option<String>,
    pub clear_request_cookie: bool,
}

/// Input of `create_request`.
#[derive(Debug, Clone, Default)]
pub struct CreateRequestInput {
    pub name: String,
    pub user_agent: Option<String>,
    pub ip: Option<String>,
    /// The `awm_device` cookie of the browser, if any.
    pub current_device_token: Option<String>,
}

/// What `forward_auth` was given (the HTTP layer extracts them from the proxied request).
#[derive(Debug, Clone, Default)]
pub struct ForwardAuthInput {
    /// The Bearer value of `Authorization` (any value; only `awmd_...` is considered).
    pub bearer: Option<String>,
    /// The `awm_device_session` cookie.
    pub session_cookie: Option<String>,
    /// The original (service) host, lowercase without port.
    pub host: Option<String>,
    /// For `last_ip` display only.
    pub ip: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForwardAuthVia {
    Bearer,
    Session,
}

/// `Ok`: let it in (`renew` = the session is due for renewal); `Denied`: not authorized by a credential.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ForwardAuthResult {
    Ok {
        device_name: String,
        user_name: Option<String>,
        renew: bool,
        via: ForwardAuthVia,
    },
    Denied,
}

/// Settings of the devices service; tests inject a clock (Node `opts.now`: code expiry, session renewal, `last_seen`
/// throttling).
#[derive(Clone)]
pub struct DevicesConfig {
    pub now: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
}

impl Default for DevicesConfig {
    fn default() -> Self {
        Self {
            now: Arc::new(Utc::now),
        }
    }
}

/// Hook fired after a committed new pending request (Web Push to the admins).
pub type DeviceRequestListener = Arc<dyn Fn(&Device) + Send + Sync>;
type Listeners = Arc<Mutex<Vec<(u64, DeviceRequestListener)>>>;

#[derive(Clone)]
pub struct DevicesService {
    ctx: ServiceContext,
    clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    listeners: Listeners,
    next_listener: Arc<Mutex<u64>>,
}

type Tx = awm_db::Tx<ServerEvent>;

impl Service for DevicesService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            clock: svc.config::<DevicesConfig>().now.clone(),
            listeners: Arc::default(),
            next_listener: Arc::default(),
        }
    }
}

fn iso_ms(ms: i64) -> String {
    iso(DateTime::from_timestamp_millis(ms).unwrap_or_default())
}

/// JS `Date.parse` of a stored ISO string; `None` is NaN.
fn parse_ms(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|d| d.timestamp_millis())
}

/// `str.slice(0, max)` over UTF-16 units, never splitting a character.
fn clip_utf16(s: &str, max: usize) -> String {
    let mut units = 0;
    let mut out = String::new();
    for c in s.chars() {
        units += c.len_utf16();
        if units > max {
            break;
        }
        out.push(c);
    }
    out
}

/// 32 random bytes, base64url (43 chars): device tokens, session tokens, request secrets and callback codes.
fn random_secret() -> String {
    new_token()
}

fn changed(tx: &mut Tx, device_id: &str) {
    tx.emit(ServerEvent {
        device_id: Some(device_id.to_string()),
        ..ServerEvent::new(ServerEventType::DeviceChanged, BOARD_EVENT_PROJECT_ID)
    });
}

async fn must_row(conn: &mut SqliteConnection, id: &str) -> Result<DevicesRow, AwmError> {
    repo::find(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Device", id, None))
}

async fn id_name(
    conn: &mut SqliteConnection,
    id: Option<&str>,
) -> Result<Option<IdName>, AwmError> {
    let Some(id) = id else { return Ok(None) };
    Ok(repo::user_name(conn, id)
        .await?
        .map(|(id, name)| IdName { id, name }))
}

fn to_session(s: DeviceSessionsRow) -> DeviceSession {
    DeviceSession {
        id: s.id,
        host: s.host,
        created_at: s.created_at,
        last_seen_at: s.last_seen_at,
        last_ip: s.last_ip,
        revoked_at: s.revoked_at,
    }
}

/// The device with its sessions (newest `lastSeenAt` first, never seen last, then newest `createdAt`).
async fn to_device(conn: &mut SqliteConnection, r: DevicesRow) -> Result<Device, AwmError> {
    let mut sessions = repo::sessions_of(conn, &r.id).await?;
    sessions.sort_by(|a, b| {
        let (la, lb) = (
            a.last_seen_at.as_deref().unwrap_or(""),
            b.last_seen_at.as_deref().unwrap_or(""),
        );
        lb.cmp(la).then_with(|| b.created_at.cmp(&a.created_at))
    });
    let status = serde_json::from_value(r.status.clone().into())
        .map_err(|e| AwmError::Internal(format!("device {}: bad status: {e}", r.id)))?;
    Ok(Device {
        user: id_name(conn, r.user_id.as_deref()).await?,
        approved_by: id_name(conn, r.approved_by_user_id.as_deref()).await?,
        id: r.id,
        name: r.name,
        status,
        created_at: r.created_at,
        approved_at: r.approved_at,
        token_issued_at: r.token_issued_at,
        rejected_at: r.rejected_at,
        revoked_at: r.revoked_at,
        last_seen_at: r.last_seen_at,
        last_ip: r.last_ip,
        user_agent: r.user_agent,
        sessions: sessions.into_iter().map(to_session).collect(),
    })
}

fn state_of(r: &DevicesRow, connected: Option<bool>) -> Result<DeviceRequestState, AwmError> {
    Ok(DeviceRequestState {
        status: serde_json::from_value::<DeviceRequestStatus>(r.status.clone().into())
            .map_err(|e| AwmError::Internal(format!("device {}: bad status: {e}", r.id)))?,
        device_id: Some(r.id.clone()),
        name: Some(r.name.clone()),
        connected,
    })
}

fn none_state() -> DeviceRequestState {
    DeviceRequestState {
        status: DeviceRequestStatus::None,
        device_id: None,
        name: None,
        connected: None,
    }
}

/// The device holding the global token `token` (`awmd_...`), whatever its status.
async fn by_device_token(
    conn: &mut SqliteConnection,
    token: Option<&str>,
) -> Result<Option<DevicesRow>, AwmError> {
    match token {
        Some(t) if t.starts_with(DEVICE_TOKEN_PREFIX) => {
            Ok(repo::by_token_hash(conn, &hash_token(t)).await?)
        }
        _ => Ok(None),
    }
}

impl DevicesService {
    fn ms(&self) -> i64 {
        (self.clock)().timestamp_millis()
    }

    /// Registers a hook called after a committed new pending request (the Web Push to the admins); returns the
    /// unsubscribe function.
    pub fn on_request(
        &self,
        listener: impl Fn(&Device) + Send + Sync + 'static,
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

    /// Every device: pending first, then newest first; each with its sessions.
    pub async fn list(&self) -> Result<DeviceList, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        let mut devices = Vec::new();
        for r in repo::list(&mut conn).await? {
            devices.push(to_device(&mut conn, r).await?);
        }
        Ok(DeviceList { devices })
    }

    pub async fn get(&self, id: &str) -> Result<Device, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        let r = must_row(&mut conn, id).await?;
        to_device(&mut conn, r).await
    }

    pub async fn pending_count(&self) -> Result<i64, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        Ok(repo::count_pending(&mut conn).await?)
    }

    /// The approved device holding the global token, else `None` (no `last_seen` write).
    pub async fn approved_by_token(&self, token: Option<&str>) -> Result<Option<Device>, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        match by_device_token(&mut conn, token).await? {
            Some(r) if r.status == "approved" => Ok(Some(to_device(&mut conn, r).await?)),
            _ => Ok(None),
        }
    }

    /// Whether `token` is a device token that no longer works (unknown, rejected or revoked device): `/devices/connect`
    /// clears such a stale `awm_device` cookie.
    pub async fn is_stale_token(&self, token: Option<&str>) -> Result<bool, AwmError> {
        let Some(token) = token.filter(|t| !t.is_empty()) else {
            return Ok(false);
        };
        let mut conn = self.ctx.db.pool().acquire().await?;
        let r = by_device_token(&mut conn, Some(token)).await?;
        Ok(r.is_none_or(|r| r.status != "approved"))
    }

    /// `POST /api/devices/request`: a new `pending` device with a fresh request secret. Conflict when
    /// `current_device_token` belongs to an approved device; RateLimited (429, 60 s) when `DEVICE_PENDING_MAX`
    /// requests are already pending.
    pub async fn create_request(
        &self,
        input: CreateRequestInput,
    ) -> Result<CreatedDeviceRequest, AwmError> {
        let name = input.name.trim().to_string();
        if name.is_empty() {
            return Err(AwmError::InvalidInput("Device name is required".into()));
        }
        {
            let mut conn = self.ctx.db.pool().acquire().await?;
            let cur = by_device_token(&mut conn, input.current_device_token.as_deref()).await?;
            if cur.is_some_and(|c| c.status == "approved") {
                return Err(AwmError::Conflict(DEVICE_ALREADY_REGISTERED.into()));
            }
        }
        let secret = random_secret();
        let (hash, created_at) = (hash_token(&secret), iso_ms(self.ms()));
        let listeners = self.listeners.clone();
        let created = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    if repo::count_pending(tx.conn()).await? >= DEVICE_PENDING_MAX as i64 {
                        return Err(AwmError::RateLimited {
                            message: DEVICE_TOO_MANY_PENDING.into(),
                            retry_after_sec: 60,
                        });
                    }
                    let id = new_id();
                    let row = DevicesRow {
                        id: id.clone(),
                        name,
                        status: "pending".into(),
                        user_id: None,
                        token_hash: None,
                        request_secret_hash: Some(hash),
                        created_at,
                        approved_at: None,
                        approved_by_user_id: None,
                        token_issued_at: None,
                        rejected_at: None,
                        revoked_at: None,
                        last_seen_at: None,
                        last_ip: input.ip,
                        user_agent: input
                            .user_agent
                            .filter(|u| !u.is_empty())
                            .map(|u| clip_utf16(&u, DEVICE_USER_AGENT_MAX)),
                    };
                    repo::insert(tx.conn(), &row).await?;
                    changed(tx, &id);
                    let row = must_row(tx.conn(), &id).await?;
                    let device = to_device(tx.conn(), row).await?;
                    let hook = device.clone();
                    tx.after_commit(move || {
                        let snapshot: Vec<DeviceRequestListener> = listeners
                            .lock()
                            .unwrap()
                            .iter()
                            .map(|(_, f)| f.clone())
                            .collect();
                        for f in snapshot {
                            f(&hook);
                        }
                    });
                    Ok(device)
                })
            })
            .await?;
        Ok(CreatedDeviceRequest {
            state: DeviceRequestState {
                status: DeviceRequestStatus::Pending,
                device_id: Some(created.id),
                name: Some(created.name),
                connected: None,
            },
            secret,
        })
    }

    /// `GET /api/devices/request`: the state of the request holding `secret`. An approved device whose token is not
    /// issued yet gets it now, once (the secret is cleared in the same transaction, so a second poll answers `none`).
    pub async fn poll_request(
        &self,
        secret: Option<&str>,
    ) -> Result<PolledDeviceRequest, AwmError> {
        let none = || PolledDeviceRequest {
            state: none_state(),
            token: None,
            clear_request_cookie: false,
        };
        let Some(secret) = secret.filter(|s| !s.is_empty()) else {
            return Ok(none());
        };
        let (hash, ts) = (hash_token(secret), iso_ms(self.ms()));
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let Some(r) = repo::by_request_secret_hash(tx.conn(), &hash).await? else {
                        return Ok(none());
                    };
                    if r.status == "approved" && r.token_hash.is_none() {
                        let token = format!("{DEVICE_TOKEN_PREFIX}{}", random_secret());
                        let n =
                            repo::issue_token(tx.conn(), &r.id, &hash_token(&token), &ts).await?;
                        if n == 0 {
                            return Ok(PolledDeviceRequest {
                                clear_request_cookie: true,
                                ..none()
                            });
                        }
                        changed(tx, &r.id);
                        return Ok(PolledDeviceRequest {
                            state: state_of(&r, Some(true))?,
                            token: Some(token),
                            clear_request_cookie: true,
                        });
                    }
                    Ok(PolledDeviceRequest {
                        state: state_of(&r, None)?,
                        token: None,
                        clear_request_cookie: r.status == "rejected",
                    })
                })
            })
            .await
    }

    /// Approves a `pending` device for `input.user_id` (an active user; `Some(None)` = none), else the approving user.
    pub async fn approve(&self, id: &str, input: ApproveDeviceInput) -> Result<Device, AwmError> {
        let (id, ts) = (id.to_string(), iso_ms(self.ms()));
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let r = must_row(tx.conn(), &id).await?;
                    if r.status != "pending" {
                        return Err(AwmError::Conflict(format!(
                            "Device is {}, not pending",
                            r.status
                        )));
                    }
                    let approver = current_user();
                    let user_id = match input.user_id {
                        None => approver.as_ref().map(|u| u.id.clone()),
                        Some(None) => None,
                        Some(Some(uid)) => match repo::user_state(tx.conn(), &uid).await? {
                            Some((uid, None)) => Some(uid),
                            _ => {
                                return Err(AwmError::InvalidInput(format!(
                                    "User not found or deactivated: {uid}"
                                )));
                            }
                        },
                    };
                    repo::approve(
                        tx.conn(),
                        &id,
                        user_id.as_deref(),
                        &ts,
                        approver.as_ref().map(|u| u.id.as_str()),
                    )
                    .await?;
                    changed(tx, &id);
                    let row = must_row(tx.conn(), &id).await?;
                    to_device(tx.conn(), row).await
                })
            })
            .await
    }

    pub async fn reject(&self, id: &str) -> Result<Device, AwmError> {
        let (id, ts) = (id.to_string(), iso_ms(self.ms()));
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let r = must_row(tx.conn(), &id).await?;
                    if r.status != "pending" {
                        return Err(AwmError::Conflict(format!(
                            "Device is {}, not pending",
                            r.status
                        )));
                    }
                    repo::reject(tx.conn(), &id, &ts).await?;
                    changed(tx, &id);
                    let row = must_row(tx.conn(), &id).await?;
                    to_device(tx.conn(), row).await
                })
            })
            .await
    }

    /// Revokes an `approved` device: its token stops working and every live session is revoked, at once.
    pub async fn revoke(&self, id: &str) -> Result<Device, AwmError> {
        let (id, ts) = (id.to_string(), iso_ms(self.ms()));
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let r = must_row(tx.conn(), &id).await?;
                    if r.status != "approved" {
                        return Err(AwmError::Conflict(format!(
                            "Device is {}, not approved",
                            r.status
                        )));
                    }
                    repo::revoke(tx.conn(), &id, &ts).await?;
                    repo::revoke_sessions_of(tx.conn(), &id, &ts).await?;
                    changed(tx, &id);
                    let row = must_row(tx.conn(), &id).await?;
                    to_device(tx.conn(), row).await
                })
            })
            .await
    }

    pub async fn rename(&self, id: &str, name: &str) -> Result<Device, AwmError> {
        let (id, name) = (id.to_string(), name.trim().to_string());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    must_row(tx.conn(), &id).await?;
                    repo::rename(tx.conn(), &id, &name).await?;
                    changed(tx, &id);
                    let row = must_row(tx.conn(), &id).await?;
                    to_device(tx.conn(), row).await
                })
            })
            .await
    }

    /// Deletes the device with its sessions and codes (cascade); a live device is blocked like a revoke.
    pub async fn remove(&self, id: &str) -> Result<(), AwmError> {
        let id = id.to_string();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    must_row(tx.conn(), &id).await?;
                    repo::delete(tx.conn(), &id).await?;
                    changed(tx, &id);
                    Ok(())
                })
            })
            .await
    }

    /// Revokes one host session of the device (NotFound for an unknown or foreign session id).
    pub async fn revoke_session(&self, id: &str, session_id: &str) -> Result<Device, AwmError> {
        let (id, session_id, ts) = (id.to_string(), session_id.to_string(), iso_ms(self.ms()));
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    must_row(tx.conn(), &id).await?;
                    let s = repo::session_of_device(tx.conn(), &id, &session_id)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Device session", &session_id, None))?;
                    if s.revoked_at.is_none() {
                        repo::revoke_session(tx.conn(), &session_id, &ts).await?;
                        changed(tx, &id);
                    }
                    let row = must_row(tx.conn(), &id).await?;
                    to_device(tx.conn(), row).await
                })
            })
            .await
    }

    /// A one-time callback code for an approved device, bound to the service host and the exact `rd`
    /// (`DEVICE_CODE_TTL_MS`). Stored as a hash in the DB, so the other blue/green colour can consume it.
    pub async fn mint_code(
        &self,
        device_id: &str,
        host: &str,
        rd: &str,
    ) -> Result<String, AwmError> {
        let code = random_secret();
        let t = self.ms();
        let row = DeviceCodesRow {
            code_hash: hash_token(&code),
            device_id: device_id.to_string(),
            host: host.to_string(),
            rd: rd.to_string(),
            created_at: iso_ms(t),
            expires_at: iso_ms(t + DEVICE_CODE_TTL_MS as i64),
            used_at: None,
        };
        let mut conn = self.ctx.db.pool().acquire().await?;
        repo::insert_code(&mut conn, &row).await?;
        Ok(code)
    }

    /// `GET /__awm/callback`: consumes the code (unused, unexpired, same host and rd, approved device) and replaces
    /// the device's live session on `host` with a new one. Returns the new session token, or `None` when the code is
    /// not valid (nothing changes).
    pub async fn consume_code(
        &self,
        code: Option<&str>,
        host: &str,
        rd: &str,
        ip: Option<&str>,
    ) -> Result<Option<String>, AwmError> {
        let Some(code) = code.filter(|c| !c.is_empty()) else {
            return Ok(None);
        };
        let t = self.ms();
        let (hash, host, rd, ip) = (
            hash_token(code),
            host.to_string(),
            rd.to_string(),
            ip.map(str::to_string),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let ts = iso_ms(t);
                    let Some(c) = repo::code_by_hash(tx.conn(), &hash).await? else {
                        return Ok(None);
                    };
                    if c.used_at.is_some()
                        || parse_ms(&c.expires_at).is_some_and(|e| e <= t)
                        || c.host != host
                        || c.rd != rd
                    {
                        return Ok(None);
                    }
                    let Some(d) = repo::find(tx.conn(), &c.device_id).await? else {
                        return Ok(None);
                    };
                    if d.status != "approved" {
                        return Ok(None);
                    }
                    if repo::use_code(tx.conn(), &c.code_hash, &ts).await? == 0 {
                        return Ok(None);
                    }
                    repo::revoke_host_sessions(tx.conn(), &d.id, &host, &ts).await?;
                    let token = format!("{DEVICE_SESSION_TOKEN_PREFIX}{}", random_secret());
                    repo::insert_session(
                        tx.conn(),
                        &DeviceSessionsRow {
                            id: new_id(),
                            device_id: d.id.clone(),
                            host,
                            token_hash: hash_token(&token),
                            created_at: ts.clone(),
                            last_seen_at: Some(ts),
                            last_ip: ip,
                            revoked_at: None,
                        },
                    )
                    .await?;
                    changed(tx, &d.id);
                    Ok(Some(token))
                })
            })
            .await
    }

    /// Forward-auth check (CONTRACT "`GET /api/forward-auth`" checks 1 and 2): a Bearer device token of an approved
    /// device, else a live session cookie for `host` of an approved device (`renew` when it is older than
    /// `DEVICE_SESSION_RENEW_MS`). The device status is read on every call. On success `last_seen_at` / `last_ip` of
    /// the device (and the session) are written at most once per `DEVICE_SEEN_THROTTLE_MS`. Never emits events.
    pub async fn forward_auth(
        &self,
        input: &ForwardAuthInput,
    ) -> Result<ForwardAuthResult, AwmError> {
        let t = self.ms();
        let (ts, cutoff) = (iso_ms(t), iso_ms(t - DEVICE_SEEN_THROTTLE_MS as i64));
        let ip = input.ip.as_deref();
        let mut conn = self.ctx.db.pool().acquire().await?;
        if let Some(d) = by_device_token(&mut conn, input.bearer.as_deref()).await?
            && d.status == "approved"
        {
            repo::touch(&mut conn, &d.id, &ts, ip, &cutoff).await?;
            return Ok(ForwardAuthResult::Ok {
                user_name: id_name(&mut conn, d.user_id.as_deref())
                    .await?
                    .map(|u| u.name),
                device_name: d.name,
                renew: false,
                via: ForwardAuthVia::Bearer,
            });
        }
        let (Some(host), Some(cookie)) = (
            input.host.as_deref().filter(|h| !h.is_empty()),
            input
                .session_cookie
                .as_deref()
                .filter(|c| c.starts_with(DEVICE_SESSION_TOKEN_PREFIX)),
        ) else {
            return Ok(ForwardAuthResult::Denied);
        };
        let Some(s) = repo::session_by_token_hash(&mut conn, &hash_token(cookie)).await? else {
            return Ok(ForwardAuthResult::Denied);
        };
        if s.revoked_at.is_some() || s.host != host {
            return Ok(ForwardAuthResult::Denied);
        }
        let Some(d) = repo::find(&mut conn, &s.device_id).await? else {
            return Ok(ForwardAuthResult::Denied);
        };
        if d.status != "approved" {
            return Ok(ForwardAuthResult::Denied);
        }
        repo::touch(&mut conn, &d.id, &ts, ip, &cutoff).await?;
        repo::touch_session(&mut conn, &s.id, &ts, ip, &cutoff).await?;
        Ok(ForwardAuthResult::Ok {
            user_name: id_name(&mut conn, d.user_id.as_deref())
                .await?
                .map(|u| u.name),
            device_name: d.name,
            renew: parse_ms(&s.created_at).is_some_and(|c| c <= t - DEVICE_SESSION_RENEW_MS as i64),
            via: ForwardAuthVia::Session,
        })
    }

    /// Touches `last_seen_at` of a device (throttled), e.g. on a `/devices/connect` visit.
    pub async fn touch(&self, id: &str, ip: Option<&str>) -> Result<(), AwmError> {
        let t = self.ms();
        let mut conn = self.ctx.db.pool().acquire().await?;
        let cutoff = iso_ms(t - DEVICE_SEEN_THROTTLE_MS as i64);
        Ok(repo::touch(&mut conn, id, &iso_ms(t), ip, &cutoff).await?)
    }

    /// Deletes callback codes older than `DEVICE_CODE_RETENTION_MS`; returns how many.
    pub async fn sweep_codes(&self) -> Result<u64, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        let cutoff = iso_ms(self.ms() - DEVICE_CODE_RETENTION_MS);
        Ok(repo::sweep_codes(&mut conn, &cutoff).await?)
    }
}

#[cfg(test)]
mod tests;
