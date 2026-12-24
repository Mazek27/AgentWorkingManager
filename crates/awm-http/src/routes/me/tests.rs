//! Tests of the route groups of AWM-745: me, users, invites, config, meta, push, mail, webhooks, github. Ported from
//! `http/routes/*.test.ts`; nothing here reaches an outside host (the push sender, mail dispatcher and GitHub client
//! are local fakes or never called).

use crate::runtimes::{GithubRuntime, MailDeliverNow, MailRuntime, PushRuntime, PushTestSender};
use crate::{AppOptions, AppState, router};
use awm_core::auth::config::{AuthConfig, AuthSource};
use awm_core::config::Config;
use awm_core::errors::AwmError;
use awm_core::events::EventBus;
use awm_core::services::Services;
use awm_core::services::commit_meta::MemoryRatePause;
use awm_core::services::context::{Actor, ServiceContext};
use awm_core::services::mail::MailSmtpSummary;
use awm_core::services::projects::ProjectsService;
use awm_core::services::push::PushTarget;
use awm_core::services::users::UsersService;
use awm_core::services::webhooks::WebhooksService;
use awm_db::{BoxFut, Db};
use awm_integrations::github::{GithubClient, GithubClientOptions};
use awm_shared::model_d::{CreateUserInput, MailDelivery, ServerEvent, UserRole};
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, Method, Request, StatusCode};
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::sync::Arc;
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

async fn fx(with_token: bool) -> Fx {
    let cfg = Config::from_env(|_| None, None).unwrap();
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let services = Services::new(ServiceContext::new(db, EventBus::new())).start();
    let mut o = AppOptions::default();
    if with_token {
        o.auth = AuthConfig {
            token: Some(TOKEN.into()),
            source: AuthSource::Flag,
            require_loopback: false,
            file_path: None,
        };
    }
    let state = Arc::new(AppState::new(services, &cfg, o));
    Fx {
        app: router(state.clone()),
        state,
    }
}

