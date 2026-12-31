//! Ported from `server.test.ts` and `http/{csrf,auth,limits,errors,project-access,request-id}.test.ts` (the guards, in the
//! order `lib.rs` documents) over a test database and `tower::ServiceExt::oneshot`.

use super::*;
use awm_core::auth::config::{AuthSource, generate_token};
use awm_core::events::EventBus;
use awm_core::services::context::{Actor, ServiceContext};
use awm_core::services::projects::ProjectsService;
use awm_core::services::request_user::run_as_user;
use awm_core::services::users::UsersService;
use awm_db::Db;
use awm_shared::model_a::ProjectVisibility;
use awm_shared::model_b::CreateProjectInput;
use awm_shared::model_d::{CreateUserInput, ServerEvent, UserRole};
use axum::body::{Body, to_bytes};
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, Method, Request, StatusCode};
use serde_json::{Value, json};
use std::net::SocketAddr;
use tower::ServiceExt;

const TOKEN: &str = "0123456789abcdef0123456789abcdef";

struct Fx {
    app: Router,
    state: Arc<AppState>,
}

struct Res {
    status: StatusCode,
    headers: HeaderMap,
    text: String,
}

impl Res {
    fn json(&self) -> Value {
        serde_json::from_str(&self.text).unwrap_or(Value::Null)
    }
}

async fn fx_with(env: &[(&str, &str)], tweak: impl FnOnce(&mut AppOptions)) -> Fx {
    let env: Vec<(String, String)> = env
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    let get = move |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
    let cfg = Config::from_env(get, None).unwrap();
    let db: Db<ServerEvent> = awm_db::pgtest::test_db().await;
    let services = Services::new(ServiceContext::new(db, EventBus::new())).start();
    let mut o = AppOptions::default();
    tweak(&mut o);
    let state = Arc::new(AppState::new(services, &cfg, o));
    Fx {
        app: router(state.clone()),
        state,
    }
}

async fn fx() -> Fx {
    fx_with(&[], |_| {}).await
}

fn with_token(o: &mut AppOptions) {
    o.auth = AuthConfig {
        token: Some(TOKEN.into()),
        source: AuthSource::Flag,
        require_loopback: false,
        file_path: None,
    };
}

impl Fx {
    async fn send(
        &self,
        method: Method,
        uri: &str,
        headers: &[(&str, &str)],
        body: Option<Value>,
        peer: &str,
    ) -> Res {
        let mut b = Request::builder()
            .method(method)
            .uri(uri)
            .header("host", "localhost:4000");
        for (k, v) in headers {
            b = b.header(*k, *v);
        }
        let mut req = if let Some(j) = body {
            b.header("content-type", "application/json")
                .body(Body::from(j.to_string()))
                .unwrap()
        } else {
            b.body(Body::empty()).unwrap()
        };
        let addr: SocketAddr = format!("{peer}:50000").parse().unwrap();
        req.extensions_mut().insert(ConnectInfo(addr));
        let res = self.app.clone().oneshot(req).await.unwrap();
        let (parts, body) = res.into_parts();
        let bytes = to_bytes(body, 1 << 20).await.unwrap();
        Res {
            status: parts.status,
            headers: parts.headers,
            text: String::from_utf8_lossy(&bytes).into_owned(),
        }
    }

    async fn get(&self, uri: &str) -> Res {
        self.send(Method::GET, uri, &[], None, "127.0.0.1").await
    }

    /// A request from a LAN peer (not loopback), with extra headers.
    async fn lan(
        &self,
        method: Method,
        uri: &str,
        headers: &[(&str, &str)],
        body: Option<Value>,
    ) -> Res {
        self.send(method, uri, headers, body, "192.168.1.50").await
    }
}

fn bearer(t: &str) -> String {
    format!("Bearer {t}")
}

// Ported from server.test.ts "GET /api/health".
#[tokio::test]
async fn health_matches_the_node_body_with_embeddings_off() {
    let f = fx().await;
    let r = f.get("/api/health").await;
    assert_eq!(r.status, 200);
    assert_eq!(r.headers["cache-control"], "no-store");
    // PostgreSQL also reports its pool (AWM-777).
    let mut body = r.json();
    body.as_object_mut().unwrap().remove("pool");
    assert_eq!(
        body,
        json!({"status": "ok", "name": "awm", "serverVersion": "0.1.0", "protocolVersion": 61,
               "features": {"ws": true, "wsReads": true, "email": false, "agentAuth": "warn"},
               "embeddings": {"enabled": false, "ready": false}})
    );
}

