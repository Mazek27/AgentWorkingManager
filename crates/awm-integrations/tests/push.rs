//! Web Push: ported `push.test.ts` cases (VAPID keys, sender, router channel, `webPushSend`) plus cross-checks against
//! values produced by Node's `web-push` (`testdata/push_node_fixture.json`, generated keys only). Receivers are
//! throwaway axum servers on free 127.0.0.1 ports; nothing here reads a real VAPID file or `.env`.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use awm_core::events::EventBus;
use awm_core::services::Services;
use awm_core::services::context::{Actor, ServiceContext};
use awm_core::services::push::PushService;
use awm_core::services::request_user::{RequestUser, run_as_user};
use awm_core::services::tasks::TasksService;
use awm_core::services::watchers::WatchersService;
use awm_core::webhooks::ssrf::WebhookPolicy;
use awm_db::Db;
use awm_integrations::push::sender::{
    PUSH_POLICY, PUSH_TTL_SECONDS, PushError, PushSendFn, Urgency, start_push, web_push_send,
};
use awm_integrations::push::vapid::{
    DEFAULT_VAPID_SUBJECT, VapidKeys, default_vapid_file, load_or_create_vapid,
};
use awm_integrations::ssrf::system_lookup;
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use serde_json::{Value, json};
use web_push_native::jwt_simple::algorithms::{ES256KeyPair, ES256PublicKey};
use web_push_native::jwt_simple::claims::NoCustomClaims;
use web_push_native::jwt_simple::prelude::ECDSAP256PublicKeyLike;
use web_push_native::p256::SecretKey;
use web_push_native::p256::elliptic_curve::sec1::ToSec1Point;
use web_push_native::{Auth, decrypt};

fn fixture() -> Value {
    serde_json::from_str(include_str!("../testdata/push_node_fixture.json")).unwrap()
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap()
}

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "awm-push-{name}-{}-{}",
        std::process::id(),
        B64.encode(rand_bytes())
    ));
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn rand_bytes() -> [u8; 6] {
    let n = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    n.to_le_bytes()[..6].try_into().unwrap()
}

fn no_env(_: &str) -> Option<String> {
    None
}

// --- VAPID keys

// Node `push.test.ts` "generates the file once (0600) and reads it afterwards"
#[test]
fn generates_the_file_once_0600_and_reads_it_afterwards() {
    let dir = tmp("gen");
    let file = dir.join("sub/vapid.json");
    let a = load_or_create_vapid(&file, &no_env).unwrap();
    assert_eq!(a.subject, DEFAULT_VAPID_SUBJECT);
    let text = std::fs::read_to_string(&file).unwrap();
    assert!(
        text.ends_with("}\n"),
        "Node writes JSON.stringify(.., null, 2) + newline"
    );
    let on_disk: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(
        on_disk,
        json!({"publicKey": a.public_key, "privateKey": a.private_key})
    );
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(
        std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
        0o600
    );
    // 32-byte scalar, 65-byte uncompressed point (what `web-push` generates and browsers subscribe to)
    assert_eq!(B64.decode(&a.private_key).unwrap().len(), 32);
    let public = B64.decode(&a.public_key).unwrap();
    assert_eq!((public.len(), public[0]), (65, 4));
    // the public key is the one derived from the private key
    let pair = ES256KeyPair::from_bytes(&B64.decode(&a.private_key).unwrap()).unwrap();
    assert_eq!(
        pair.public_key().public_key().to_bytes_uncompressed(),
        public
    );
    // second start (the other colour) reads the same keys; no temp file is left behind
    let b = load_or_create_vapid(&file, &|k| {
        (k == "AWM_VAPID_SUBJECT").then(|| " https://awm.example ".into())
    })
    .unwrap();
    assert_eq!(
        (b.public_key.as_str(), b.private_key.as_str()),
        (a.public_key.as_str(), a.private_key.as_str())
    );
    assert_eq!(b.subject, "https://awm.example");
    assert_eq!(
        std::fs::read_dir(file.parent().unwrap()).unwrap().count(),
        1
    );
    let _ = std::fs::remove_dir_all(dir);
}