impl Fx {
    async fn send(
        &self,
        method: Method,
        uri: &str,
        bearer: Option<&str>,
        body: Option<Value>,
    ) -> Res {
        let mut b = Request::builder()
            .method(method)
            .uri(uri)
            .header("host", "localhost:4000");
        if let Some(t) = bearer {
            b = b.header("authorization", format!("Bearer {t}"));
        }
        let mut req = match body {
            Some(j) => b
                .header("content-type", "application/json")
                .body(Body::from(j.to_string()))
                .unwrap(),
            None => b.body(Body::empty()).unwrap(),
        };
        // A LAN peer, so that the token (when set) is required and an anonymous request is only the local owner on
        // loopback.
        let peer: SocketAddr = if bearer.is_some() || uri.contains("lan=1") {
            "192.168.1.50:50000"
        } else {
            "127.0.0.1:50000"
        }
        .parse()
        .unwrap();
        req.extensions_mut().insert(ConnectInfo(peer));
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
        self.send(Method::GET, uri, None, None).await
    }
    async fn post(&self, uri: &str, body: Value) -> Res {
        self.send(Method::POST, uri, None, Some(body)).await
    }
    async fn user(&self, name: &str, role: UserRole) -> (String, String) {
        let issued = self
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
    async fn project(&self) -> String {
        let input = serde_json::from_value(json!({"name": "P"})).unwrap();
        self.state
            .services
            .get::<ProjectsService>()
            .create(input, &Actor::default())
            .await
            .unwrap()
            .id
    }
}

// --- config

#[tokio::test]
async fn config_get_and_patch() {
    let f = fx(false).await;
    let r = f.get("/api/config").await;
    assert_eq!(r.status, 200);
    let v = r.json();
    assert_eq!(v["service"], "awm");
    assert_eq!(v["fields"][0]["key"], "staleAfterMin");
    assert_eq!(v["fields"][1]["max"], 3650);
    let r = f
        .send(
            Method::PATCH,
            "/api/config",
            None,
            Some(json!({"archiveAfterDays": 30})),
        )
        .await;
    assert_eq!(r.status, 200);
    assert_eq!(r.json()["fields"][1]["value"], 30);
    let bad = f
        .send(
            Method::PATCH,
            "/api/config",
            None,
            Some(json!({"staleAfterMin": 99999})),
        )
        .await;
    assert_eq!(bad.status, 400);
}

// --- meta

#[tokio::test]
async fn meta_and_health_details() {
    let f = fx(true).await;
    assert_eq!(
        f.send(Method::GET, "/api/meta", None, None).await.status,
        200
    ); // loopback peer
    let r = f.send(Method::GET, "/api/meta?lan=1", None, None).await;
    assert_eq!(r.status, 401);
    let (_, member) = f.user("Ann", UserRole::Member).await;
    let r = f.send(Method::GET, "/api/meta", Some(TOKEN), None).await;
    let m = r.json();
    assert_eq!(m["name"], "awm");
    assert_eq!(m["protocolVersion"], 60);
    assert_eq!(m["features"]["email"], false);
    assert_eq!(m["embeddings"]["enabled"], false);
    assert!(m.get("status").is_none());
    // The server token is the anonymous owner: details are allowed; a member is not.
    let d = f
        .send(Method::GET, "/api/health/details", Some(TOKEN), None)
        .await;
    assert_eq!(d.status, 200);
    assert_eq!(d.headers["cache-control"], "no-store");
    let d = d.json();
    assert_eq!(d["status"], "ok");
    assert_eq!(d["outbox"]["mail"], json!({"pending": 0, "failed": 0}));
    assert_eq!(d["db"]["migrations"]["unknown"], json!([]));
    assert!(d["db"]["migrations"]["applied"].as_i64().unwrap() > 0);
    assert_eq!(d["errors"]["total"], 0);
    assert_eq!(d["email"], json!({"enabled": false}));
    let r = f
        .send(Method::GET, "/api/health/details", Some(&member), None)
        .await;
    assert_eq!(r.status, 403);
    assert_eq!(
        r.json()["error"],
        "Forbidden: only an admin can read the health details"
    );
}

// --- users

#[tokio::test]
async fn users_create_list_patch_token_and_permissions() {
    let f = fx(true).await;
    let r = f
        .send(
            Method::POST,
            "/api/users",
            Some(TOKEN),
            Some(json!({"name": "Ann", "role": "member"})),
        )
        .await;
    assert_eq!(r.status, 201);
    let issued = r.json();
    let (id, tok) = (
        issued["user"]["id"].as_str().unwrap().to_string(),
        issued["token"].as_str().unwrap().to_string(),
    );
    assert!(issued["loginPath"].as_str().unwrap().contains(&tok));
    // Listed without tokens.
    let list = f.send(Method::GET, "/api/users", Some(&tok), None).await;
    assert_eq!(list.status, 200);
    assert_eq!(list.json()[0]["name"], "Ann");
    assert!(!list.text.contains(&tok));
    // A member may not manage users.
    let r = f
        .send(
            Method::POST,
            &format!("/api/users/{id}/token"),
            Some(&tok),
            Some(json!({})),
        )
        .await;
    assert_eq!(r.status, 403);
    assert_eq!(
        r.json()["error"],
        "Forbidden: only an admin can manage users"
    );
    // The owner may.
    let r = f
        .send(
            Method::POST,
            &format!("/api/users/{id}/token"),
            Some(TOKEN),
            None,
        )
        .await;
    assert_eq!(r.status, 200);
    assert_ne!(r.json()["token"], issued["token"]);
    let r = f
        .send(
            Method::PATCH,
            &format!("/api/users/{id}"),
            Some(TOKEN),
            Some(json!({"role": "viewer"})),
        )
        .await;
    assert_eq!(r.status, 200);
    assert_eq!(r.json()["role"], "viewer");
    let r = f
        .send(Method::GET, "/api/users/memberships", Some(TOKEN), None)
        .await;
    assert_eq!(r.status, 200);
    assert!(r.json().is_array());
    // Unknown user: 404.
    let r = f
        .send(
            Method::PATCH,
            "/api/users/nope",
            Some(TOKEN),
            Some(json!({"role": "member"})),
        )
        .await;
    assert_eq!(r.status, 404);
}

// --- me

#[tokio::test]
async fn me_needs_a_user_and_serves_email_feed_and_settings() {
    let f = fx(true).await;
    // The server token is no user: 409.
    let r = f
        .send(Method::GET, "/api/me/notifications", Some(TOKEN), None)
        .await;
    assert_eq!(
        (r.status.as_u16(), r.json()["error"].clone()),
        (409, json!("Notifications need a signed-in user"))
    );
    let (_, tok) = f.user("Ann", UserRole::Viewer).await; // viewers may use /api/me
    let r = f
        .send(
            Method::PUT,
            "/api/me/email",
            Some(&tok),
            Some(json!({"email": "ann@example.com"})),
        )
        .await;
    assert_eq!(r.status, 200);
    assert_eq!(r.json()["email"], "ann@example.com");
    let r = f
        .send(
            Method::PUT,
            "/api/me/email",
            Some(&tok),
            Some(json!({"email": null})),
        )
        .await;
    assert_eq!(r.json()["email"], Value::Null);
    let r = f
        .send(
            Method::GET,
            "/api/me/notifications?limit=5&unread=1",
            Some(&tok),
            None,
        )
        .await;
    assert_eq!(r.status, 200);
    assert_eq!(r.json()["notifications"], json!([]));
    assert_eq!(r.json()["unreadCount"], 0);
    for (q, code) in [
        ("limit=0", 400),
        ("limit=101", 400),
        ("unread=maybe", 400),
        ("kind=nope", 400),
    ] {
        let r = f
            .send(
                Method::GET,
                &format!("/api/me/notifications?{q}"),
                Some(&tok),
                None,
            )
            .await;
        assert_eq!(r.status, code, "{q}");
    }
    let r = f
        .send(
            Method::GET,
            "/api/me/notifications/unread-count",
            Some(&tok),
            None,
        )
        .await;
    assert_eq!(r.json(), json!({"unreadCount": 0}));
    for (body, code) in [
        (json!({"all": true}), 200),
        (json!({"ids": ["x"]}), 200),
        (json!({"ids": []}), 400),
        (json!({"all": false}), 400),
        (json!({}), 400),
    ] {
        let r = f
            .send(
                Method::POST,
                "/api/me/notifications/read",
                Some(&tok),
                Some(body.clone()),
            )
            .await;
        assert_eq!(r.status, code, "{body}");
    }
    let s = f
        .send(
            Method::GET,
            "/api/me/notification-settings",
            Some(&tok),
            None,
        )
        .await;
    assert_eq!(s.status, 200);
    assert!(s.json()["defaults"]["kinds"].is_object());
    // A channel the kind does not allow (`project_digest` is email only by default meta).
    let r = f
        .send(
            Method::PUT,
            "/api/me/notification-settings",
            Some(&tok),
            Some(json!({"kinds": {"projectDigest": {"channels": ["push"]}}})),
        )
        .await;
    assert_eq!(r.status, 400);
    assert!(r.json()["error"].as_str().is_some());
    let r = f
        .send(
            Method::PUT,
            "/api/me/notification-settings",
            Some(&tok),
            Some(json!({"kinds": {"blocked": {"channels": ["inApp", "inApp"]}}})),
        )
        .await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert_eq!(
        r.json()["global"]["kinds"]["blocked"]["channels"],
        json!(["inApp"])
    );
    let p = f.project().await;
    let r = f
        .send(
            Method::PUT,
            &format!("/api/me/notification-settings/projects/{p}"),
            Some(&tok),
            Some(json!({"kinds": {}, "muted": true})),
        )
        .await;
    assert_eq!(r.status, 200);
    assert_eq!(r.json()["projects"][0]["override"]["muted"], true);
    let r = f
        .send(
            Method::DELETE,
            &format!("/api/me/notification-settings/projects/{p}"),
            Some(&tok),
            None,
        )
        .await;
    assert_eq!(r.json()["projects"], json!([]));
}

// --- invites

#[tokio::test]
async fn invites_create_preview_accept_and_revoke() {
    let f = fx(true).await;
    let r = f
        .send(
            Method::POST,
            "/api/invites",
            Some(TOKEN),
            Some(json!({"role": "member"})),
        )
        .await;
    assert_eq!(r.status, 201, "{}", r.text);
    let made = r.json();
    assert_eq!(made["emailed"], false);
    let token = made["token"].as_str().unwrap().to_string();
    assert!(made["linkPath"].as_str().unwrap().contains(&token));
    let list = f.send(Method::GET, "/api/invites", Some(TOKEN), None).await;
    assert_eq!(list.json().as_array().unwrap().len(), 1);
    // Public preview and accept (no credential, from a LAN peer).
    let r = f
        .send(
            Method::GET,
            &format!("/api/invites/{token}?lan=1"),
            None,
            None,
        )
        .await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert_eq!(r.headers["referrer-policy"], "no-referrer");
    let r = f
        .send(
            Method::POST,
            &format!("/api/invites/{token}/accept?lan=1"),
            None,
            Some(json!({"name": "Newbie"})),
        )
        .await;
    assert_eq!(r.status, 201, "{}", r.text);
    let cookie = r.headers["set-cookie"].to_str().unwrap().to_string();
    assert!(cookie.starts_with("awm_token="), "{cookie}");
    assert!(cookie.contains("HttpOnly") && cookie.contains("SameSite=Strict"));
    assert_eq!(r.headers["referrer-policy"], "no-referrer");
    assert_eq!(r.json()["user"]["name"], "Newbie");
    // Used up.
    let r = f
        .send(
            Method::GET,
            &format!("/api/invites/{token}?lan=1"),
            None,
            None,
        )
        .await;
    assert_ne!(r.json()["status"], "pending");
    let id = made["invite"]["id"].as_str().unwrap();
    let r = f
        .send(
            Method::POST,
            &format!("/api/invites/{id}/resend"),
            Some(TOKEN),
            None,
        )
        .await;
    assert_eq!(r.status, 409);
    let r = f
        .send(
            Method::DELETE,
            &format!("/api/invites/{id}"),
            Some(TOKEN),
            None,
        )
        .await;
    assert!(r.status == 200 || r.status == 409, "{}", r.text);
}

// --- push

struct FakeSender {
    fail: bool,
}

impl PushTestSender for FakeSender {
    fn send_test(&self, _t: PushTarget) -> BoxFut<'_, Result<(), String>> {
        let fail = self.fail;
        Box::pin(async move { if fail { Err("410 gone".into()) } else { Ok(()) } })
    }
}