// Ported from server.test.ts "draining health".
#[tokio::test]
async fn draining_only_for_the_ready_probe() {
    let f = fx().await;
    f.state
        .draining
        .store(true, std::sync::atomic::Ordering::Relaxed);
    assert_eq!(f.get("/api/health").await.status, 200);
    let r = f.get("/api/health?ready=1").await;
    assert_eq!(
        (r.status.as_u16(), r.json()["status"].clone()),
        (503, json!("draining"))
    );
}

// Ported from request-id.test.ts.
#[tokio::test]
async fn request_id_is_kept_or_replaced_and_present_on_guard_answers() {
    let f = fx().await;
    let r = f
        .send(
            Method::GET,
            "/api/health",
            &[("x-request-id", "abc.1_-")],
            None,
            "127.0.0.1",
        )
        .await;
    assert_eq!(r.headers["x-request-id"], "abc.1_-");
    let r = f
        .send(
            Method::GET,
            "/api/health",
            &[("x-request-id", "bad id!")],
            None,
            "127.0.0.1",
        )
        .await;
    assert_eq!(r.headers["x-request-id"].to_str().unwrap().len(), 16);
    let req = Request::builder()
        .uri("/api/health")
        .header("host", "evil.example")
        .body(Body::empty())
        .unwrap();
    let res = f.app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), 403);
    assert!(res.headers().contains_key("x-request-id"));
}

// Ported from csrf.test.ts "hostGuard".
#[tokio::test]
async fn host_guard_allows_only_the_allowlist() {
    let f = fx_with(&[("AWM_ALLOWED_HOSTS", "board.home")], |_| {}).await;
    for (host, code) in [
        ("localhost:4000", 200),
        ("LOCALHOST", 200),
        ("127.0.0.1:4000", 200),
        ("[::1]", 200),
        ("board.home", 200),
        ("board.home:4000", 200),
        ("evil.example", 403),
        ("localhost:9999", 403),
    ] {
        let req = Request::builder()
            .uri("/api/health")
            .header("host", host)
            .body(Body::empty())
            .unwrap();
        let res = f.app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status().as_u16(), code, "{host}");
    }
    let req = Request::builder()
        .uri("/api/health")
        .body(Body::empty())
        .unwrap();
    let res = f.app.clone().oneshot(req).await.unwrap();
    let body: Value =
        serde_json::from_slice(&to_bytes(res.into_body(), 1 << 16).await.unwrap()).unwrap();
    assert_eq!(body, json!({"error": "Forbidden host"}));
}

// Ported from csrf.test.ts "originGuard".
#[tokio::test]
async fn origin_guard_refuses_foreign_origins_on_unsafe_methods() {
    let f = fx().await;
    let post = |origin: Option<&'static str>, name: &'static str| {
        let f = &f;
        async move {
            let h: Vec<(&str, &str)> = origin.map(|o| vec![("origin", o)]).unwrap_or_default();
            f.send(
                Method::POST,
                "/api/projects",
                &h,
                Some(json!({"name": name})),
                "127.0.0.1",
            )
            .await
        }
    };
    assert_eq!(
        post(Some("https://evil.example"), "a").await.json(),
        json!({"error": "Forbidden origin"})
    );
    assert_eq!(post(Some("https://evil.example"), "a").await.status, 403);
    assert_eq!(post(Some("http://localhost:4000"), "b").await.status, 201);
    assert_eq!(post(None, "c").await.status, 201);
    // A safe method with a foreign origin passes.
    let r = f
        .send(
            Method::GET,
            "/api/projects",
            &[("origin", "https://evil.example")],
            None,
            "127.0.0.1",
        )
        .await;
    assert_eq!(r.status, 200);
    // WebSocket upgrades with a foreign origin are refused too.
    let r = f
        .send(
            Method::GET,
            "/api/ws",
            &[("origin", "https://evil.example"), ("upgrade", "websocket")],
            None,
            "127.0.0.1",
        )
        .await;
    assert_eq!(r.status, 403);
}

