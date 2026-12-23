//! `GET /api/ws` (`packages/server/src/http/ws.ts`, CONTRACT "WebSocket"): the live-update socket.
//!
//! * Upgrade: runs behind the Host / Origin / auth guards of `/api/*`. An unauthorized upgrade is accepted and closed
//!   with 4401 (a browser cannot read a failed handshake's status); a missing or unknown subprotocol with 1002 (the
//!   handshake echoes the first offered protocol so it completes); more than 8 sockets per user / IP with 4429.
//! * [`WsHub`]: one per process. It subscribes to the bus once (relayed events included), gives every event a `seq`
//!   (per `instance_id`), keeps the resume ring buffer and hands each event to the sockets that subscribed.
//! * One task per socket (`run_socket`) owns the socket: inbound frames, events, `req` answers, the heartbeat and the
//!   credential re-check, so a slow socket never blocks the hub. Its event queue is bounded: a socket that falls
//!   behind gets `resync` (it re-reads everything) instead of an unbounded buffer.
//! * `req` reads run through the finished app (`WsHub::set_app`), so every guard applies as for REST.
//! * Drain: when the lifecycle's shutdown flips, every socket is closed with 1012 so the client reconnects.

use crate::AppState;
use crate::auth::{AnonymousFallback, DeferredUnauthorized, presented_credential};
use crate::client_ip::ClientInfo;
use crate::csrf::is_websocket_upgrade;
use crate::errors::not_found;
use awm_core::events::{EventBus, Subscription};
use awm_core::services::Services;
use awm_core::services::access::AccessService;
use awm_core::services::request_user::{RequestUser, current_user};
use awm_core::services::users::UsersService;
use awm_shared::model_d::{
    AWM_WS_PROTOCOL, AWM_WS_VERSION, BOARD_EVENT_PROJECT_ID, ServerEvent, ServerEventType,
    UserRole, WS_ACCESS_TTL_MS, WS_CLOSE_PROTOCOL_ERROR, WS_CLOSE_SERVICE_RESTART,
    WS_CLOSE_TOO_MANY, WS_CLOSE_UNAUTHORIZED, WS_HEARTBEAT_MS, WS_MAX_FRAME_CHARS,
    WS_RESUME_BUFFER_MAX, WS_RESUME_BUFFER_MS, WS_RPC_MAX_INFLIGHT, WS_RPC_REQUEST_HEADERS,
    WS_RPC_RESPONSE_HEADERS, WsClientMessage, WsFeatures, WsProjects, WsServerMessage,
    validate_ws_client_message,
};
use axum::Router;
use axum::body::Body;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, FromRequestParts, Request, State};
use axum::http::{HeaderName, HeaderValue, Method, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tower::ServiceExt;

/// Default max open sockets per user (or per IP for anonymous clients).
pub const DEFAULT_WS_MAX_SOCKETS: usize = 8;
/// Events queued for one socket before it is told to `resync`.
const QUEUE_LEN: usize = 1024;
/// Close reason of a socket whose user credential stopped working.
pub const WS_CREDENTIALS_REVOKED: &str = "Credentials revoked";

/// Limits of the hub; the defaults are the contract's, tests shrink them.
#[derive(Clone)]
pub struct WsOptions {
    pub heartbeat_ms: u64,
    pub max_sockets_per_client: usize,
    pub buffer_max: usize,
    pub buffer_ms: u64,
    pub max_inflight: usize,
    pub access_ttl_ms: u64,
    /// Clock in ms (the buffer age); injectable for tests.
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl Default for WsOptions {
    fn default() -> Self {
        Self {
            heartbeat_ms: WS_HEARTBEAT_MS,
            max_sockets_per_client: DEFAULT_WS_MAX_SOCKETS,
            buffer_max: WS_RESUME_BUFFER_MAX,
            buffer_ms: WS_RESUME_BUFFER_MS,
            max_inflight: WS_RPC_MAX_INFLIGHT,
            access_ttl_ms: WS_ACCESS_TTL_MS,
            now: Arc::new(|| {
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0, |d| d.as_millis() as i64)
            }),
        }
    }
}

type Queued = (u64, Arc<ServerEvent>);

struct ClientHandle {
    key: String,
    tx: mpsc::Sender<Queued>,
    /// Set (under the hub lock) by the first `subscribe`: nothing is queued before it.
    subscribed: Arc<AtomicBool>,
    /// The queue overflowed: the socket answers with `resync`.
    lagged: Arc<AtomicBool>,
}

#[derive(Default)]
struct HubState {
    seq: u64,
    buffer: VecDeque<(u64, i64, Arc<ServerEvent>)>,
    clients: HashMap<u64, ClientHandle>,
}

/// What a first `subscribe` gets.
enum Replay {
    Events(Vec<Queued>, u64),
    Resync(u64),
}

pub struct WsHub {
    instance_id: String,
    opts: WsOptions,
    bus: EventBus,
    services: Arc<Services>,
    me: Weak<WsHub>,
    state: Mutex<HubState>,
    next_client: AtomicU64,
    subscription: Mutex<Option<Subscription>>,
    /// Bumped by `recheck_auth`: every socket re-identifies its credential.
    auth_epoch: watch::Sender<u64>,
    shutdown: OnceLock<watch::Receiver<bool>>,
    /// The finished app, for `req` reads.
    app: OnceLock<Router>,
}

impl WsHub {
    pub fn new(services: Arc<Services>) -> Arc<Self> {
        Self::with_options(services, WsOptions::default())
    }

    pub fn with_options(services: Arc<Services>, opts: WsOptions) -> Arc<Self> {
        let hub = Arc::new_cyclic(|me| Self {
            instance_id: awm_core::util::new_id(),
            opts,
            bus: services.ctx().bus.clone(),
            services: services.clone(),
            me: me.clone(),
            state: Mutex::new(HubState::default()),
            next_client: AtomicU64::new(1),
            subscription: Mutex::new(None),
            auth_epoch: watch::channel(0).0,
            shutdown: OnceLock::new(),
            app: OnceLock::new(),
        });
        // A deactivated user, a role change or a re-issued token re-checks the open sockets at once.
        let weak = hub.me.clone();
        let _ = services.get::<UsersService>().on_change(move |_| {
            if let Some(h) = weak.upgrade() {
                h.recheck_auth();
            }
        });
        hub
    }

    /// Open sockets.
    pub fn size(&self) -> usize {
        self.lock().clients.len()
    }

    /// Latest assigned seq.
    pub fn current_seq(&self) -> u64 {
        self.lock().seq
    }

    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    /// The finished app that answers `req` reads (set by `router`).
    pub fn set_app(&self, app: Router) {
        let _ = self.app.set(app);
    }

    /// The lifecycle's shutdown flag: when it flips to true every socket is closed with 1012.
    pub fn set_shutdown(&self, rx: watch::Receiver<bool>) {
        let _ = self.shutdown.set(rx);
    }

    /// Every open socket re-identifies its credential now (and on every heartbeat).
    pub fn recheck_auth(&self) {
        self.auth_epoch.send_modify(|n| *n += 1);
    }

    fn lock(&self) -> MutexGuard<'_, HubState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn now(&self) -> i64 {
        (self.opts.now)()
    }

    /// Registers a socket (checks the cap); returns its id, queue and the seq of its `hello`.
    fn open(&self, key: &str) -> Option<(u64, mpsc::Receiver<Queued>, Arc<AtomicBool>, u64)> {
        {
            // Subscribed when the first socket opens (no socket ever = nothing to resume) and stays subscribed.
            let mut sub = self.subscription.lock().unwrap_or_else(|p| p.into_inner());
            if sub.is_none() {
                let weak = self.me.clone();
                *sub = Some(self.bus.subscribe(
                    move |e| {
                        if let Some(h) = weak.upgrade() {
                            h.publish(e);
                        }
                    },
                    true,
                ));
            }
        }
        let mut st = self.lock();
        if st.clients.values().filter(|c| c.key == key).count() >= self.opts.max_sockets_per_client
        {
            return None;
        }
        let id = self.next_client.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel(QUEUE_LEN);
        let lagged = Arc::new(AtomicBool::new(false));
        st.clients.insert(
            id,
            ClientHandle {
                key: key.to_string(),
                tx,
                subscribed: Arc::new(AtomicBool::new(false)),
                lagged: lagged.clone(),
            },
        );
        Some((id, rx, lagged, st.seq))
    }

    fn close(&self, id: u64) {
        self.lock().clients.remove(&id);
    }

    fn publish(&self, event: &ServerEvent) {
        let now = self.now();
        let event = Arc::new(event.clone());
        let mut st = self.lock();
        st.seq += 1;
        let seq = st.seq;
        st.buffer.push_back((seq, now, event.clone()));
        self.prune(&mut st, now);
        for c in st.clients.values() {
            if c.subscribed.load(Ordering::Acquire) && c.tx.try_send((seq, event.clone())).is_err()
            {
                c.lagged.store(true, Ordering::Release);
            }
        }
    }

    fn prune(&self, st: &mut HubState, now: i64) {
        let min_at = now - self.opts.buffer_ms as i64;
        let mut drop = st.buffer.len().saturating_sub(self.opts.buffer_max);
        while drop < st.buffer.len() && st.buffer[drop].1 < min_at {
            drop += 1;
        }
        st.buffer.drain(..drop);
    }

    /// True when every event after `seq` is still in the buffer.
    fn can_replay_after(&self, st: &mut HubState, seq: u64) -> bool {
        self.prune(st, self.now());
        if seq > st.seq {
            return false;
        }
        if seq == st.seq {
            return true;
        }
        st.buffer.front().is_some_and(|o| o.0 <= seq + 1)
    }

    fn can_resume_from(&self, seq: u64) -> bool {
        self.can_replay_after(&mut self.lock(), seq)
    }

    /// The first `subscribe`: what happened after `cursor`, and from now on events are queued for the socket.
    fn begin_subscription(&self, id: u64, cursor: u64) -> Replay {
        let mut st = self.lock();
        let replay = if self.can_replay_after(&mut st, cursor) {
            Replay::Events(
                st.buffer
                    .iter()
                    .filter(|e| e.0 > cursor)
                    .map(|e| (e.0, e.2.clone()))
                    .collect(),
                st.seq,
            )
        } else {
            Replay::Resync(st.seq)
        };
        if let Some(c) = st.clients.get(&id) {
            c.subscribed.store(true, Ordering::Release);
        }
        replay
    }
}