#[tokio::test]
async fn push_is_off_until_the_runtime_is_wired() {
    let f = fx(false).await;
    assert_eq!(
        f.get("/api/push").await.json(),
        json!({"enabled": false, "publicKey": null})
    );
    let sub = json!({"endpoint": "https://push.example.com/abc", "keys": {"p256dh": "k", "auth": "a"}, "kinds": ["blocked"]});
    let r = f.post("/api/push/subscriptions", sub.clone()).await;
    assert_eq!(
        (r.status.as_u16(), r.json()["error"].clone()),
        (503, json!("Web Push is off on this server"))
    );
    assert_eq!(
        f.post(
            "/api/push/test",
            json!({"endpoint": "https://push.example.com/abc"})
        )
        .await
        .status,
        503
    );

    f.state.runtimes.set_push(PushRuntime {
        public_key: "PUB".into(),
        sender: Arc::new(FakeSender { fail: false }),
    });
    assert_eq!(
        f.get("/api/push").await.json(),
        json!({"enabled": true, "publicKey": "PUB"})
    );
    let r = f.post("/api/push/subscriptions", sub.clone()).await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert_eq!(r.json()["endpoint"], "https://push.example.com/abc");
    assert!(r.json().get("keys").is_none());
    let r = f
        .post(
            "/api/push/test",
            json!({"endpoint": "https://push.example.com/abc"}),
        )
        .await;
    assert_eq!(r.status, 200);
    assert_eq!(r.json()["endpoint"], "https://push.example.com/abc");
    // Unknown subscription: 404; a private target and a non-https endpoint are refused.
    assert_eq!(
        f.post(
            "/api/push/test",
            json!({"endpoint": "https://push.example.com/zzz"})
        )
        .await
        .status,
        404
    );
    let mut private = sub.clone();
    private["endpoint"] = json!("https://127.0.0.1/abc");
    let r = f.post("/api/push/subscriptions", private).await;
    assert_eq!(r.status, 400);
    assert!(
        r.json()["error"]
            .as_str()
            .unwrap()
            .starts_with("Push endpoint not allowed: ")
    );
    let mut plain = sub.clone();
    plain["endpoint"] = json!("http://push.example.com/abc");
    assert_eq!(f.post("/api/push/subscriptions", plain).await.status, 400);
    let r = f
        .post(
            "/api/push/unsubscribe",
            json!({"endpoint": "https://push.example.com/abc"}),
        )
        .await;
    assert_eq!((r.status.as_u16(), r.text.as_str()), (204, ""));
}