// Ported from server.test.ts "security headers".
#[tokio::test]
async fn security_headers_on_every_answer() {
    let f = fx().await;
    for uri in ["/api/health", "/api/nope", "/"] {
        let r = f.get(uri).await;
        let csp = r.headers["content-security-policy"]
            .to_str()
            .unwrap()
            .to_string();
        assert!(
            csp.contains("frame-ancestors 'none'") && csp.contains("default-src 'self'"),
            "{uri}: {csp}"
        );
        assert_eq!(r.headers["x-content-type-options"], "nosniff", "{uri}");
        assert_eq!(r.headers["x-frame-options"], "DENY", "{uri}");
        assert!(
            !r.headers.contains_key("strict-transport-security"),
            "{uri}"
        );
    }
}

// Ported from server.test.ts "unknown routes" / errors.test.ts.
#[tokio::test]
async fn unknown_routes_and_well_known_are_json_404() {
    let f = fx().await;
    for uri in [
        "/api/nope",
        "/.well-known/oauth-authorization-server",
        "/mcp/x",
    ] {
        let r = f.get(uri).await;
        assert_eq!(
            (r.status.as_u16(), r.json()),
            (404, json!({"error": "Not found"})),
            "{uri}"
        );
    }
}

// Hono answers 404 (not 405 + Allow) for a known path with an unknown method; a preflight carries no `Allow`.
#[tokio::test]
async fn wrong_method_is_404_and_preflight_has_no_allow() {
    let f = fx().await;
    let r = f
        .send(Method::PUT, "/api/health", &[], None, "127.0.0.1")
        .await;
    assert_eq!(
        (r.status.as_u16(), r.json(), r.headers.contains_key("allow")),
        (404, json!({"error": "Not found"}), false)
    );
    let r = f
        .send(Method::OPTIONS, "/api/projects", &[], None, "127.0.0.1")
        .await;
    assert_eq!(
        (r.status.as_u16(), r.headers.contains_key("allow")),
        (204, false)
    );
    assert_eq!(
        r.headers["access-control-allow-methods"],
        "GET,POST,PUT,PATCH,DELETE,OPTIONS"
    );
}

// Ported from auth.test.ts "token guard".
#[tokio::test]
async fn server_token_guards_api_but_not_health_or_loopback() {
    let f = fx_with(&[], with_token).await;
    let r = f.lan(Method::GET, "/api/projects", &[], None).await;
    assert_eq!(r.status, 401);
    assert_eq!(r.headers["www-authenticate"], "Bearer realm=\"awm\"");
    assert_eq!(r.json(), json!({"error": "Unauthorized"}));
    assert_eq!(
        f.lan(Method::GET, "/api/health", &[], None).await.status,
        200
    );
    assert_eq!(
        f.lan(
            Method::GET,
            "/api/projects",
            &[("authorization", &bearer("wrong-token-wrong-token"))],
            None
        )
        .await
        .status,
        401
    );
    assert_eq!(
        f.lan(
            Method::GET,
            "/api/projects",
            &[("authorization", &bearer(TOKEN))],
            None
        )
        .await
        .status,
        200
    );
    assert_eq!(
        f.lan(
            Method::GET,
            "/api/projects",
            &[("authorization", &format!("bearer  {TOKEN} "))],
            None
        )
        .await
        .status,
        200
    );
    // OPTIONS passes the guard (it is the CORS preflight).
    assert_eq!(
        f.lan(Method::OPTIONS, "/api/projects", &[], None)
            .await
            .status,
        204
    );
    // A loopback peer needs no token ...
    assert_eq!(f.get("/api/projects").await.status, 200);
}

// Ported from auth.test.ts "requireLoopback".
#[tokio::test]
async fn loopback_needs_the_token_with_require_loopback() {
    let f = fx_with(&[], |o| {
        with_token(o);
        o.auth.require_loopback = true;
    })
    .await;
    assert_eq!(f.get("/api/projects").await.status, 401);
    assert_eq!(
        f.send(
            Method::GET,
            "/api/projects",
            &[("authorization", &bearer(TOKEN))],
            None,
            "127.0.0.1"
        )
        .await
        .status,
        200
    );
}