// Node `push.test.ts` "prefers the env keys and touches no file"
#[test]
fn prefers_the_env_keys_and_touches_no_file() {
    let dir = tmp("env");
    let file = dir.join("vapid.json");
    let env = |k: &str| match k {
        "AWM_VAPID_PUBLIC_KEY" => Some(" pub ".to_string()),
        "AWM_VAPID_PRIVATE_KEY" => Some("priv".to_string()),
        _ => None,
    };
    let k = load_or_create_vapid(&file, &env).unwrap();
    assert_eq!(
        (k.public_key.as_str(), k.private_key.as_str()),
        ("pub", "priv")
    );
    assert!(!file.exists());
    // only one of the two: falls through to the file
    let one = |k: &str| (k == "AWM_VAPID_PUBLIC_KEY").then(|| "pub".to_string());
    assert_ne!(load_or_create_vapid(&file, &one).unwrap().public_key, "pub");
    let _ = std::fs::remove_dir_all(dir);
}

// The file of a Node server loads as is: same keys, same subject (existing browser subscriptions keep working).
#[test]
fn a_file_written_by_node_loads_unchanged_and_signs() {
    let fx = fixture();
    let dir = tmp("node");
    let file = dir.join("vapid.json");
    // Node writes `JSON.stringify({publicKey, privateKey}, null, 2)\n`
    std::fs::write(
        &file,
        format!("{}\n", serde_json::to_string_pretty(&fx["vapid"]).unwrap()),
    )
    .unwrap();
    let k = load_or_create_vapid(&file, &no_env).unwrap();
    assert_eq!(k.public_key, s(&fx["vapid"]["publicKey"]));
    assert_eq!(k.private_key, s(&fx["vapid"]["privateKey"]));
    assert_eq!(k.subject, "mailto:awm@localhost");
    // the Rust key pair built from Node's private key has Node's public key
    let pair = ES256KeyPair::from_bytes(&B64.decode(&k.private_key).unwrap()).unwrap();
    assert_eq!(
        B64.encode(pair.public_key().public_key().to_bytes_uncompressed()),
        k.public_key
    );
    // a file that is not a key pair is an error, not a silent regeneration
    std::fs::write(&file, "{\"publicKey\":1}").unwrap();
    assert!(load_or_create_vapid(&file, &no_env).is_err());
    std::fs::write(&file, "nope").unwrap();
    assert!(load_or_create_vapid(&file, &no_env).is_err());
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn default_file_is_next_to_the_database() {
    assert_eq!(
        default_vapid_file("/data/awm.db"),
        PathBuf::from("/data/vapid.json")
    );
}

// --- Node-produced request opens in Rust

// Node's `generateRequestDetails` (fixed UA keys): the aes128gcm body decrypts with `web-push-native`, the VAPID JWT
// verifies against the public key, aud / sub / TTL / urgency are as the contract says.
#[test]
fn a_request_built_by_node_decrypts_and_verifies_in_rust() {
    let fx = fixture();
    let ua = SecretKey::from_slice(&B64.decode(s(&fx["uaPrivate"])).unwrap()).unwrap();
    let auth: Auth = B64.decode(s(&fx["auth"])).unwrap().try_into().unwrap();
    let plain = decrypt(B64.decode(s(&fx["body"])).unwrap(), &ua, &auth).unwrap();
    assert_eq!(String::from_utf8(plain).unwrap(), s(&fx["payload"]));
    let h = &fx["headers"];
    assert_eq!(
        (
            h["TTL"].as_u64(),
            s(&h["Urgency"]),
            s(&h["Content-Encoding"])
        ),
        (Some(86400), "high", "aes128gcm")
    );
    check_vapid(
        s(&h["Authorization"]),
        s(&fx["vapid"]["publicKey"]),
        "https://push.example",
        "mailto:awm@localhost",
        None,
    );
}

/// `vapid t=<jwt>, k=<public key>`: verifies the ES256 signature and the claims.
fn check_vapid(header: &str, public_key: &str, aud: &str, sub: &str, exp_secs: Option<u64>) {
    let (t, k) = header
        .strip_prefix("vapid t=")
        .unwrap()
        .split_once(", k=")
        .unwrap();
    assert_eq!(k, public_key);
    let key = ES256PublicKey::from_bytes(&B64.decode(public_key).unwrap()).unwrap();
    // The fixture's JWT is old: verify it at a moment just before its own `exp`, so the test does not age.
    let payload: Value =
        serde_json::from_slice(&B64.decode(t.split('.').nth(1).unwrap()).unwrap()).unwrap();
    let at = web_push_native::jwt_simple::prelude::VerificationOptions {
        artificial_time: Some(Duration::from_secs(payload["exp"].as_u64().unwrap() - 60).into()),
        ..Default::default()
    };
    let claims = key.verify_token::<NoCustomClaims>(t, Some(at)).unwrap();
    assert_eq!(
        claims
            .audiences
            .unwrap()
            .into_set()
            .into_iter()
            .collect::<Vec<_>>(),
        vec![aud.to_string()]
    );
    assert_eq!(claims.subject.as_deref(), Some(sub));
    // Node's JWT has no `iat` and the fixture is old, so the lifetime is only checked on fresh Rust tokens.
    if let Some(exp_secs) = exp_secs {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let off = claims
            .expires_at
            .unwrap()
            .as_secs()
            .abs_diff(now + exp_secs);
        assert!(off <= 120, "exp is {exp_secs}s from now (off by {off}s)");
    }
}

// --- receiver

type Seen = (String, HeaderMap, Vec<u8>);

#[derive(Clone)]
struct Rx {
    seen: Arc<Mutex<Vec<Seen>>>,
    status: Arc<Mutex<Vec<(String, u16)>>>,
}

async fn receiver(status: &[(&str, u16)]) -> (String, Rx) {
    let rx = Rx {
        seen: Arc::default(),
        status: Arc::new(Mutex::new(
            status.iter().map(|(p, c)| (p.to_string(), *c)).collect(),
        )),
    };
    async fn handler(State(rx): State<Rx>, req: Request) -> StatusCode {
        let (parts, body) = req.into_parts();
        let body = to_bytes(Body::new(body), 1 << 20).await.unwrap().to_vec();
        let path = parts.uri.path().to_string();
        let code = rx
            .status
            .lock()
            .unwrap()
            .iter()
            .find(|(p, _)| *p == path)
            .map_or(201, |(_, c)| *c);
        rx.seen.lock().unwrap().push((path, parts.headers, body));
        StatusCode::from_u16(code).unwrap()
    }
    let app = Router::new().fallback(handler).with_state(rx.clone());
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    (base, rx)
}

const LOCAL: WebhookPolicy = WebhookPolicy {
    allow_private: true,
    self_port: None,
};

fn ua_secret() -> SecretKey {
    SecretKey::from_slice(&[9u8; 32]).unwrap()
}

fn subscription(endpoint: &str) -> Value {
    json!({
        "endpoint": endpoint,
        "keys": {
            "p256dh": B64.encode(ua_secret().public_key().to_sec1_point(false).to_bytes()),
            "auth": B64.encode([7u8; 16]),
        },
    })
}

fn vapid_keys() -> VapidKeys {
    let fx = fixture();
    VapidKeys {
        public_key: s(&fx["vapid"]["publicKey"]).into(),
        private_key: s(&fx["vapid"]["privateKey"]).into(),
        subject: "mailto:awm@localhost".into(),
    }
}

async fn push_target(
    svc: &PushService,
    endpoint: &str,
    kinds: &[&str],
) -> awm_core::services::push::PushTarget {
    let mut v = subscription(endpoint);
    v["kinds"] = json!(kinds);
    svc.subscribe(&serde_json::from_value(v).unwrap())
        .await
        .unwrap();
    svc.target(endpoint).await.unwrap()
}

// --- transport

// Rust-built request: decrypts with the UA key, TTL is one day, Urgency is passed, the VAPID JWT verifies against the
// key file's public key and lasts 12 hours.
#[tokio::test]
async fn the_transport_sends_an_encrypted_vapid_signed_request() {
    let (base, rx) = receiver(&[]).await;
    let send = web_push_send(vapid_keys(), LOCAL, system_lookup());
    let target = fake_target(&format!("{base}/push/abc"));
    send(target, "{\"hello\":\"awm\"}".into(), Urgency::High)
        .await
        .unwrap();
    let (path, h, body) = rx.seen.lock().unwrap().remove(0);
    assert_eq!(path, "/push/abc");
    assert_eq!(h["ttl"], PUSH_TTL_SECONDS.to_string());
    assert_eq!(h["urgency"], "high");
    assert_eq!(h["content-encoding"], "aes128gcm");
    let plain = decrypt(body, &ua_secret(), &[7u8; 16]).unwrap();
    assert_eq!(plain, b"{\"hello\":\"awm\"}");
    // The audience is the push service's scheme and host. Node also keeps a non-default port in it; real push services
    // use 443, so only this local receiver shows the difference (`web-push-native` builds the claim).
    let aud = base.rsplit_once(':').unwrap().0;
    check_vapid(
        h["authorization"].to_str().unwrap(),
        &vapid_keys().public_key,
        aud,
        "mailto:awm@localhost",
        Some(12 * 3600),
    );
}

fn fake_target(endpoint: &str) -> awm_core::services::push::PushTarget {
    let v = subscription(endpoint);
    awm_core::services::push::PushTarget {
        id: "x".into(),
        endpoint: endpoint.into(),
        p256dh: s(&v["keys"]["p256dh"]).into(),
        auth: s(&v["keys"]["auth"]).into(),
        kinds: "[]".into(),
        user_id: None,
        created_at: "t".into(),
        updated_at: "t".into(),
        last_success_at: None,
        last_error: None,
        consecutive_failures: 0,
    }
}

// Node `push.test.ts` "refuses private and loopback IP endpoints before any request"
#[tokio::test]
async fn the_transport_refuses_private_and_loopback_endpoints_before_any_request() {
    let (base, rx) = receiver(&[]).await;
    let send = web_push_send(vapid_keys(), PUSH_POLICY, system_lookup());
    for url in [
        format!("{base}/p"),
        "http://[::1]:9/p".into(),
        "https://10.0.0.1/p".into(),
    ] {
        let err = send(fake_target(&url), "{}".into(), Urgency::Normal)
            .await
            .unwrap_err();
        assert_eq!(err.status, None);
        assert!(
            err.message.contains("blocked") || err.message.contains("not allowed"),
            "{}",
            err.message
        );
    }
    assert!(rx.seen.lock().unwrap().is_empty());
}

#[tokio::test]
async fn an_http_error_carries_its_status_and_a_dead_server_does_not() {
    let (base, _rx) = receiver(&[("/gone", 410), ("/boom", 500)]).await;
    let send = web_push_send(vapid_keys(), LOCAL, system_lookup());
    let gone = send(
        fake_target(&format!("{base}/gone")),
        "{}".into(),
        Urgency::Normal,
    )
    .await
    .unwrap_err();
    assert!(gone.is_gone());
    assert_eq!(
        gone.describe(),
        "HTTP 410: Received unexpected response code"
    );
    let boom = send(
        fake_target(&format!("{base}/boom")),
        "{}".into(),
        Urgency::Normal,
    )
    .await
    .unwrap_err();
    assert!(!boom.is_gone());
    let dead = send(
        fake_target("http://127.0.0.1:1/x"),
        "{}".into(),
        Urgency::Normal,
    )
    .await
    .unwrap_err();
    assert_eq!(dead.status, None);
    // a subscription with unusable keys fails before any request
    let mut bad = fake_target(&format!("{base}/ok"));
    bad.auth = "short".into();
    assert!(send(bad, "{}".into(), Urgency::Normal).await.is_err());
}

// --- sender and router channel

struct Fx {
    s: Arc<Services>,
    push: Arc<PushService>,
}

async fn fx() -> Fx {
    let db = Db::<awm_shared::model_d::ServerEvent>::open(":memory:")
        .await
        .unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let s = Services::new(ctx.clone()).start();
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'bot', 'p1', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'Fix login', 't', 't')",
        "INSERT INTO users (id, name, token_hash, role, created_at) VALUES ('ola', 'Ola', 'h1', 'member', 't')",
    ] {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(sql.to_string()))
            .execute(ctx.db.pool())
            .await
            .unwrap();
    }
    Fx {
        push: s.get::<PushService>(),
        s,
    }
}