#[tokio::test]
async fn push_test_failure_is_a_502() {
    let f = fx(false).await;
    f.state.runtimes.set_push(PushRuntime {
        public_key: "PUB".into(),
        sender: Arc::new(FakeSender { fail: true }),
    });
    let sub = json!({"endpoint": "https://push.example.com/abc", "keys": {"p256dh": "k", "auth": "a"}, "kinds": []});
    assert_eq!(f.post("/api/push/subscriptions", sub).await.status, 200);
    let r = f
        .post(
            "/api/push/test",
            json!({"endpoint": "https://push.example.com/abc"}),
        )
        .await;
    assert_eq!(r.status, 502);
    assert_eq!(
        r.json()["error"],
        "The push service rejected the test message: 410 gone"
    );
}

// --- mail

struct FakeMail;

impl MailDeliverNow for FakeMail {
    fn deliver_now<'a>(&'a self, id: &'a str) -> BoxFut<'a, Result<MailDelivery, AwmError>> {
        Box::pin(async move { Err(AwmError::NotFound(format!("fake dispatcher got {id}"))) })
    }
}

#[tokio::test]
async fn mail_status_deliveries_and_test() {
    let f = fx(true).await;
    let r = f.send(Method::GET, "/api/mail", Some(TOKEN), None).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.json()["enabled"], false);
    let r = f
        .send(
            Method::GET,
            "/api/mail/deliveries?limit=10",
            Some(TOKEN),
            None,
        )
        .await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert_eq!(r.json()["deliveries"], json!([]));
    let r = f
        .send(
            Method::GET,
            "/api/mail/deliveries?limit=0",
            Some(TOKEN),
            None,
        )
        .await;
    assert_eq!(r.status, 400);
    let r = f
        .send(
            Method::POST,
            "/api/mail/deliveries/nope/retry",
            Some(TOKEN),
            None,
        )
        .await;
    assert_eq!(r.status, 404);
    let (_, tok) = f.user("Ann", UserRole::Member).await;
    let r = f.send(Method::GET, "/api/mail", Some(&tok), None).await;
    assert_eq!(r.status, 403);
    assert_eq!(
        r.json()["error"],
        "Forbidden: only an admin can manage email"
    );
    // The test mail: 503 off, then 409 without a user / without an address.
    let r = f
        .send(
            Method::POST,
            "/api/me/email/test",
            Some(&tok),
            Some(json!({})),
        )
        .await;
    assert_eq!(r.status, 503);
    assert_eq!(
        r.json()["error"],
        "Email is not configured (set AWM_SMTP_URL)"
    );
    f.state.runtimes.set_mail(MailRuntime {
        config: MailSmtpSummary {
            from: "awm@example.com".into(),
            host: "smtp.example.com".into(),
            port: 587,
            secure: false,
        },
        dispatcher: Arc::new(FakeMail),
    });
    let r = f.send(Method::GET, "/api/mail", Some(TOKEN), None).await;
    assert_eq!(r.json()["enabled"], true);
    assert_eq!(r.json()["host"], "smtp.example.com");
    let r = f
        .send(Method::POST, "/api/me/email/test", Some(TOKEN), None)
        .await;
    assert_eq!(r.status, 409); // the server token is no user
    let r = f
        .send(Method::POST, "/api/me/email/test", Some(&tok), None)
        .await;
    assert_eq!(r.status, 409); // no address
}

