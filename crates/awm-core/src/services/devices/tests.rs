//! Ported from the service-level part of `http/devices.test.ts` ("device flow (auth off)", "device lifecycle
//! details"). The HTTP part (cookies, redirects, the admin-IP guard, `rd` handling) belongs to the route ticket;
//! `rd` validation is in `auth::devices_config`. Hash parity with Node is covered by `users::tests::hash_token_*`.

use super::*;
use crate::events::EventBus;
use crate::services::request_user::{RequestUser, run_as_user};
use awm_db::Db;
use awm_shared::model_d::{DeviceStatus, UserRole};
use std::sync::atomic::{AtomicI64, Ordering};

struct Fx {
    svc: Arc<DevicesService>,
    clock: Arc<AtomicI64>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

impl Fx {
    fn advance(&self, ms: u64) {
        self.clock.fetch_add(ms as i64, Ordering::SeqCst);
    }

    async fn sql(&self, q: &'static str) {
        awm_db::query(q)
            .execute(self.svc.ctx.db.pool())
            .await
            .unwrap();
    }

    fn take_events(&self) -> Vec<ServerEvent> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let clock = Arc::new(AtomicI64::new(
        DateTime::parse_from_rfc3339("2026-10-28T10:00:00.000Z")
            .unwrap()
            .timestamp_millis(),
    ));
    let c = clock.clone();
    let svc = Services::new(ctx)
        .with_config(DevicesConfig {
            now: Arc::new(move || {
                DateTime::from_timestamp_millis(c.load(Ordering::SeqCst)).unwrap()
            }),
        })
        .start()
        .get::<DevicesService>();
    Fx { svc, clock, events }
}

fn req(name: &str) -> CreateRequestInput {
    CreateRequestInput {
        name: name.into(),
        ..Default::default()
    }
}

fn changed_event(id: &str) -> ServerEvent {
    ServerEvent {
        device_id: Some(id.into()),
        ..ServerEvent::new(ServerEventType::DeviceChanged, BOARD_EVENT_PROJECT_ID)
    }
}

fn approve_default() -> ApproveDeviceInput {
    ApproveDeviceInput { user_id: None }
}

/// Request -> approve -> poll: the device id, its `awmd_` token and the request secret.
async fn register(f: &Fx, name: &str) -> (String, String, String) {
    let c = f.svc.create_request(req(name)).await.unwrap();
    let id = c.state.device_id.clone().unwrap();
    f.svc.approve(&id, approve_default()).await.unwrap();
    let poll = f.svc.poll_request(Some(&c.secret)).await.unwrap();
    assert_eq!(poll.state.status, DeviceRequestStatus::Approved);
    assert_eq!(poll.state.connected, Some(true));
    assert!(poll.clear_request_cookie);
    let token = poll.token.unwrap();
    assert!(token.starts_with("awmd_"));
    (id, token, c.secret)
}

/// mint -> consume: the `awms_` session token of `host`.
async fn connect(f: &Fx, device_id: &str, host: &str) -> String {
    let rd = format!("http://{host}/live?x=1");
    let code = f.svc.mint_code(device_id, host, &rd).await.unwrap();
    let session = f
        .svc
        .consume_code(Some(&code), host, &rd, None)
        .await
        .unwrap()
        .unwrap();
    assert!(session.starts_with("awms_"));
    // The code is single-use.
    assert_eq!(
        f.svc
            .consume_code(Some(&code), host, &rd, None)
            .await
            .unwrap(),
        None
    );
    session
}

fn bearer(token: &str, host: Option<&str>) -> ForwardAuthInput {
    ForwardAuthInput {
        bearer: Some(token.into()),
        host: host.map(Into::into),
        ..Default::default()
    }
}

fn cookie(session: &str, host: &str) -> ForwardAuthInput {
    ForwardAuthInput {
        session_cookie: Some(session.into()),
        host: Some(host.into()),
        ..Default::default()
    }
}

async fn ok(f: &Fx, input: ForwardAuthInput) -> bool {
    matches!(
        f.svc.forward_auth(&input).await.unwrap(),
        ForwardAuthResult::Ok { .. }
    )
}

// Ported from devices.test.ts "request, approve, token, connect, callback and forward-auth on a host"
#[tokio::test]
async fn request_approve_token_connect_and_forward_auth() {
    let f = fx().await;
    assert!(
        !ok(
            &f,
            ForwardAuthInput {
                host: Some("cam.home".into()),
                ..Default::default()
            }
        )
        .await
    );
    let c = f.svc.create_request(req("  Phone ")).await.unwrap();
    assert_eq!(c.secret.len(), 43);
    assert_eq!(
        c.state,
        DeviceRequestState {
            status: DeviceRequestStatus::Pending,
            device_id: c.state.device_id.clone(),
            name: Some("Phone".into()),
            connected: None
        }
    );
    let id = c.state.device_id.clone().unwrap();
    assert_eq!(f.take_events(), [changed_event(&id)]);
    // pending: no token yet
    let pending = f.svc.poll_request(Some(&c.secret)).await.unwrap();
    assert_eq!(
        (
            pending.state.status,
            pending.token,
            pending.clear_request_cookie
        ),
        (DeviceRequestStatus::Pending, None, false)
    );
    assert_eq!(f.svc.pending_count().await.unwrap(), 1);
    f.svc.approve(&id, approve_default()).await.unwrap();
    let poll = f.svc.poll_request(Some(&c.secret)).await.unwrap();
    let token = poll.token.clone().unwrap();
    assert_eq!(poll.state.device_id.as_deref(), Some(id.as_str()));
    // The token is issued once.
    let second = f.svc.poll_request(Some(&c.secret)).await.unwrap();
    assert_eq!(
        (second.state, second.token, second.clear_request_cookie),
        (none_state(), None, false)
    );
    assert_eq!(f.take_events(), [changed_event(&id), changed_event(&id)]);

    let session = connect(&f, &id, "cam.home").await;
    let got = f
        .svc
        .forward_auth(&cookie(&session, "cam.home"))
        .await
        .unwrap();
    assert_eq!(
        got,
        ForwardAuthResult::Ok {
            device_name: "Phone".into(),
            user_name: None,
            renew: false,
            via: ForwardAuthVia::Session
        }
    );
    // The session is bound to its host.
    assert!(!ok(&f, cookie(&session, "nas.home")).await);
    // The device token works on every host.
    assert_eq!(
        f.svc
            .forward_auth(&bearer(&token, Some("nas.home")))
            .await
            .unwrap(),
        ForwardAuthResult::Ok {
            device_name: "Phone".into(),
            user_name: None,
            renew: false,
            via: ForwardAuthVia::Bearer
        }
    );
    let list = f.svc.list().await.unwrap();
    assert_eq!(list.devices[0].id, id);
    assert_eq!(list.devices[0].status, DeviceStatus::Approved);
    assert_eq!(list.devices[0].sessions.len(), 1);
    assert_eq!(list.devices[0].sessions[0].host, "cam.home");
    assert!(
        f.svc
            .approved_by_token(Some(&token))
            .await
            .unwrap()
            .is_some()
    );
    assert!(!f.svc.is_stale_token(Some(&token)).await.unwrap());
    assert!(f.svc.is_stale_token(Some("awmd_unknown")).await.unwrap());
    assert!(!f.svc.is_stale_token(None).await.unwrap());
}

// Ported from devices.test.ts "revoke blocks the token and every host session at once"
#[tokio::test]
async fn revoke_blocks_the_token_and_every_host_session() {
    let f = fx().await;
    let (id, token, _) = register(&f, "Phone").await;
    let cam = connect(&f, &id, "cam.home").await;
    let nas = connect(&f, &id, "nas.home").await;
    f.take_events();
    let d = f.svc.revoke(&id).await.unwrap();
    assert_eq!(d.status, DeviceStatus::Revoked);
    assert!(d.revoked_at.is_some() && d.sessions.iter().all(|s| s.revoked_at.is_some()));
    assert_eq!(f.take_events(), [changed_event(&id)]);
    assert!(!ok(&f, cookie(&cam, "cam.home")).await);
    assert!(!ok(&f, cookie(&nas, "nas.home")).await);
    assert!(!ok(&f, bearer(&token, None)).await);
    // connect clears such a stale device cookie
    assert!(f.svc.is_stale_token(Some(&token)).await.unwrap());
    assert_eq!(
        f.svc.revoke(&id).await.err(),
        Some(AwmError::Conflict("Device is revoked, not approved".into()))
    );
}

// Ported from devices.test.ts "renews an old session by a bounce on navigation only" (the `renew` flag)
#[tokio::test]
async fn old_session_is_due_for_renewal() {
    let f = fx().await;
    let (id, _, _) = register(&f, "Phone").await;
    let session = connect(&f, &id, "cam.home").await;
    f.advance(DEVICE_SESSION_RENEW_MS + 1000);
    assert!(matches!(
        f.svc
            .forward_auth(&cookie(&session, "cam.home"))
            .await
            .unwrap(),
        ForwardAuthResult::Ok { renew: true, .. }
    ));
    // The bounce issues a new session that is not due and replaces the old one.
    let fresh = connect(&f, &id, "cam.home").await;
    assert!(matches!(
        f.svc
            .forward_auth(&cookie(&fresh, "cam.home"))
            .await
            .unwrap(),
        ForwardAuthResult::Ok { renew: false, .. }
    ));
    assert!(!ok(&f, cookie(&session, "cam.home")).await);
}

// Ported from devices.test.ts "rejects: the poll answers rejected and clears the request cookie"
#[tokio::test]
async fn reject_answers_rejected_and_blocks_approval() {
    let f = fx().await;
    let c = f.svc.create_request(req("Tablet")).await.unwrap();
    let id = c.state.device_id.clone().unwrap();
    let d = f.svc.reject(&id).await.unwrap();
    assert_eq!(d.status, DeviceStatus::Rejected);
    assert!(d.rejected_at.is_some());
    let poll = f.svc.poll_request(Some(&c.secret)).await.unwrap();
    assert_eq!(
        (poll.state.status, poll.clear_request_cookie, poll.token),
        (DeviceRequestStatus::Rejected, true, None)
    );
    assert_eq!(
        f.svc.approve(&id, approve_default()).await.err(),
        Some(AwmError::Conflict("Device is rejected, not pending".into()))
    );
    assert_eq!(
        f.svc
            .poll_request(Some("no-such-secret"))
            .await
            .unwrap()
            .state,
        none_state()
    );
    assert_eq!(f.svc.poll_request(None).await.unwrap().state, none_state());
}

// Ported from devices.test.ts "new device end to end on two hosts: session per host, X-Awm-User, a second callback
// replaces the first"
#[tokio::test]
async fn approved_for_a_user_two_hosts_one_live_session_per_host() {
    let f = fx().await;
    f.sql("INSERT INTO users (id, name, token_hash, role, is_bootstrap, created_at) VALUES ('u1', 'Anna', 'h1', 'member', 0, 't')").await;
    f.sql("INSERT INTO users (id, name, token_hash, role, is_bootstrap, created_at, deactivated_at) VALUES ('u2', 'Gone', 'h2', 'member', 0, 't', 't')").await;
    let c = f.svc.create_request(req("Phone")).await.unwrap();
    let id = c.state.device_id.clone().unwrap();
    assert_eq!(
        f.svc
            .approve(
                &id,
                ApproveDeviceInput {
                    user_id: Some(Some("u2".into()))
                }
            )
            .await
            .err(),
        Some(AwmError::InvalidInput(
            "User not found or deactivated: u2".into()
        ))
    );
    assert_eq!(
        f.svc
            .approve(
                &id,
                ApproveDeviceInput {
                    user_id: Some(Some("nope".into()))
                }
            )
            .await
            .err(),
        Some(AwmError::InvalidInput(
            "User not found or deactivated: nope".into()
        ))
    );
    let d = f
        .svc
        .approve(
            &id,
            ApproveDeviceInput {
                user_id: Some(Some("u1".into())),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        d.user,
        Some(IdName {
            id: "u1".into(),
            name: "Anna".into()
        })
    );
    assert_eq!(d.approved_by, None);
    let token = f
        .svc
        .poll_request(Some(&c.secret))
        .await
        .unwrap()
        .token
        .unwrap();
    let a1 = connect(&f, &id, "cam.home").await;
    assert_eq!(
        f.svc.forward_auth(&cookie(&a1, "cam.home")).await.unwrap(),
        ForwardAuthResult::Ok {
            device_name: "Phone".into(),
            user_name: Some("Anna".into()),
            renew: false,
            via: ForwardAuthVia::Session
        }
    );
    let b = connect(&f, &id, "nas.home").await;
    assert!(ok(&f, cookie(&b, "nas.home")).await);
    // One live session per (device, host): a second callback on A replaces the first.
    let a2 = connect(&f, &id, "cam.home").await;
    assert!(!ok(&f, cookie(&a1, "cam.home")).await);
    assert!(ok(&f, cookie(&a2, "cam.home")).await);
    let list = f.svc.list().await.unwrap();
    let mut live: Vec<&str> = list.devices[0]
        .sessions
        .iter()
        .filter(|s| s.revoked_at.is_none())
        .map(|s| s.host.as_str())
        .collect();
    live.sort_unstable();
    assert_eq!(live, ["cam.home", "nas.home"]);
    assert!(ok(&f, bearer(&token, None)).await);

    // The approving user: the request's user, `Some(None)` = nobody.
    let admin = RequestUser {
        id: "u1".into(),
        name: "Anna".into(),
        role: UserRole::Admin,
        project_scope: None,
    };
    let id2 = f
        .svc
        .create_request(req("Tablet"))
        .await
        .unwrap()
        .state
        .device_id
        .unwrap();
    let d2 = run_as_user(Some(admin.clone()), f.svc.approve(&id2, approve_default()))
        .await
        .unwrap();
    assert_eq!(
        (d2.user.map(|u| u.id), d2.approved_by.map(|u| u.name)),
        (Some("u1".into()), Some("Anna".into()))
    );
    let id3 = f
        .svc
        .create_request(req("Cam"))
        .await
        .unwrap()
        .state
        .device_id
        .unwrap();
    let d3 = run_as_user(
        Some(admin),
        f.svc.approve(
            &id3,
            ApproveDeviceInput {
                user_id: Some(None),
            },
        ),
    )
    .await
    .unwrap();
    assert_eq!(
        (d3.user, d3.approved_by.map(|u| u.id)),
        (None, Some("u1".into()))
    );
}

// Ported from devices.test.ts "revoking one session blocks only that host; the device token and other hosts keep
// working"
#[tokio::test]
async fn revoking_one_session_blocks_only_that_host() {
    let f = fx().await;
    let (id, token, _) = register(&f, "Phone").await;
    let cam = connect(&f, &id, "cam.home").await;
    let nas = connect(&f, &id, "nas.home").await;
    let list = f.svc.list().await.unwrap();
    let sid = list.devices[0]
        .sessions
        .iter()
        .find(|s| s.host == "cam.home")
        .unwrap()
        .id
        .clone();
    f.take_events();
    f.svc.revoke_session(&id, &sid).await.unwrap();
    assert_eq!(f.take_events(), [changed_event(&id)]);
    assert!(!ok(&f, cookie(&cam, "cam.home")).await);
    assert!(ok(&f, cookie(&nas, "nas.home")).await);
    assert!(ok(&f, bearer(&token, None)).await);
    // Revoking again is a no-op without an event; an unknown or foreign session is 404.
    f.svc.revoke_session(&id, &sid).await.unwrap();
    assert!(f.take_events().is_empty());
    assert_eq!(
        f.svc.revoke_session(&id, "nope").await.err(),
        Some(AwmError::NotFound("Device session not found: nope".into()))
    );
    let (other, _, _) = register(&f, "Other").await;
    assert!(f.svc.revoke_session(&other, &sid).await.is_err());
    // The device can connect that host again.
    let again = connect(&f, &id, "cam.home").await;
    assert!(ok(&f, cookie(&again, "cam.home")).await);
}

// Ported from devices.test.ts "stores hashes only: no raw token, session, request secret or code in the tables"
#[tokio::test]
async fn stores_hashes_only() {
    let f = fx().await;
    let (id, token, secret) = register(&f, "Phone").await;
    let rd = "http://cam.home/live?x=1";
    let code = f.svc.mint_code(&id, "cam.home", rd).await.unwrap();
    let session = f
        .svc
        .consume_code(Some(&code), "cam.home", rd, Some("10.0.0.5"))
        .await
        .unwrap()
        .unwrap();
    let mut dump = String::new();
    let hashes: Vec<String> = awm_db::query_scalar(
        "SELECT token_hash FROM devices UNION ALL SELECT token_hash FROM device_sessions UNION ALL SELECT code_hash FROM device_codes",
    )
    .fetch_all(f.svc.ctx.db.pool())
    .await
    .unwrap();
    assert!(hashes.contains(&hash_token(&token)));
    assert!(hashes.contains(&hash_token(&session)));
    assert!(hashes.contains(&hash_token(&code)));
    let secrets_left: i64 =
        awm_db::query_scalar("SELECT count(*) FROM devices WHERE request_secret_hash IS NOT NULL")
            .fetch_one(f.svc.ctx.db.pool())
            .await
            .unwrap();
    assert_eq!(secrets_left, 0);
    dump.push_str(&hashes.join(""));
    for raw in [&token, &session, &secret, &code] {
        assert!(raw.len() > 20);
        assert!(!dump.contains(raw.as_str()));
    }
    let ip: Option<String> = awm_db::query_scalar("SELECT last_ip FROM device_sessions")
        .fetch_one(f.svc.ctx.db.pool())
        .await
        .unwrap();
    assert_eq!(ip.as_deref(), Some("10.0.0.5"));
}

// Ported from devices.test.ts "codes are one-time, expire after the TTL, and bound to host and rd"
#[tokio::test]
async fn codes_are_one_time_expire_and_are_bound_to_host_and_rd() {
    let f = fx().await;
    let (id, _, _) = register(&f, "Phone").await;
    let rd = "http://cam.home/live?x=1";
    let consume = |code: String, host: &'static str, rd: &'static str| {
        let svc = f.svc.clone();
        async move { svc.consume_code(Some(&code), host, rd, None).await.unwrap() }
    };
    // Expiry.
    let expired = f.svc.mint_code(&id, "cam.home", rd).await.unwrap();
    f.advance(DEVICE_CODE_TTL_MS + 1);
    assert_eq!(
        consume(expired, "cam.home", "http://cam.home/live?x=1").await,
        None
    );
    // Bound to the host.
    let for_host = f.svc.mint_code(&id, "cam.home", rd).await.unwrap();
    assert_eq!(
        consume(for_host.clone(), "nas.home", "http://nas.home/live?x=1").await,
        None
    );
    assert_eq!(
        consume(for_host, "nas.home", "http://cam.home/live?x=1").await,
        None
    );
    // Bound to the exact rd.
    let for_rd = f.svc.mint_code(&id, "cam.home", rd).await.unwrap();
    assert_eq!(
        consume(for_rd.clone(), "cam.home", "http://cam.home/other").await,
        None
    );
    // The untouched code still works once (failed attempts did not burn it), then never again.
    assert!(
        consume(for_rd.clone(), "cam.home", "http://cam.home/live?x=1")
            .await
            .is_some()
    );
    assert_eq!(
        consume(for_rd, "cam.home", "http://cam.home/live?x=1").await,
        None
    );
    assert_eq!(
        f.svc
            .consume_code(None, "cam.home", rd, None)
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        f.svc
            .consume_code(Some(""), "cam.home", rd, None)
            .await
            .unwrap(),
        None
    );
    // A revoked device's code is dead.
    let late = f.svc.mint_code(&id, "cam.home", rd).await.unwrap();
    f.svc.revoke(&id).await.unwrap();
    assert_eq!(
        f.svc
            .consume_code(Some(&late), "cam.home", rd, None)
            .await
            .unwrap(),
        None
    );
}

// Ported from devices.test.ts "bearer: only awmd_ device tokens count; anything else is ignored"
#[tokio::test]
async fn bearer_only_awmd_device_tokens_count() {
    let f = fx().await;
    let (id, token, _) = register(&f, "Phone").await;
    let session = connect(&f, &id, "cam.home").await;
    let host = Some("nas.home");
    assert!(ok(&f, bearer(&token, host)).await);
    assert!(!ok(&f, bearer(&token[5..], host)).await);
    assert!(!ok(&f, bearer(&format!("awmd_{}", "x".repeat(43)), host)).await);
    assert!(!ok(&f, bearer(&session, host)).await);
    assert!(!ok(&f, bearer("something-else", host)).await);
    // A garbage bearer does not mask a valid session cookie.
    let both = ForwardAuthInput {
        bearer: Some("something-else".into()),
        ..cookie(&session, "cam.home")
    };
    assert!(ok(&f, both).await);
    // A session cookie without the awms_ prefix or without a host is no credential.
    assert!(!ok(&f, cookie(&session[5..], "cam.home")).await);
    assert!(
        !ok(
            &f,
            ForwardAuthInput {
                session_cookie: Some(session),
                ..Default::default()
            }
        )
        .await
    );
}

// Ported from devices.ts behaviour "last_seen_at / last_ip are written at most once per DEVICE_SEEN_THROTTLE_MS"
#[tokio::test]
async fn forward_auth_throttles_last_seen() {
    let f = fx().await;
    let (id, token, _) = register(&f, "Phone").await;
    let seen = async || {
        let d = f.svc.get(&id).await.unwrap();
        (d.last_seen_at, d.last_ip)
    };
    assert_eq!(seen().await, (None, None));
    let with_ip = |ip: &str| ForwardAuthInput {
        ip: Some(ip.into()),
        ..bearer(&token, None)
    };
    assert!(ok(&f, with_ip("10.0.0.1")).await);
    assert_eq!(
        seen().await,
        (
            Some("2026-10-28T10:00:00.000Z".into()),
            Some("10.0.0.1".into())
        )
    );
    f.advance(DEVICE_SEEN_THROTTLE_MS / 2);
    assert!(ok(&f, with_ip("10.0.0.2")).await);
    assert_eq!(seen().await.1.as_deref(), Some("10.0.0.1"));
    f.advance(DEVICE_SEEN_THROTTLE_MS);
    assert!(ok(&f, bearer(&token, None)).await);
    // no ip given: last_ip stays
    assert_eq!(
        seen().await,
        (
            Some("2026-10-28T10:01:30.000Z".into()),
            Some("10.0.0.1".into())
        )
    );
    f.advance(DEVICE_SEEN_THROTTLE_MS + 1);
    f.svc.touch(&id, Some("10.0.0.3")).await.unwrap();
    assert_eq!(seen().await.1.as_deref(), Some("10.0.0.3"));
}

// Ported from devices.ts behaviour (createRequest guards)
#[tokio::test]
async fn create_request_guards() {
    let f = fx().await;
    assert_eq!(
        f.svc.create_request(req("  ")).await.err(),
        Some(AwmError::InvalidInput("Device name is required".into()))
    );
    let (_, token, _) = register(&f, "Phone").await;
    // An approved device cannot register again; a stale or unknown cookie can.
    let again = CreateRequestInput {
        current_device_token: Some(token.clone()),
        ..req("Phone 2")
    };
    assert_eq!(
        f.svc.create_request(again).await.err(),
        Some(AwmError::Conflict(DEVICE_ALREADY_REGISTERED.into()))
    );
    let stale = CreateRequestInput {
        current_device_token: Some("awmd_gone".into()),
        ..req("Phone 2")
    };
    assert!(f.svc.create_request(stale).await.is_ok());
    // user agent cut to 300 UTF-16 units, ip kept
    let long = CreateRequestInput {
        user_agent: Some("é".repeat(400)),
        ip: Some("10.0.0.9".into()),
        ..req("UA")
    };
    let id = f
        .svc
        .create_request(long)
        .await
        .unwrap()
        .state
        .device_id
        .unwrap();
    let d = f.svc.get(&id).await.unwrap();
    assert_eq!(d.user_agent.unwrap().chars().count(), DEVICE_USER_AGENT_MAX);
    assert_eq!(d.last_ip.as_deref(), Some("10.0.0.9"));
    assert_eq!(clip_utf16("a😀b", 2), "a");
    // pending first, newest first
    let list = f.svc.list().await.unwrap();
    assert_eq!(list.devices.last().unwrap().name, "Phone");
}

// Ported from devices.ts behaviour (DEVICE_PENDING_MAX -> RateLimitedError(…, 60)) and the `onRequest` hook
#[tokio::test]
async fn too_many_pending_is_rate_limited_and_the_hook_fires_after_commit() {
    let f = fx().await;
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let s = seen.clone();
    let off = f
        .svc
        .on_request(move |d| s.lock().unwrap().push(d.name.clone()));
    for i in 0..DEVICE_PENDING_MAX {
        f.svc.create_request(req(&format!("d{i}"))).await.unwrap();
    }
    assert_eq!(seen.lock().unwrap().len(), DEVICE_PENDING_MAX);
    assert_eq!(
        f.svc.create_request(req("one more")).await.err(),
        Some(AwmError::RateLimited {
            message: DEVICE_TOO_MANY_PENDING.into(),
            retry_after_sec: 60
        })
    );
    assert_eq!(seen.lock().unwrap().len(), DEVICE_PENDING_MAX);
    assert_eq!(
        f.svc.pending_count().await.unwrap(),
        DEVICE_PENDING_MAX as i64
    );
    off();
    let first = f.svc.list().await.unwrap().devices.remove(0).id;
    f.svc.reject(&first).await.unwrap();
    f.svc.create_request(req("again")).await.unwrap();
    assert_eq!(seen.lock().unwrap().len(), DEVICE_PENDING_MAX);
}

// Ported from devices.ts behaviour (rename, remove with cascade, sweepCodes, NotFound)
#[tokio::test]
async fn rename_remove_and_sweep() {
    let f = fx().await;
    let (id, _, _) = register(&f, "Phone").await;
    f.svc
        .mint_code(&id, "cam.home", "http://cam.home/")
        .await
        .unwrap();
    connect(&f, &id, "cam.home").await;
    f.take_events();
    assert_eq!(f.svc.rename(&id, "  Pixel ").await.unwrap().name, "Pixel");
    assert_eq!(f.take_events(), [changed_event(&id)]);
    // Codes older than 24 h go; the fresh one stays.
    assert_eq!(f.svc.sweep_codes().await.unwrap(), 0);
    f.advance(DEVICE_CODE_RETENTION_MS as u64 + 1);
    assert_eq!(f.svc.sweep_codes().await.unwrap(), 2);
    f.svc.remove(&id).await.unwrap();
    assert_eq!(f.take_events(), [changed_event(&id)]);
    for q in [
        "SELECT count(*) FROM device_sessions",
        "SELECT count(*) FROM device_codes",
    ] {
        let n: i64 = awm_db::query_scalar(q)
            .fetch_one(f.svc.ctx.db.pool())
            .await
            .unwrap();
        assert_eq!(n, 0, "{q}");
    }
    let nf = Some(AwmError::NotFound(format!("Device not found: {id}")));
    assert_eq!(f.svc.get(&id).await.err(), nf);
    assert_eq!(f.svc.remove(&id).await.err(), nf);
    assert_eq!(f.svc.rename(&id, "x").await.err(), nf);
    assert_eq!(f.svc.reject(&id).await.err(), nf);
    assert!(f.take_events().is_empty());
}