type Sent = Arc<Mutex<Vec<(String, Value, Urgency)>>>;

/// A transport that records what it was asked to send; `fail` maps an endpoint to the status it answers with.
fn fake_send(fail: &'static [(&'static str, u16)]) -> (PushSendFn, Sent) {
    let sent: Sent = Arc::default();
    let log = sent.clone();
    let f: PushSendFn = Arc::new(move |t, payload, urgency| {
        let log = log.clone();
        Box::pin(async move {
            log.lock().unwrap().push((
                t.endpoint.clone(),
                serde_json::from_str(&payload).unwrap(),
                urgency,
            ));
            match fail.iter().find(|(e, _)| t.endpoint.ends_with(e)) {
                Some((_, code)) => Err(PushError {
                    status: Some(*code),
                    message: "Received unexpected response code".into(),
                }),
                None => Ok(()),
            }
        })
    });
    (f, sent)
}

fn ep(n: u32) -> String {
    format!("https://push.example/endpoint-{n}")
}

async fn status(f: &Fx, id: &str, status: &str) {
    let t = f.s.get::<TasksService>();
    t.update(
        "t1",
        serde_json::from_value(json!({"status": status})).unwrap(),
        &Actor::agent(id),
    )
    .await
    .unwrap();
}

// Node "sends classified events to the subscriptions of that kind"
#[tokio::test]
async fn sends_classified_events_to_the_subscriptions_of_that_kind() {
    let f = fx().await;
    push_target(&f.push, &ep(1), &["done"]).await;
    push_target(&f.push, &ep(2), &["blocked"]).await;
    let (send, sent) = fake_send(&[]);
    let (sender, _unreg) = start_push(&f.s, send).unwrap();
    status(&f, "a1", "done").await;
    sender.idle().await;
    let got = sent.lock().unwrap().clone();
    assert_eq!(got.len(), 1, "{got:?}");
    assert_eq!(got[0].0, ep(1));
    assert_eq!(got[0].1["kind"], "done");
    assert_eq!(got[0].1["url"], "/projects/p1/tasks/t1");
    assert!(
        got[0].1["body"].as_str().unwrap().contains("demo"),
        "the project name is in the body"
    );
    assert_eq!(got[0].2, Urgency::Normal);
    assert!(
        f.push
            .get(&ep(1))
            .await
            .unwrap()
            .unwrap()
            .last_success_at
            .is_some()
    );
    sender.stop().await;
    // stopped: nothing more is sent
    status(&f, "a1", "blocked").await;
    sender.idle().await;
    assert_eq!(sent.lock().unwrap().len(), 1);
}