// --- webhooks

#[tokio::test]
async fn webhooks_crud_test_and_deliveries_without_a_dispatcher() {
    let f = fx(false).await;
    let pid = f.project().await;
    let input = serde_json::from_value(
        json!({"name": "ci", "url": "https://hooks.example.com/x?token=secret"}),
    )
    .unwrap();
    let hook = f
        .state
        .services
        .get::<WebhooksService>()
        .create(&pid, input, &Actor::default())
        .await
        .unwrap();
    let id = hook.id.clone();
    let r = f.get(&format!("/api/webhooks/{id}")).await;
    assert_eq!(r.status, 200);
    assert!(!r.text.contains("secret"), "the URL is masked: {}", r.text);
    let r = f
        .send(
            Method::PATCH,
            &format!("/api/webhooks/{id}"),
            None,
            Some(json!({"name": "ci2"})),
        )
        .await;
    assert_eq!(r.json()["name"], "ci2");
    let r = f
        .send(
            Method::PATCH,
            &format!("/api/webhooks/{id}"),
            None,
            Some(json!({"url": "http://127.0.0.1/x"})),
        )
        .await;
    assert_eq!(r.status, 400);
    // No dispatcher: the ping stays pending.
    let r = f.post(&format!("/api/webhooks/{id}/test"), json!({})).await;
    assert_eq!(r.status, 200, "{}", r.text);
    let d = r.json();
    assert_eq!(d["status"], "pending");
    let did = d["id"].as_str().unwrap().to_string();
    let r = f
        .get(&format!("/api/webhooks/{id}/deliveries?limit=5"))
        .await;
    assert_eq!(r.json().as_array().unwrap().len(), 1);
    assert_eq!(
        f.get(&format!("/api/webhooks/{id}/deliveries?limit=0"))
            .await
            .status,
        400
    );
    assert_eq!(
        f.get(&format!("/api/webhook-deliveries/{did}"))
            .await
            .status,
        200
    );
    let r = f
        .post(&format!("/api/webhook-deliveries/{did}/retry"), json!({}))
        .await;
    assert!(r.status == 200 || r.status == 409, "{}", r.text);
    assert_eq!(f.get("/api/webhook-deliveries/nope").await.status, 404);
    let r = f
        .send(Method::DELETE, &format!("/api/webhooks/{id}"), None, None)
        .await;
    assert_eq!((r.status.as_u16(), r.text.as_str()), (204, ""));
    assert_eq!(f.get(&format!("/api/webhooks/{id}")).await.status, 404);
}

