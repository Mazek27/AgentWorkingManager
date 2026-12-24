//! The socket end to end: a real listener and a tungstenite client over an in-memory database.

use crate::{AppOptions, AppState, router};
use awm_core::auth::config::{AuthConfig, AuthSource};
use awm_core::config::Config;
use awm_core::events::EventBus;
use awm_core::services::Services;
use awm_core::services::context::ServiceContext;
use awm_db::Db;
use awm_shared::model_d::{ServerEvent, ServerEventType};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;
const TOKEN: &str = "0123456789abcdef0123456789abcdef";

struct Live {
    addr: SocketAddr,
    state: Arc<AppState>,
    stop: watch::Sender<bool>,
}

async fn live(token: bool) -> Live {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let port = addr.port().to_string();
    let cfg = Config::from_env(|k| (k == "AWM_PORT").then(|| port.clone()), None).unwrap();
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let services = Services::new(ServiceContext::new(db, EventBus::new())).start();
    let mut o = AppOptions::default();
    if token {
        o.auth = AuthConfig {
            token: Some(TOKEN.into()),
            source: AuthSource::Flag,
            require_loopback: true,
            file_path: None,
        };
    }
    let state = Arc::new(AppState::new(services, &cfg, o));
    let (stop, rx) = watch::channel(false);
    state.ws.set_shutdown(rx);
    let app = router(state.clone()).into_make_service_with_connect_info::<SocketAddr>();
    tokio::spawn(async move { axum::serve(listener, app).await });
    Live { addr, state, stop }
}

impl Live {
    async fn connect(&self, protocol: Option<&str>, token: Option<&str>) -> Ws {
        let mut req = format!("ws://{}/api/ws", self.addr)
            .into_client_request()
            .unwrap();
        if let Some(p) = protocol {
            req.headers_mut()
                .insert("Sec-WebSocket-Protocol", p.parse().unwrap());
        }
        if let Some(t) = token {
            req.headers_mut()
                .insert("Authorization", format!("Bearer {t}").parse().unwrap());
        }
        connect_async(req).await.unwrap().0
    }

    async fn open(&self) -> (Ws, Value) {
        let mut ws = self.connect(Some("awm.v1"), None).await;
        let hello = frame(&mut ws).await;
        assert_eq!(hello["type"], "hello");
        (ws, hello)
    }

    fn emit(&self, t: ServerEventType, project: &str) {
        self.state
            .services
            .ctx()
            .bus
            .emit(&ServerEvent::new(t, project));
    }
}

async fn frame(ws: &mut Ws) -> Value {
    loop {
        let m = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("timed out waiting for a frame")
            .expect("socket ended")
            .expect("socket error");
        if let Message::Text(t) = m {
            return serde_json::from_str(t.as_str()).unwrap();
        }
    }
}

/// The close code the server sends.
async fn close_code(ws: &mut Ws) -> u16 {
    loop {
        match tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("timed out waiting for a close")
        {
            Some(Ok(Message::Close(Some(f)))) => return f.code.into(),
            Some(Ok(_)) => {}
            other => panic!("no close frame: {other:?}"),
        }
    }
}

async fn send(ws: &mut Ws, v: Value) {
    ws.send(Message::Text(v.to_string().into())).await.unwrap();
}

async fn ping(ws: &mut Ws) {
    send(ws, json!({"type": "ping"})).await;
    assert_eq!(frame(ws).await["type"], "pong");
}

fn sub(projects: Value) -> Value {
    json!({"type": "subscribe", "projects": projects, "hints": false})
}

#[tokio::test]
async fn hello_nothing_before_subscribe_then_replay_and_live_events() {
    let l = live(false).await;
    let (mut ws, hello) = l.open().await;
    assert_eq!(hello["v"], 1);
    assert_eq!(hello["features"], json!({"reads": true}));
    ping(&mut ws).await;
    l.emit(ServerEventType::TaskChanged, "p1");
    l.emit(ServerEventType::TaskChanged, "p2");
    ping(&mut ws).await; // nothing was delivered before the subscribe
    send(&mut ws, sub(json!(["p1"]))).await;
    let replayed = frame(&mut ws).await;
    assert_eq!(replayed["type"], "event");
    assert_eq!(replayed["seq"], hello["seq"].as_u64().unwrap() + 1);
    assert_eq!(replayed["event"]["projectId"], "p1");
    ping(&mut ws).await; // p2 is filtered out
    l.emit(ServerEventType::TaskChanged, "p2");
    l.emit(ServerEventType::ProjectChanged, "p2");
    let live = frame(&mut ws).await;
    assert_eq!(live["event"]["type"], "project.changed");
    assert_eq!(live["seq"], hello["seq"].as_u64().unwrap() + 4);
}