/// Per-project filter of a socket.
struct Filter {
    projects: Option<HashSet<String>>, // None = "*"
    hints: bool,
}

/// `agent.changed` / `project.changed` / `project.deleted` always pass (a deleted project is in no visible set any
/// more); every other event needs the project to be visible to the socket's
/// user, then the subscribe filter (a hinted `activity.added` passes with `hints`).
fn passes(filter: &Filter, event: &ServerEvent, visible: Option<&HashSet<String>>) -> bool {
    if matches!(
        event.r#type,
        ServerEventType::AgentChanged
            | ServerEventType::ProjectChanged
            | ServerEventType::ProjectDeleted
    ) {
        return true;
    }
    if visible.is_some_and(|v| !v.contains(&event.project_id)) {
        return false;
    }
    if filter
        .projects
        .as_ref()
        .is_none_or(|p| p.contains(&event.project_id))
    {
        return true;
    }
    filter.hints && event.r#type == ServerEventType::ActivityAdded && event.activity.is_some()
}

/// `passes` plus the per-user rules: `notification.changed` reaches only the sockets of its user; `device.changed` and
/// `settings.changed` only an admin's or an anonymous socket; the all-projects tips report only sockets that see every
/// project.
fn passes_client(
    user: Option<&RequestUser>,
    filter: &Filter,
    event: &ServerEvent,
    visible: Option<&HashSet<String>>,
) -> bool {
    match event.r#type {
        ServerEventType::NotificationChanged => {
            event.user_id.is_some() && user.map(|u| u.id.as_str()) == event.user_id.as_deref()
        }
        ServerEventType::DeviceChanged | ServerEventType::SettingsChanged => {
            user.is_none_or(|u| u.role == UserRole::Admin)
        }
        ServerEventType::TipsChanged if event.project_id == BOARD_EVENT_PROJECT_ID => {
            visible.is_none()
        }
        _ => passes(filter, event, visible),
    }
}