// Ported from auth.test.ts "AWM_LOCAL_PEERS" / client-ip: a trusted proxy hop carries the client.
#[tokio::test]
async fn local_peers_and_trusted_proxies_decide_who_is_local() {
    let proxy = client_ip::load_proxy_config(
        |n| match n {
            "AWM_TRUST_PROXY" => Some("172.18.0.0/16".into()),
            "AWM_LOCAL_PEERS" => Some("192.168.1.50".into()),
            _ => None,
        },
        None,
    )
    .unwrap();
    let f = fx_with(&[], |o| {
        with_token(o);
        o.proxy = proxy;
    })
    .await;
    // the peer is a local peer
    assert_eq!(
        f.lan(Method::GET, "/api/projects", &[], None).await.status,
        200
    );
    // behind the trusted proxy the client is the forwarded address (not local): 401
    let r = f
        .send(
            Method::GET,
            "/api/projects",
            &[("x-forwarded-for", "8.8.8.8")],
            None,
            "172.18.0.2",
        )
        .await;
    assert_eq!(r.status, 401);
    // an untrusted peer cannot forge X-Forwarded-For to look local
    let r = f
        .send(
            Method::GET,
            "/api/projects",
            &[("x-forwarded-for", "127.0.0.1")],
            None,
            "8.8.4.4",
        )
        .await;
    assert_eq!(r.status, 401);
}

// Ported from auth.test.ts "POST /api/auth".
#[tokio::test]
async fn login_sets_the_cookie_and_the_cookie_authenticates() {
    let f = fx_with(&[], with_token).await;
    let r = f
        .lan(
            Method::POST,
            "/api/auth",
            &[],
            Some(json!({"token": "nope-nope-nope-nope"})),
        )
        .await;
    assert_eq!(
        (r.status.as_u16(), r.json()),
        (401, json!({"error": "Invalid token"}))
    );
    let r = f.lan(Method::POST, "/api/auth", &[], Some(json!({}))).await;
    assert_eq!(r.status, 400);
    assert_eq!(r.json()["error"], "Validation failed");
    let r = f
        .lan(
            Method::POST,
            "/api/auth",
            &[],
            Some(json!({"token": format!(" {TOKEN} ")})),
        )
        .await;
    assert_eq!(r.status, 204);
    let cookie = r.headers["set-cookie"].to_str().unwrap().to_string();
    assert_eq!(
        cookie,
        format!("awm_token={TOKEN}; Max-Age=2592000; Path=/api; HttpOnly; SameSite=Strict")
    );
    let pair = cookie.split(';').next().unwrap();
    assert_eq!(
        f.lan(Method::GET, "/api/projects", &[("cookie", pair)], None)
            .await
            .status,
        200
    );
    // DELETE signs out (it needs a credential itself).
    assert_eq!(
        f.lan(Method::DELETE, "/api/auth", &[], None).await.status,
        401
    );
    let r = f
        .lan(Method::DELETE, "/api/auth", &[("cookie", pair)], None)
        .await;
    assert_eq!(
        (r.status.as_u16(), r.headers["set-cookie"].to_str().unwrap()),
        (204, "awm_token=; Max-Age=0; Path=/api")
    );
    // `Secure` only behind a trusted https proxy: the same header from an untrusted peer is ignored.
    let r = f
        .lan(
            Method::POST,
            "/api/auth",
            &[("x-forwarded-proto", "https")],
            Some(json!({"token": TOKEN})),
        )
        .await;
    assert!(!r.headers["set-cookie"].to_str().unwrap().contains("Secure"));
    let proxy = client_ip::load_proxy_config(
        |n| (n == "AWM_TRUST_PROXY").then(|| "172.18.0.0/16".into()),
        None,
    )
    .unwrap();
    let f = fx_with(&[], |o| {
        with_token(o);
        o.proxy = proxy;
    })
    .await;
    let r = f
        .send(
            Method::POST,
            "/api/auth",
            &[("x-forwarded-proto", "https")],
            Some(json!({"token": TOKEN})),
            "172.18.0.2",
        )
        .await;
    assert!(
        r.headers["set-cookie"]
            .to_str()
            .unwrap()
            .ends_with("; HttpOnly; Secure; SameSite=Strict")
    );
    // With the server's own TLS the cookie is `Secure` without any proxy.
    let f = fx_with(
        &[("AWM_TLS_CERT", "unread"), ("AWM_TLS_KEY", "unread")],
        with_token,
    )
    .await;
    let r = f
        .lan(
            Method::POST,
            "/api/auth",
            &[],
            Some(json!({"token": TOKEN})),
        )
        .await;
    assert!(
        r.headers["set-cookie"]
            .to_str()
            .unwrap()
            .contains("; Secure;")
    );
}