// Node "deletes a subscription the push service reports gone and keeps others with the error"
#[tokio::test]
async fn deletes_a_gone_subscription_and_keeps_others_with_the_error() {
    let f = fx().await;
    for n in [1, 2] {
        push_target(&f.push, &ep(n), &["done"]).await;
    }
    let (send, _sent) = fake_send(&[("endpoint-1", 410), ("endpoint-2", 500)]);
    let (sender, _unreg) = start_push(&f.s, send).unwrap();
    status(&f, "a1", "done").await;
    sender.idle().await;
    assert!(f.push.get(&ep(1)).await.unwrap().is_none());
    let kept = f.push.get(&ep(2)).await.unwrap().unwrap();
    assert_eq!(
        kept.last_error.as_deref(),
        Some("HTTP 500: Received unexpected response code")
    );
    sender.stop().await;
}

// Node "user subscriptions get routed notifications after commit; their kinds are ignored; anonymous ones keep kinds"
#[tokio::test]
async fn user_subscriptions_get_routed_notifications_after_commit() {
    let f = fx().await;
    let ola = Some(RequestUser {
        id: "ola".into(),
        name: "Ola".into(),
        role: awm_shared::model_d::UserRole::Member,
        project_scope: None,
    });
    let push = f.push.clone();
    let mut v = subscription(&ep(1));
    v["kinds"] = json!(["done"]); // ignored for a user subscription
    run_as_user(ola.clone(), async move {
        push.subscribe(&serde_json::from_value(v).unwrap())
            .await
            .unwrap()
    })
    .await;
    push_target(&f.push, &ep(2), &["blocked"]).await; // anonymous: legacy path
    assert_eq!(f.push.for_user("ola").await.unwrap().len(), 1);

    let (send, sent) = fake_send(&[]);
    let (sender, _unreg) = start_push(&f.s, send).unwrap();
    let w = f.s.get::<WatchersService>();
    run_as_user(ola, async move { w.watch("t1").await.unwrap() }).await;
    status(&f, "a1", "blocked").await;
    sender.idle().await;
    let mut endpoints: Vec<String> = sent.lock().unwrap().iter().map(|s| s.0.clone()).collect();
    endpoints.sort();
    assert_eq!(endpoints, vec![ep(1), ep(2)]);
    let routed = sent
        .lock()
        .unwrap()
        .iter()
        .find(|s| s.0 == ep(1))
        .unwrap()
        .1
        .clone();
    assert_eq!(routed["kind"], "blocked");
    assert_eq!(routed["url"], "/projects/p1/tasks/t1");
    sender.stop().await;
}