/// The normalised `/api/...` path (+ query) of a `req`, or `None` when it leaves `/api/` (also after `..` resolution).
pub fn rpc_path(raw: &str) -> Option<String> {
    if !raw.starts_with("/api/") || raw.contains('#') || raw.contains('\\') {
        return None;
    }
    let base = url::Url::parse("http://awm.invalid").ok()?;
    let u = base.join(raw).ok()?;
    if u.host_str() != Some("awm.invalid") || !u.path().starts_with("/api/") {
        return None;
    }
    let q = u.query().filter(|q| !q.is_empty());
    Some(match q {
        Some(q) => format!("{}?{q}", u.path()),
        None => u.path().to_string(),
    })
}

/// Paths never served over `req`: the socket, the push settings and the streamed full task export.
fn rpc_denied(path: &str) -> bool {
    let sub = |prefix: &str| {
        path.strip_prefix(prefix)
            .is_some_and(|r| r.is_empty() || r.starts_with('/'))
    };
    if sub("/api/ws") || sub("/api/push") {
        return true;
    }
    path.strip_prefix("/api/projects/")
        .and_then(|r| {
            r.split_once('/')
                .filter(|(id, _)| !id.is_empty() && !id.contains('?'))
        })
        .and_then(|(_, r)| r.strip_prefix("export/tasks"))
        .is_some_and(|r| r.is_empty() || r.starts_with('?'))
}