// Ported from auth.test.ts "POST /api/auth without authentication".
#[tokio::test]
async fn login_is_404_without_token_and_users() {
    let f = fx().await;
    let r = f.get("/api/auth/me").await;
    assert_eq!(
        r.json(),
        json!({"user": null, "authRequired": false, "canManageUsers": true, "canInvite": true})
    );
    let r = f
        .send(
            Method::POST,
            "/api/auth",
            &[],
            Some(json!({"token": "whatever-whatever"})),
            "127.0.0.1",
        )
        .await;
    assert_eq!(
        (r.status.as_u16(), r.json()),
        (
            404,
            json!({"error": "Authentication is not enabled on this server"})
        )
    );
}

async fn mk_user(f: &Fx, name: &str, role: UserRole) -> (String, String) {
    let issued = f
        .state
        .services
        .get::<UsersService>()
        .create(CreateUserInput {
            name: name.into(),
            role,
            email: None,
        })
        .await
        .unwrap();
    (issued.user.id, issued.token)
}

// Ported from users.test.ts "user tokens identify users" and "viewers are read-only".
#[tokio::test]
async fn user_tokens_identify_and_viewers_are_read_only() {
    let f = fx_with(&[], with_token).await;
    let (_, member) = mk_user(&f, "Ann", UserRole::Member).await;
    let (_, viewer) = mk_user(&f, "Vic", UserRole::Viewer).await;
    let me = f
        .lan(
            Method::GET,
            "/api/auth/me",
            &[("authorization", &bearer(&member))],
            None,
        )
        .await;
    assert_eq!(me.status, 200);
    assert_eq!(me.json()["user"]["name"], "Ann");
    let post = |t: &str| {
        let h = [("authorization", bearer(t))];
        let f = &f;
        async move {
            let hs: Vec<(&str, &str)> = h.iter().map(|(k, v)| (*k, v.as_str())).collect();
            f.lan(
                Method::POST,
                "/api/projects",
                &hs,
                Some(json!({"name": "Mine"})),
            )
            .await
        }
    };
    let r = post(&viewer).await;
    assert_eq!(
        (r.status.as_u16(), r.json()),
        (
            403,
            json!({"error": "Forbidden: viewers have read-only access"})
        )
    );
    assert_eq!(
        f.lan(
            Method::GET,
            "/api/projects",
            &[("authorization", &bearer(&viewer))],
            None
        )
        .await
        .status,
        200
    );
    assert_eq!(post(&member).await.status, 201);
    // A viewer may still sign in and out.
    assert_eq!(
        f.lan(
            Method::POST,
            "/api/auth",
            &[],
            Some(json!({"token": viewer}))
        )
        .await
        .status,
        204
    );
}

// Ported from agent-credentials.test.ts: the Bearer suffix is split off when the whole value is no token.
#[tokio::test]
async fn bearer_agent_credential_suffix_is_split_off() {
    let f = fx_with(&[], with_token).await;
    let value = format!("{TOKEN}.agent1.abcdefghijklmnopqrstuv");
    assert_eq!(
        f.lan(
            Method::GET,
            "/api/projects",
            &[("authorization", &bearer(&value))],
            None
        )
        .await
        .status,
        200
    );
    let bad = "wrong-token-wrong-token.agent1.abcdefghijklmnopqrstuv";
    assert_eq!(
        f.lan(
            Method::GET,
            "/api/projects",
            &[("authorization", &bearer(bad))],
            None
        )
        .await
        .status,
        401
    );
}

// Ported from limits.test.ts "rate limiter".
#[tokio::test]
async fn rate_limit_per_ip_with_headers_and_exemptions() {
    let f = fx_with(&[("AWM_RATE_LIMIT", "2")], |_| {}).await;
    let get = |peer: &'static str, uri: &'static str| {
        let f = &f;
        async move { f.send(Method::GET, uri, &[], None, peer).await }
    };
    let r = get("10.0.0.7", "/api/projects").await;
    assert_eq!(
        (
            r.status.as_u16(),
            r.headers["ratelimit-limit"].to_str().unwrap(),
            r.headers["ratelimit-remaining"].to_str().unwrap()
        ),
        (200, "2", "1")
    );
    assert_eq!(get("10.0.0.7", "/api/projects").await.status, 200);
    let r = get("10.0.0.7", "/api/projects").await;
    assert_eq!(r.status, 429);
    assert_eq!(r.json()["error"], "Too many requests");
    assert!(r.json()["details"]["retryAfterSec"].as_u64().unwrap() >= 1);
    assert!(r.headers.contains_key("retry-after"));
    // Another client, the health probe and loopback are not limited.
    assert_eq!(get("10.0.0.8", "/api/projects").await.status, 200);
    assert_eq!(get("10.0.0.7", "/api/health").await.status, 200);
    for _ in 0..5 {
        assert_eq!(get("127.0.0.1", "/api/projects").await.status, 200);
    }
}