#[tokio::test]
async fn resume_replays_resyncs_and_refuses_after_subscribe() {
    let l = live(false).await;
    let (mut first, hello) = l.open().await;
    first.close(None).await.unwrap();
    l.emit(ServerEventType::TaskChanged, "p1");
    let (mut again, _) = l.open().await;
    send(
        &mut again,
        json!({"type": "resume", "instanceId": hello["instanceId"], "seq": hello["seq"]}),
    )
    .await;
    send(&mut again, sub(json!("*"))).await;
    let ev = frame(&mut again).await;
    assert_eq!(ev["event"]["projectId"], "p1");
    send(
        &mut again,
        json!({"type": "resume", "instanceId": hello["instanceId"], "seq": 0}),
    )
    .await;
    assert_eq!(frame(&mut again).await["code"], "resume_after_subscribe");

    let (mut other, _) = l.open().await;
    send(
        &mut other,
        json!({"type": "resume", "instanceId": "other", "seq": 5}),
    )
    .await;
    assert_eq!(
        frame(&mut other).await,
        json!({"type": "resync", "reason": "instance_changed"})
    );
    let (mut ahead, h) = l.open().await;
    send(
        &mut ahead,
        json!({"type": "resume", "instanceId": h["instanceId"], "seq": 2_000_000_000u64}),
    )
    .await;
    assert_eq!(frame(&mut ahead).await["reason"], "seq_out_of_buffer");
}

#[tokio::test]
async fn invalid_frames_get_errors_and_the_socket_stays_open() {
    let l = live(false).await;
    let (mut ws, _) = l.open().await;
    for bad in [
        Message::Text("{nope".into()),
        Message::Text(json!({"type": "nope"}).to_string().into()),
        Message::Text(
            json!({"type": "resume", "instanceId": "x", "seq": -1})
                .to_string()
                .into(),
        ),
        Message::Binary(vec![1, 2, 3].into()),
        Message::Text(format!(r#"{{"type":"ping","pad":"{}"}}"#, "x".repeat(65_537)).into()),
        Message::Text(
            json!({"type": "req", "method": "GET", "path": "/api/health"})
                .to_string()
                .into(),
        ),
    ] {
        ws.send(bad).await.unwrap();
        let f = frame(&mut ws).await;
        assert_eq!(
            (f["type"].as_str(), f["code"].as_str()),
            (Some("error"), Some("invalid_message")),
            "{f}"
        );
    }
    ping(&mut ws).await;
}

#[tokio::test]
async fn reads_over_the_socket_answer_like_rest() {
    let l = live(false).await;
    let (mut ws, _) = l.open().await;
    let ask = |id: &'static str, m: Value| {
        let mut v = json!({"type": "req", "id": id});
        v.as_object_mut()
            .unwrap()
            .extend(m.as_object().unwrap().clone());
        v
    };
    send(
        &mut ws,
        ask("ok", json!({"method": "get", "path": "/api/health"})),
    )
    .await;
    let r = frame(&mut ws).await;
    assert_eq!(
        (r["id"].as_str(), r["status"].as_u64()),
        (Some("ok"), Some(200))
    );
    assert_eq!(r["body"]["name"], "awm");
    for (id, m, status) in [
        (
            "post",
            json!({"method": "POST", "path": "/api/projects"}),
            405,
        ),
        ("out", json!({"method": "GET", "path": "/health"}), 400),
        (
            "dots",
            json!({"method": "GET", "path": "/api/../health"}),
            400,
        ),
        ("ws", json!({"method": "GET", "path": "/api/ws"}), 406),
        (
            "nope",
            json!({"method": "GET", "path": "/api/definitely-not-a-route"}),
            404,
        ),
    ] {
        send(&mut ws, ask(id, m)).await;
        let r = frame(&mut ws).await;
        assert_eq!(
            (r["id"].as_str(), r["status"].as_u64()),
            (Some(id), Some(status)),
            "{r}"
        );
    }
}

#[tokio::test]
async fn close_codes_and_the_socket_cap() {
    let l = live(true).await;
    let mut bare = l.connect(Some("awm.v1"), None).await;
    assert_eq!(close_code(&mut bare).await, 4401);
    let mut none = l.connect(None, Some(TOKEN)).await;
    assert_eq!(close_code(&mut none).await, 1002);
    let mut other = l.connect(Some("something.else"), Some(TOKEN)).await;
    assert_eq!(close_code(&mut other).await, 1002);
    let mut open = Vec::new();
    for _ in 0..8 {
        let mut ws = l.connect(Some("awm.v1"), Some(TOKEN)).await;
        assert_eq!(frame(&mut ws).await["type"], "hello");
        open.push(ws);
    }
    let mut ninth = l.connect(Some("awm.v1"), Some(TOKEN)).await;
    assert_eq!(close_code(&mut ninth).await, 4429);
    assert_eq!(l.state.ws.size(), 8);
    ping(&mut open[0]).await;
}

#[tokio::test]
async fn drain_closes_every_socket_with_1012() {
    let l = live(false).await;
    let (mut a, _) = l.open().await;
    let (mut b, _) = l.open().await;
    send(&mut a, sub(json!("*"))).await;
    l.stop.send(true).unwrap();
    assert_eq!(close_code(&mut a).await, 1012);
    assert_eq!(close_code(&mut b).await, 1012);
}