/// An app response as a `res` (without id): JSON parsed, an empty body null, a non-JSON success refused with 406.
async fn to_res(res: Response) -> (u16, Option<Value>, Value) {
    let (parts, body) = res.into_parts();
    let status = parts.status;
    let mut headers = serde_json::Map::new();
    for name in WS_RPC_RESPONSE_HEADERS {
        if let Some(v) = parts.headers.get(*name).and_then(|v| v.to_str().ok()) {
            headers.insert((*name).to_string(), json!(v));
        }
    }
    let headers = (!headers.is_empty()).then_some(Value::Object(headers));
    let is_json = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("application/json"));
    if !is_json {
        if status.is_success() && status.as_u16() != 204 {
            return (406, None, json!({"error": "Not a JSON response; use REST"}));
        }
        return (status.as_u16(), headers, Value::Null);
    }
    let Ok(bytes) = axum::body::to_bytes(body, usize::MAX).await else {
        return (500, None, json!({"error": "Internal error"}));
    };
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        match serde_json::from_slice(&bytes) {
            Ok(v) => v,
            Err(_) => {
                return (502, None, json!({"error": "Invalid JSON from the handler"}));
            }
        }
    };
    (status.as_u16(), headers, body)
}

fn res_frame(id: &str, (status, headers, body): (u16, Option<Value>, Value)) -> String {
    let mut m = serde_json::Map::new();
    m.insert("type".into(), json!("res"));
    m.insert("id".into(), json!(id));
    m.insert("status".into(), json!(status));
    if let Some(h) = headers {
        m.insert("headers".into(), h);
    }
    m.insert("body".into(), body);
    Value::Object(m).to_string()
}

/// Identity headers every `req` carries from the upgrade (the credentials, the Origin and the proxy facts).
const FORWARDED_HEADERS: [&str; 7] = [
    "host",
    "authorization",
    "cookie",
    "origin",
    "user-agent",
    "x-forwarded-for",
    "x-forwarded-proto",
];

/// Runs the reads of one socket through the app with the upgrade's identity and peer.
#[derive(Clone)]
struct Dispatch {
    app: Router,
    base: Vec<(HeaderName, HeaderValue)>,
    peer: Option<ConnectInfo<SocketAddr>>,
}