// Ported from limits.test.ts "invite limiter has its own budget".
#[tokio::test]
async fn invite_routes_have_their_own_tighter_group() {
    let f = fx_with(&[("AWM_RATE_LIMIT", "1000")], |_| {}).await;
    let mut last = 0;
    for _ in 0..21 {
        last = f
            .send(
                Method::GET,
                "/api/invites/some-token",
                &[],
                None,
                "10.0.0.9",
            )
            .await
            .status
            .as_u16();
    }
    assert_eq!(last, 429);
    assert_eq!(
        f.send(Method::GET, "/api/projects", &[], None, "10.0.0.9")
            .await
            .status,
        200
    );
}

// Ported from limits.test.ts "body limit".
#[tokio::test]
async fn body_limit_answers_413_in_the_rest_shape() {
    let f = fx_with(&[("AWM_MAX_BODY_BYTES", "50")], |_| {}).await;
    let big = json!({"name": "x".repeat(200)});
    let r = f
        .send(Method::POST, "/api/projects", &[], Some(big), "127.0.0.1")
        .await;
    assert_eq!(
        (r.status.as_u16(), r.json()),
        (
            413,
            json!({"error": "Payload too large", "details": {"maxBytes": 50}})
        )
    );
    assert_eq!(
        f.send(
            Method::POST,
            "/api/projects",
            &[],
            Some(json!({"name": "ok"})),
            "127.0.0.1"
        )
        .await
        .status,
        201
    );
    // GET has no body cap; the import path has its own (the larger of the two caps).
    assert_eq!(f.get("/api/projects").await.status, 200);
}

// Ported from validate.test.ts / errors.test.ts.
#[tokio::test]
async fn bodies_are_validated_in_the_node_error_shape() {
    let f = fx().await;
    let raw = |ct: Option<&str>, body: &str| {
        let mut b = Request::builder()
            .method("POST")
            .uri("/api/projects")
            .header("host", "localhost:4000");
        if let Some(c) = ct {
            b = b.header("content-type", c);
        }
        let mut req = b.body(Body::from(body.to_string())).unwrap();
        req.extensions_mut()
            .insert(ConnectInfo("127.0.0.1:1".parse::<SocketAddr>().unwrap()));
        let app = f.app.clone();
        async move {
            let res = app.oneshot(req).await.unwrap();
            let status = res.status().as_u16();
            let v: Value =
                serde_json::from_slice(&to_bytes(res.into_body(), 1 << 16).await.unwrap()).unwrap();
            (status, v)
        }
    };
    assert_eq!(
        raw(None, "{}").await,
        (415, json!({"error": "Expected application/json"}))
    );
    assert_eq!(raw(Some("text/plain"), "{}").await.0, 415);
    let (s, v) = raw(Some("application/json"), "{nope").await;
    assert_eq!((s, v["error"].clone()), (400, json!("Validation failed")));
    assert_eq!(
        v["details"],
        json!([{"code": "custom", "path": [], "message": "Request body must be valid JSON"}])
    );
    assert_eq!(
        raw(
            Some("application/json; charset=utf-8"),
            "{\"name\":\"fine\"}"
        )
        .await
        .0,
        201
    );
    assert_eq!(raw(Some("application/json"), "{}").await.0, 400);
}