// The channel is registered once (`register_channel` refuses a second push channel).
#[tokio::test]
async fn the_push_channel_registers_once_and_unregisters() {
    let f = fx().await;
    let (send, _) = fake_send(&[]);
    let (sender, unreg) = start_push(&f.s, send.clone()).unwrap();
    assert!(start_push(&f.s, send.clone()).is_err());
    unreg();
    let (again, _unreg) = start_push(&f.s, send).unwrap();
    sender.stop().await;
    again.stop().await;
}

// Node `sendTest`: rejects with the push service's error and records it
#[tokio::test]
async fn send_test_records_the_outcome_and_returns_the_error() {
    let f = fx().await;
    let ok = push_target(&f.push, &ep(1), &[]).await;
    let bad = push_target(&f.push, &ep(2), &[]).await;
    let (send, sent) = fake_send(&[("endpoint-2", 500)]);
    let (sender, _unreg) = start_push(&f.s, send).unwrap();
    sender.send_test(&ok).await.unwrap();
    assert_eq!(sent.lock().unwrap()[0].1["kind"], "test");
    let err = sender.send_test(&bad).await.unwrap_err();
    assert_eq!(err.status, Some(500));
    assert!(
        f.push
            .get(&ep(2))
            .await
            .unwrap()
            .unwrap()
            .last_error
            .is_some()
    );
    tokio::time::sleep(Duration::from_millis(1)).await;
    sender.stop().await;
}