impl Dispatch {
    async fn get(&self, path: &str, headers: Vec<(HeaderName, HeaderValue)>) -> Option<Response> {
        let mut b = Request::builder()
            .method(Method::GET)
            .uri(path)
            .header(header::ACCEPT, "application/json");
        for (k, v) in headers.into_iter().chain(self.base.iter().cloned()) {
            b = b.header(k, v);
        }
        let mut req = b.body(Body::empty()).ok()?;
        if let Some(p) = &self.peer {
            req.extensions_mut().insert(*p);
        }
        self.app.clone().oneshot(req).await.ok()
    }
}

/// Everything the upgrade knows about the socket's owner.
struct Identity {
    key: String,
    user: Option<RequestUser>,
    credential: Option<String>,
    anonymous_fallback: bool,
    unauthorized: bool,
}

fn send_text(msg: &WsServerMessage) -> Message {
    Message::Text(serde_json::to_string(msg).unwrap_or_default().into())
}

fn error_frame(code: &str, message: &str) -> Message {
    send_text(&WsServerMessage::Error {
        code: code.into(),
        message: message.into(),
    })
}

async fn close_with(socket: &mut WebSocket, code: u16, reason: &str) {
    let frame = Message::Close(Some(CloseFrame {
        code,
        reason: reason.to_string().into(),
    }));
    if socket.send(frame).await.is_ok() {
        // Wait for the peer's close (it echoes it), not forever.
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(Ok(_)) = socket.recv().await {}
        })
        .await;
    }
}

/// `handleProtocols`: `awm.v1` when offered, else the first offered protocol (so the handshake completes and the
/// socket can be closed with 1002).
fn chosen_protocol(req: &Request) -> Option<String> {
    let offered: Vec<String> = req
        .headers()
        .get_all(header::SEC_WEBSOCKET_PROTOCOL)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if offered.iter().any(|p| p == AWM_WS_PROTOCOL) {
        Some(AWM_WS_PROTOCOL.into())
    } else {
        offered.into_iter().next()
    }
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/ws", get(upgrade))
}

async fn upgrade(State(app): State<Arc<AppState>>, req: Request) -> Response {
    if !app.ws_enabled || !is_websocket_upgrade(&req) {
        return not_found().into_response();
    }
    let user = current_user();
    let ip = req
        .extensions()
        .get::<ClientInfo>()
        .map_or("unknown".to_string(), |c| c.ip.clone());
    let identity = Identity {
        key: user
            .as_ref()
            .map_or_else(|| format!("ip:{ip}"), |u| format!("user:{}", u.id)),
        credential: user.as_ref().and_then(|_| presented_credential(&req)),
        anonymous_fallback: req.extensions().get::<AnonymousFallback>().is_some(),
        unauthorized: req.extensions().get::<DeferredUnauthorized>().is_some(),
        user,
    };
    let dispatch = app.ws.app.get().map(|router| Dispatch {
        app: router.clone(),
        base: FORWARDED_HEADERS
            .iter()
            .filter_map(|n| Some((HeaderName::from_static(n), req.headers().get(*n)?.clone())))
            .collect(),
        peer: req.extensions().get::<ConnectInfo<SocketAddr>>().cloned(),
    });
    let protocol = chosen_protocol(&req);
    let (mut parts, _) = req.into_parts();
    let Ok(mut upgrade) = WebSocketUpgrade::from_request_parts(&mut parts, &()).await else {
        return not_found().into_response();
    };
    if let Some(p) = protocol {
        upgrade = upgrade.protocols([p]);
    }
    let hub = app.ws.clone();
    upgrade.on_upgrade(move |socket| run_socket(hub, socket, identity, dispatch))
}

/// Per-socket state besides the queue.
struct Session {
    id: u64,
    filter: Option<Filter>,
    cursor: u64,
    missed_pongs: u32,
    inflight: Arc<AtomicUsize>,
    user: Option<RequestUser>,
    credential: Option<String>,
    anonymous_fallback: bool,
    access: Option<(HashSet<String>, bool, i64)>, // (ids, all, at)
}