// Ported from project-access.test.ts "hidden projects answer 404".
#[tokio::test]
async fn hidden_projects_answer_404_like_unknown_ones() {
    let f = fx_with(&[], with_token).await;
    let (owner_id, owner) = mk_user(&f, "Olga", UserRole::Member).await;
    let (_, other) = mk_user(&f, "Otto", UserRole::Member).await;
    let ru = awm_core::services::request_user::RequestUser {
        id: owner_id,
        name: "Olga".into(),
        role: UserRole::Member,
        project_scope: None,
    };
    let project = run_as_user(Some(ru.clone()), async {
        let p = f
            .state
            .services
            .get::<ProjectsService>()
            .create(
                CreateProjectInput {
                    name: "Secret".into(),
                    key: None,
                    root_path: None,
                    repo_url: None,
                    github_repo: None,
                    description: None,
                },
                &Actor::default(),
            )
            .await
            .unwrap();
        f.state
            .services
            .get::<awm_core::services::access::AccessService>()
            .set_visibility(&p.id, ProjectVisibility::Restricted, &Actor::default())
            .await
            .unwrap();
        p
    })
    .await;
    let uri = format!("/api/projects/{}", project.id);
    assert_eq!(
        f.lan(
            Method::GET,
            &uri,
            &[("authorization", &bearer(&owner))],
            None
        )
        .await
        .status,
        200
    );
    let r = f
        .lan(
            Method::GET,
            &uri,
            &[("authorization", &bearer(&other))],
            None,
        )
        .await;
    assert_eq!(
        (r.status.as_u16(), r.json()),
        (
            404,
            json!({"error": format!("Project not found: {}", project.id)})
        )
    );
    let unknown = f
        .lan(
            Method::GET,
            "/api/projects/nosuchproject",
            &[("authorization", &bearer(&other))],
            None,
        )
        .await;
    assert_eq!(unknown.status, 404);
    // The list shows only what the caller sees.
    let list = f
        .lan(
            Method::GET,
            "/api/projects",
            &[("authorization", &bearer(&other))],
            None,
        )
        .await
        .json();
    assert_eq!(list, json!([]));
    let list = f
        .lan(
            Method::GET,
            "/api/projects",
            &[("authorization", &bearer(&owner))],
            None,
        )
        .await
        .json();
    assert_eq!(list.as_array().unwrap().len(), 1);
}

// The worked example: projects over HTTP end to end.
#[tokio::test]
async fn projects_create_list_get_notes() {
    let f = fx().await;
    let created = f
        .send(
            Method::POST,
            "/api/projects",
            &[],
            Some(json!({"name": "Parity One"})),
            "127.0.0.1",
        )
        .await;
    assert_eq!(created.status, 201);
    let id = created.json()["id"].as_str().unwrap().to_string();
    let list = f.get("/api/projects").await.json();
    assert_eq!(list[0]["id"], id.as_str());
    assert_eq!(
        f.get(&format!("/api/projects/{id}")).await.json()["name"],
        "Parity One"
    );
    assert_eq!(
        f.get(&format!("/api/projects/{id}/notes")).await.status,
        200
    );
    let dup = f
        .send(
            Method::POST,
            "/api/projects",
            &[],
            Some(json!({"name": "parity one"})),
            "127.0.0.1",
        )
        .await;
    assert_eq!(dup.status, 409);
}