// --- github

#[tokio::test]
async fn github_status_and_local_routes_without_a_token() {
    let f = fx(false).await;
    let mut opts = GithubClientOptions::default().with_env(&[]);
    opts.gh_token = Arc::new(|| Box::pin(async { None }));
    f.state.runtimes.set_github(GithubRuntime {
        client: Arc::new(GithubClient::new(opts)),
        pause: Arc::new(MemoryRatePause::default()),
    });
    let r = f.get("/api/github/status").await;
    assert_eq!(r.status, 200);
    assert_eq!(r.json()["enabled"], true);
    assert_eq!(r.json()["configured"], false);
    assert!(r.json().get("token").is_none());
    let pid = f.project().await;
    // The project has no repository: 409 before any GitHub call.
    let r = f
        .get(&format!("/api/projects/{pid}/github/issues?limit=5"))
        .await;
    assert_eq!(r.status, 409, "{}", r.text);
    assert_eq!(
        f.get(&format!("/api/projects/{pid}/github/issues?limit=0"))
            .await
            .status,
        400
    );
    let r = f
        .post(
            &format!("/api/projects/{pid}/github/import"),
            json!({"numbers": []}),
        )
        .await;
    assert_eq!(r.status, 400);
    let r = f
        .post(&format!("/api/projects/{pid}/prs/sync"), json!({}))
        .await;
    assert_eq!(r.status, 409, "{}", r.text);
    // Unknown task: 404; refresh without a body is allowed.
    let r = f.post("/api/tasks/nope/prs/refresh", json!({})).await;
    assert_eq!(r.status, 404);
    let r = f
        .send(Method::POST, "/api/tasks/nope/prs/refresh", None, None)
        .await;
    assert_eq!(r.status, 404);
    let r = f.post("/api/tasks/nope/github/export", json!({})).await;
    assert_eq!(r.status, 404);
    let r = f
        .send(Method::DELETE, "/api/tasks/nope/external-ref", None, None)
        .await;
    assert_eq!(r.status, 404);
}