async fn run_socket(
    hub: Arc<WsHub>,
    mut socket: WebSocket,
    identity: Identity,
    dispatch: Option<Dispatch>,
) {
    if identity.unauthorized {
        return close_with(&mut socket, WS_CLOSE_UNAUTHORIZED, "Unauthorized").await;
    }
    if socket.protocol().and_then(|p| p.to_str().ok()) != Some(AWM_WS_PROTOCOL) {
        let reason = format!("Subprotocol {AWM_WS_PROTOCOL} required");
        return close_with(&mut socket, WS_CLOSE_PROTOCOL_ERROR, &reason).await;
    }
    let Some((id, mut events, lagged, seq)) = hub.open(&identity.key) else {
        return close_with(&mut socket, WS_CLOSE_TOO_MANY, "Too many sockets").await;
    };
    let hello = send_text(&WsServerMessage::Hello {
        v: AWM_WS_VERSION,
        instance_id: hub.instance_id.clone(),
        seq,
        server_version: awm_core::util::SERVER_VERSION.to_string(),
        features: Some(WsFeatures {
            reads: Some(dispatch.is_some()),
        }),
    });
    let mut s = Session {
        id,
        filter: None,
        cursor: seq,
        missed_pongs: 0,
        inflight: Arc::new(AtomicUsize::new(0)),
        user: identity.user,
        credential: identity.credential,
        anonymous_fallback: identity.anonymous_fallback,
        access: None,
    };
    if socket.send(hello).await.is_ok() {
        drive(&hub, &mut socket, &mut s, &mut events, &lagged, dispatch).await;
    }
    hub.close(id);
}

async fn drive(
    hub: &Arc<WsHub>,
    socket: &mut WebSocket,
    s: &mut Session,
    events: &mut mpsc::Receiver<Queued>,
    lagged: &AtomicBool,
    dispatch: Option<Dispatch>,
) {
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
    let mut epoch = hub.auth_epoch.subscribe();
    epoch.mark_unchanged();
    let mut shutdown = hub.shutdown.get().cloned();
    let period = Duration::from_millis(hub.opts.heartbeat_ms.max(1));
    let mut beat = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
    loop {
        let draining = async {
            match shutdown.as_mut() {
                Some(rx) => {
                    let _ = rx.wait_for(|v| *v).await;
                }
                None => std::future::pending().await,
            }
        };
        let out: Option<Message> = tokio::select! {
            () = draining => {
                return close_with(socket, WS_CLOSE_SERVICE_RESTART, "Service restart").await;
            }
            msg = socket.recv() => match msg {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => return,
                Some(Ok(Message::Pong(_))) => { s.missed_pongs = 0; None }
                Some(Ok(Message::Ping(_))) => None,
                Some(Ok(Message::Text(t))) => on_text(hub, s, t.as_str(), dispatch.as_ref(), &out_tx, socket).await,
                Some(Ok(Message::Binary(_))) => Some(error_frame("invalid_message", "Expected a JSON text frame")),
            },
            Some(queued) = events.recv() => {
                if lagged.swap(false, Ordering::AcqRel) {
                    while events.try_recv().is_ok() {}
                    s.cursor = hub.current_seq();
                    Some(send_text(&WsServerMessage::Resync { reason: "slow_consumer".into() }))
                } else {
                    deliver_queued(hub, s, queued, socket).await;
                    None
                }
            }
            Some(text) = out_rx.recv() => Some(Message::Text(text.into())),
            _ = beat.tick() => {
                if !recheck_auth(hub, s, socket).await { return; }
                if s.missed_pongs >= 2 { return; }
                s.missed_pongs += 1;
                if socket.send(Message::Ping(Vec::new().into())).await.is_err() { return; }
                None
            }
            Ok(()) = epoch.changed() => {
                if !recheck_auth(hub, s, socket).await { return; }
                None
            }
        };
        if let Some(m) = out
            && socket.send(m).await.is_err()
        {
            return;
        }
    }
}