// Ported from server.test.ts "static web UI".
#[tokio::test]
async fn static_ui_with_spa_fallback_and_missing_build_page() {
    let missing = fx().await;
    let r = missing.get("/").await;
    assert_eq!(r.status, 200);
    assert!(r.text.contains("AWM server is running"));
    assert_eq!(missing.get("/tasks/1").await.status, 404);

    let dir = std::env::temp_dir().join(format!("awm-http-ui-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("assets")).unwrap();
    std::fs::write(dir.join("index.html"), "<html>spa</html>").unwrap();
    std::fs::write(dir.join("assets/a.js"), "console.log(1)").unwrap();
    std::fs::write(dir.join("sw.js"), "//sw").unwrap();
    let d = dir.clone();
    let f = fx_with(&[], move |o| o.static_dir = Some(d)).await;
    let r = f.get("/").await;
    assert_eq!(
        (r.status.as_u16(), r.text.as_str()),
        (200, "<html>spa</html>")
    );
    assert_eq!(r.headers["content-type"], "text/html; charset=utf-8");
    let r = f.get("/tasks/42").await;
    assert_eq!(r.text, "<html>spa</html>");
    let r = f.get("/assets/a.js").await;
    assert_eq!(
        (r.text.as_str(), r.headers["content-type"].to_str().unwrap()),
        ("console.log(1)", "text/javascript; charset=utf-8")
    );
    assert_eq!(
        r.headers["cache-control"],
        "public, max-age=31536000, immutable"
    );
    // The SPA answers for an asset of another release: caching that page would break the asset's URL for a year.
    let r = f.get("/assets/gone.js").await;
    assert_eq!(r.text, "<html>spa</html>");
    assert!(!r.headers.contains_key("cache-control"));
    assert_eq!(f.get("/sw.js").await.headers["cache-control"], "no-cache");
    // Reserved paths are never the SPA.
    for uri in ["/api/nope", "/.well-known/x", "/mcp/x", "/__awm/x"] {
        assert_eq!(f.get(uri).await.status, 404, "{uri}");
    }
    let r = f
        .send(Method::POST, "/tasks/1", &[], None, "127.0.0.1")
        .await;
    assert_eq!(r.status, 404);
    let _ = std::fs::remove_dir_all(&dir);
}

// Ported from devices.test.ts "forward-auth is public and 401 for an unknown device".
#[tokio::test]
async fn forward_auth_is_public_and_denies_unknown_devices() {
    let f = fx_with(&[], with_token).await;
    let r = f.lan(Method::GET, "/api/forward-auth", &[], None).await;
    assert_eq!(
        (r.status.as_u16(), r.json()),
        (401, json!({"error": "Device not authorized"}))
    );
    assert_eq!(r.headers["cache-control"], "no-store");
    // Device admin routes need an admin: anonymous with a token is nobody.
    let r = f.lan(Method::GET, "/api/devices", &[], None).await;
    assert_eq!(r.status, 401);
    let r = f
        .lan(
            Method::GET,
            "/api/devices",
            &[("authorization", &bearer(TOKEN))],
            None,
        )
        .await;
    assert_eq!(
        (r.status.as_u16(), r.json()),
        (
            403,
            json!({"error": "Forbidden: only an admin can manage devices"})
        )
    );
}

// Ported from devices.test.ts "device request flow".
#[tokio::test]
async fn device_request_flow_sets_the_request_cookie() {
    let f = fx_with(&[], with_token).await;
    let r = f
        .lan(
            Method::POST,
            "/api/devices/request",
            &[],
            Some(json!({"name": "Kitchen tablet"})),
        )
        .await;
    assert_eq!(r.status, 201);
    assert_eq!(r.json()["status"], "pending");
    let cookie = r.headers["set-cookie"].to_str().unwrap().to_string();
    assert!(
        cookie.starts_with("awm_device_request=")
            && cookie.ends_with("; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax"),
        "{cookie}"
    );
    let pair = cookie.split(';').next().unwrap().to_string();
    let r = f
        .lan(
            Method::GET,
            "/api/devices/request",
            &[("cookie", &pair)],
            None,
        )
        .await;
    assert_eq!(
        (r.status.as_u16(), r.json()["status"].clone()),
        (200, json!("pending"))
    );
    assert_eq!(
        f.lan(
            Method::POST,
            "/api/devices/request",
            &[],
            Some(json!({"name": ""}))
        )
        .await
        .status,
        400
    );
}

// Ported from client-ip.test.ts: generated tokens are 43 base64url characters (used by the boot ticket).
#[test]
fn generated_tokens_have_the_node_shape() {
    assert_eq!(generate_token().len(), 43);
}

mod metrics;

#[tokio::test]
async fn wildcard_bind_allows_the_machines_interface_ips() {
    // The address of the default route's interface; `connect` on a UDP socket sends nothing.
    let udp = std::net::UdpSocket::bind("0.0.0.0:0").unwrap();
    udp.connect("192.0.2.1:9").expect("a non-loopback route");
    let ip = udp.local_addr().unwrap().ip().to_string();
    let own = format!("{ip}:4000");
    for (bind, host, code) in [
        ("0.0.0.0", own.as_str(), 200),
        ("0.0.0.0", ip.as_str(), 200),
        ("::", own.as_str(), 200),
        ("0.0.0.0", "evil.example:4000", 403),
        ("0.0.0.0", "192.0.2.1:4000", 403),
        ("127.0.0.1", own.as_str(), 403),
    ] {
        let f = fx_with(&[("AWM_HOST", bind)], |_| {}).await;
        let req = Request::builder()
            .uri("/api/health")
            .header("host", host)
            .body(Body::empty())
            .unwrap();
        let res = f.app.oneshot(req).await.unwrap();
        assert_eq!(res.status().as_u16(), code, "{bind} {host}");
    }
}