/// Re-identifies the socket's credential (CONTRACT "WebSocket"). False = the socket was closed.
async fn recheck_auth(hub: &Arc<WsHub>, s: &mut Session, socket: &mut WebSocket) -> bool {
    let (Some(user), Some(credential)) = (s.user.clone(), s.credential.clone()) else {
        return true;
    };
    // A failing lookup (database unavailable, shutting down) keeps the socket; the next tick retries.
    let Ok(fresh) = hub
        .services
        .get::<UsersService>()
        .identify(&credential)
        .await
    else {
        return true;
    };
    match fresh {
        None if s.anonymous_fallback => {
            s.user = None;
            s.credential = None;
            s.access = None;
        }
        None => {
            close_with(socket, WS_CLOSE_UNAUTHORIZED, WS_CREDENTIALS_REVOKED).await;
            return false;
        }
        Some(f) if f.id != user.id => {
            close_with(socket, WS_CLOSE_UNAUTHORIZED, WS_CREDENTIALS_REVOKED).await;
            return false;
        }
        Some(f) if f.name != user.name || f.role != user.role => {
            s.user = Some(RequestUser {
                name: f.name,
                role: f.role,
                ..user
            });
            s.access = None;
        }
        Some(_) => {}
    }
    true
}

/// The project ids the socket's user may see (`None` = all), cached for `access_ttl_ms`.
async fn visible_for(hub: &WsHub, s: &mut Session) -> Option<HashSet<String>> {
    let now = hub.now();
    if let Some((ids, all, at)) = &s.access
        && now - at < hub.opts.access_ttl_ms as i64
    {
        return (!all).then(|| ids.clone());
    }
    let visible = async {
        let mut conn = hub.services.ctx().db.pool().acquire().await.ok()?;
        hub.services
            .get::<AccessService>()
            .visible_project_ids(&mut conn, Some(&s.user))
            .await
            .ok()
    }
    .await;
    // shortcut: a database error hides everything until the next TTL; upgrade with a retry when it shows up in logs.
    let (ids, all) = match visible {
        Some(awm_core::services::access::VisibleProjects::All) => (HashSet::new(), true),
        Some(awm_core::services::access::VisibleProjects::Some(ids)) => (ids, false),
        None => (HashSet::new(), false),
    };
    s.access = Some((ids.clone(), all, now));
    (!all).then_some(ids)
}

async fn deliver(
    hub: &WsHub,
    s: &mut Session,
    seq: u64,
    event: &ServerEvent,
    socket: &mut WebSocket,
) {
    if s.filter.is_none() {
        return;
    }
    let visible = visible_for(hub, s).await;
    let Some(filter) = s.filter.as_ref() else {
        return;
    };
    if passes_client(s.user.as_ref(), filter, event, visible.as_ref()) {
        let _ = socket
            .send(send_text(&WsServerMessage::Event {
                seq,
                event: event.clone(),
            }))
            .await;
    }
}

async fn deliver_queued(
    hub: &WsHub,
    s: &mut Session,
    (seq, event): Queued,
    socket: &mut WebSocket,
) {
    if matches!(
        event.r#type,
        ServerEventType::ProjectChanged | ServerEventType::ProjectDeleted
    ) {
        s.access = None;
    }
    if seq <= s.cursor {
        return; // already replayed on subscribe
    }
    deliver(hub, s, seq, &event, socket).await;
    s.cursor = seq;
}

/// One inbound text frame; the reply (if any) is sent by the caller. An invalid frame gets an `error` (socket stays open).
async fn on_text(
    hub: &Arc<WsHub>,
    s: &mut Session,
    data: &str,
    dispatch: Option<&Dispatch>,
    out: &mpsc::UnboundedSender<String>,
    socket: &mut WebSocket,
) -> Option<Message> {
    let invalid = |m: &str| Some(error_frame("invalid_message", m));
    if data.encode_utf16().count() > WS_MAX_FRAME_CHARS {
        return invalid(&format!(
            "Frame larger than {WS_MAX_FRAME_CHARS} characters"
        ));
    }
    let Ok(raw) = serde_json::from_str::<Value>(data) else {
        return invalid("Invalid JSON");
    };
    let msg = match serde_json::from_value::<WsClientMessage>(raw) {
        Ok(m) => match validate_ws_client_message(&m) {
            Ok(()) => m,
            Err(e) => return invalid(&awm_shared::errors::prettify_error(&e.issues)),
        },
        Err(e) => return invalid(&e.to_string()),
    };
    match msg {
        WsClientMessage::Ping => Some(send_text(&WsServerMessage::Pong)),
        WsClientMessage::Req {
            id,
            method,
            path,
            headers,
        } => {
            request(hub, s, dispatch, out, id, method, path, headers);
            None
        }
        WsClientMessage::Resume { instance_id, seq } => {
            if s.filter.is_some() {
                return Some(error_frame(
                    "resume_after_subscribe",
                    "Send resume before the first subscribe",
                ));
            }
            if instance_id != hub.instance_id {
                return Some(resync(hub, s, "instance_changed"));
            }
            if !hub.can_resume_from(seq) {
                return Some(resync(hub, s, "seq_out_of_buffer"));
            }
            s.cursor = seq;
            None
        }
        WsClientMessage::Subscribe { projects, hints } => {
            let first = s.filter.is_none();
            s.filter = Some(Filter {
                projects: match projects {
                    WsProjects::All(_) => None,
                    WsProjects::Ids(ids) => Some(ids.into_iter().collect()),
                },
                hints,
            });
            if !first {
                return None;
            }
            // Replay what happened since hello (or since the resumed seq) that the new filter lets through.
            match hub.begin_subscription(s.id, s.cursor) {
                Replay::Resync(seq) => {
                    s.cursor = seq;
                    Some(send_text(&WsServerMessage::Resync {
                        reason: "seq_out_of_buffer".into(),
                    }))
                }
                Replay::Events(entries, seq) => {
                    s.cursor = seq;
                    for (n, event) in entries {
                        deliver(hub, s, n, &event, socket).await;
                    }
                    None
                }
            }
        }
    }
}

fn resync(hub: &WsHub, s: &mut Session, reason: &str) -> Message {
    s.cursor = hub.current_seq();
    send_text(&WsServerMessage::Resync {
        reason: reason.into(),
    })
}

/// Answers one `req` with `res` (CONTRACT "Reads over WebSocket"); never fails.
#[allow(clippy::too_many_arguments)]
fn request(
    hub: &Arc<WsHub>,
    s: &Session,
    dispatch: Option<&Dispatch>,
    out: &mpsc::UnboundedSender<String>,
    id: String,
    method: String,
    path: String,
    headers: Option<std::collections::BTreeMap<String, String>>,
) {
    let reply = |status: u16, error: &str| {
        let _ = out.send(res_frame(&id, (status, None, json!({"error": error}))));
    };
    if !method.eq_ignore_ascii_case("GET") {
        return reply(405, "Only GET is served over the WebSocket; use REST");
    }
    let Some(path) = rpc_path(&path) else {
        return reply(400, "Path must start with /api/");
    };
    if rpc_denied(&path) {
        return reply(406, "Not served over the WebSocket; use REST");
    }
    let Some(dispatch) = dispatch.cloned() else {
        return reply(501, "Reads over the WebSocket are not available");
    };
    if s.inflight.load(Ordering::Acquire) >= hub.opts.max_inflight {
        return reply(
            429,
            &format!("More than {} requests in flight", hub.opts.max_inflight),
        );
    }
    let allowed: Vec<(HeaderName, HeaderValue)> = headers
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| {
            let k = k.to_ascii_lowercase();
            WS_RPC_REQUEST_HEADERS
                .contains(&k.as_str())
                .then(|| {
                    Some((
                        HeaderName::from_bytes(k.as_bytes()).ok()?,
                        HeaderValue::from_str(&v).ok()?,
                    ))
                })
                .flatten()
        })
        .collect();
    let (inflight, out) = (s.inflight.clone(), out.clone());
    inflight.fetch_add(1, Ordering::AcqRel);
    tokio::spawn(async move {
        let frame = match dispatch.get(&path, allowed).await {
            Some(res) => res_frame(&id, to_res(res).await),
            None => res_frame(&id, (500, None, json!({"error": "Internal error"}))),
        };
        inflight.fetch_sub(1, Ordering::AcqRel);
        let _ = out.send(frame);
    });
}

#[cfg(test)]
mod live_tests;
#[cfg(test)]
mod tests;
