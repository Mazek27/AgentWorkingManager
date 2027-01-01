//! Route-level checks of the AWM-743 groups (projects, agents, workers, leases, paths, counters, messages, questions,
//! decisions) through the real router over a test database: status codes and the Node JSON shapes.

use crate::{AppOptions, AppState, router};
use awm_core::auth::config::{AuthConfig, AuthSource};
use awm_core::config::Config;
use awm_core::events::EventBus;
use awm_core::services::Services;
use awm_core::services::context::{Actor, ServiceContext};
use awm_core::services::questions::QuestionsService;
use awm_core::services::users::UsersService;
use awm_db::Db;
use awm_shared::model_d::{CreateUserInput, ServerEvent, UserRole};
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::ConnectInfo;
use axum::http::{Method, Request};
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::sync::Arc;
use tower::ServiceExt;

const UI_ORIGIN: (&str, &str) = ("origin", "http://localhost:4000");

struct Fx {
    app: Router,
    state: Arc<AppState>,
}

async fn fx() -> Fx {
    fx_with(AppOptions::default()).await
}

async fn fx_with(options: AppOptions) -> Fx {
    let cfg = Config::from_env(|_: &str| None, None).unwrap();
    let db: Db<ServerEvent> = awm_db::pgtest::test_db().await;
    let services = Services::new(ServiceContext::new(db, EventBus::new())).start();
    let state = Arc::new(AppState::new(services, &cfg, options));
    Fx {
        app: router(state.clone()),
        state,
    }
}

impl Fx {
    async fn call(
        &self,
        m: Method,
        uri: &str,
        agent: Option<&str>,
        body: Option<Value>,
    ) -> (u16, Value) {
        let headers: Vec<_> = agent.map(|a| ("x-awm-agent-id", a)).into_iter().collect();
        self.send(m, uri, &headers, body).await
    }

    /// The web UI: a browser sends `Origin` with every write.
    async fn ui(&self, m: Method, uri: &str, body: Option<Value>) -> (u16, Value) {
        self.send(m, uri, &[UI_ORIGIN], body).await
    }

    async fn send(
        &self,
        m: Method,
        uri: &str,
        headers: &[(&str, &str)],
        body: Option<Value>,
    ) -> (u16, Value) {
        let mut b = Request::builder()
            .method(m)
            .uri(uri)
            .header("host", "localhost:4000");
        for (k, v) in headers {
            b = b.header(*k, *v);
        }
        let mut req = match body {
            Some(j) => b
                .header("content-type", "application/json")
                .body(Body::from(j.to_string()))
                .unwrap(),
            None => b.body(Body::empty()).unwrap(),
        };
        let addr: SocketAddr = "127.0.0.1:50000".parse().unwrap();
        req.extensions_mut().insert(ConnectInfo(addr));
        let res = self.app.clone().oneshot(req).await.unwrap();
        let status = res.status().as_u16();
        let bytes = to_bytes(res.into_body(), 1 << 20).await.unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }
}

#[tokio::test]
async fn project_agent_lease_counter_message_decision_worker_flow() {
    let f = fx().await;
    let (s, reg) = f
        .call(
            Method::POST,
            "/api/agents/register",
            None,
            Some(json!({"name": "a1", "project": "P1"})),
        )
        .await;
    assert_eq!(s, 200, "{reg}");
    let (agent, project) = (
        reg["agentId"].as_str().unwrap().to_string(),
        reg["projectId"].as_str().unwrap().to_string(),
    );

    // projects, notes, agents
    assert_eq!(
        f.call(Method::GET, &format!("/api/projects/{project}"), None, None)
            .await
            .0,
        200
    );
    let (s, n) = f
        .call(
            Method::PUT,
            &format!("/api/projects/{project}/notes"),
            Some(&agent),
            Some(json!({"text": "hello"})),
        )
        .await;
    assert_eq!((s, n["version"].clone()), (200, json!(1)));
    let (s, list) = f.call(Method::GET, "/api/agents", None, None).await;
    assert_eq!((s, list.as_array().unwrap().len()), (200, 1));
    let (s, ctl) = f
        .call(
            Method::POST,
            &format!("/api/agents/{agent}/heartbeat"),
            Some(&agent),
            None,
        )
        .await;
    assert_eq!((s, ctl["paused"].clone()), (200, json!(false)));
    assert_eq!(
        f.call(Method::GET, "/api/agents/nope", None, None).await.0,
        404
    );

    // leases: acquire, list, validation in Node's shape, release
    let base = format!("/api/projects/{project}/leases");
    let (s, acq) = f
        .call(
            Method::POST,
            &format!("{base}/merge-deploy/acquire"),
            Some(&agent),
            Some(json!({})),
        )
        .await;
    assert_eq!((s, acq["acquired"].clone()), (200, json!(true)), "{acq}");
    let (s, bad) = f
        .call(
            Method::POST,
            &format!("{base}/merge-deploy/acquire"),
            Some(&agent),
            Some(json!({"ttlSeconds": 1})),
        )
        .await;
    assert_eq!((s, bad["error"].clone()), (400, json!("Validation failed")));
    assert_eq!(
        f.call(
            Method::POST,
            &format!("{base}/BAD%20NAME/acquire"),
            Some(&agent),
            Some(json!({}))
        )
        .await
        .0,
        400
    );
    assert_eq!(
        f.call(
            Method::POST,
            &format!("{base}/x/acquire"),
            None,
            Some(json!({}))
        )
        .await
        .0,
        400
    );
    let (_, l) = f.call(Method::GET, &base, None, None).await;
    assert_eq!(l["leases"].as_array().unwrap().len(), 1);
    // a renewal by a host process is no heartbeat of the agent; a plain one is
    let seen = async || {
        let (_, l) = f.call(Method::GET, "/api/agents", None, None).await;
        l[0]["lastSeenAt"].clone()
    };
    let before = seen().await;
    for (body, touches) in [
        (json!({"ttlSeconds": 180, "processBound": true}), false),
        (json!({"ttlSeconds": 180}), true),
    ] {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        let (s, r) = f
            .call(
                Method::POST,
                &format!("{base}/merge-deploy/renew"),
                Some(&agent),
                Some(body),
            )
            .await;
        assert_eq!(
            (s, r["state"]["holder"]["ttlSeconds"].clone()),
            (200, json!(180))
        );
        assert_eq!(seen().await != before, touches);
    }
    // another acquisition is a 409 on both; a bad `acquiredAt` never releases
    for (action, at, status) in [
        ("renew", json!("2020-01-01T00:00:00.000Z"), 409),
        ("release", json!("2020-01-01T00:00:00.000Z"), 409),
        ("release", json!(1), 400),
        ("renew", acq["state"]["holder"]["acquiredAt"].clone(), 200),
    ] {
        let (s, r) = f
            .call(
                Method::POST,
                &format!("{base}/merge-deploy/{action}"),
                Some(&agent),
                Some(json!({"acquiredAt": at})),
            )
            .await;
        assert_eq!(s, status, "{action} {r}");
    }
    let (_, rel) = f
        .call(
            Method::POST,
            &format!("{base}/merge-deploy/release"),
            Some(&agent),
            None,
        )
        .await;
    assert_eq!(rel["released"], json!(true));

    // a task, then counters and path reservations
    let (s, t) = f
        .call(
            Method::POST,
            "/api/tasks",
            Some(&agent),
            Some(json!({"projectId": project, "title": "T"})),
        )
        .await;
    if s == 201 || s == 200 {
        let tid = t["id"].as_str().unwrap();
        let (s, r) = f
            .call(
                Method::POST,
                &format!("/api/projects/{project}/counters/migration/reserve"),
                Some(&agent),
                Some(json!({"taskId": tid, "floor": "3"})),
            )
            .await;
        assert_eq!(s, 200, "{r}");
        let (s, c) = f
            .call(
                Method::GET,
                &format!("/api/projects/{project}/counters"),
                None,
                None,
            )
            .await;
        assert_eq!((s, c["counters"].as_array().unwrap().len()), (200, 1));
    }
    assert_eq!(
        f.call(
            Method::GET,
            &format!("/api/projects/{project}/counters?counter=BAD"),
            None,
            None
        )
        .await
        .0,
        400
    );
    assert_eq!(
        f.call(
            Method::GET,
            &format!("/api/projects/{project}/paths"),
            None,
            None
        )
        .await
        .0,
        200
    );

    // messages and decisions
    let (s, m) = f
        .call(
            Method::POST,
            "/api/messages",
            Some(&agent),
            Some(json!({"projectId": project, "text": "hi"})),
        )
        .await;
    assert_eq!(s, 201, "{m}");
    let (s, msgs) = f
        .call(
            Method::GET,
            &format!("/api/projects/{project}/messages"),
            None,
            None,
        )
        .await;
    assert_eq!((s, msgs.as_array().unwrap().len()), (200, 1));
    let (s, d) = f
        .call(
            Method::POST,
            &format!("/api/projects/{project}/decisions"),
            Some(&agent),
            Some(json!({"title": "Use X", "decision": "X", "context": "c"})),
        )
        .await;
    assert_eq!(s, 201, "{d}");
    let did = d["id"].as_str().unwrap();
    assert_eq!(
        f.call(
            Method::GET,
            &format!("/api/decisions/{did}/votes"),
            None,
            None
        )
        .await
        .0,
        200
    );
    assert_eq!(
        f.call(Method::GET, "/api/questions", None, None).await.0,
        200
    );

    // workers
    let (s, w) = f
        .call(
            Method::POST,
            "/api/workers/register",
            None,
            Some(json!({"project": "P1", "host": "H", "slot": 1, "version": "1"})),
        )
        .await;
    assert_eq!(s, 200, "{w}");
    let wid = w["agentId"].as_str().unwrap_or_else(|| panic!("{w}"));
    let (s, ws) = f.call(Method::GET, "/api/workers", None, None).await;
    assert_eq!(
        (s, ws.as_array().unwrap_or_else(|| panic!("{ws}")).len()),
        (200, 1)
    );
    // the header must name the worker itself
    assert_eq!(
        f.call(
            Method::POST,
            &format!("/api/workers/{wid}/stopped"),
            None,
            Some(json!({"reason": "x"}))
        )
        .await
        .0,
        409
    );
    assert_eq!(
        f.call(
            Method::POST,
            &format!("/api/workers/{wid}/stopped"),
            Some(wid),
            Some(json!({"reason": "x"}))
        )
        .await
        .0,
        204
    );
}

/// Owner away: an agent header, even with an unknown id, settles no provisional decision and cannot set `ownerAway`.
#[tokio::test]
async fn owner_away_and_its_decisions_are_for_humans() {
    let f = fx().await;
    let mut agents = Vec::new();
    let mut project = String::new();
    for name in ["asker", "other"] {
        let body = json!({"name": name, "project": "P1"});
        let (s, r) = f
            .call(Method::POST, "/api/agents/register", None, Some(body))
            .await;
        assert_eq!(s, 200, "{r}");
        agents.push(r["agentId"].as_str().unwrap().to_string());
        project = r["projectId"].as_str().unwrap().to_string();
    }
    agents.push("unknown-agent".into());
    let uri = format!("/api/projects/{project}");
    let away = json!({"ownerAway": {"until": null}});
    for a in &agents {
        let r = f.call(Method::PATCH, &uri, Some(a), Some(away.clone()));
        assert_eq!(r.await.0, 403);
    }
    let (s, p) = f.ui(Method::PATCH, &uri, Some(away.clone())).await;
    assert_eq!((s, &p["ownerAway"]), (200, &away["ownerAway"]), "{p}");
    let bad = json!({"ownerAway": {"until": "tomorrow"}});
    assert_eq!(f.ui(Method::PATCH, &uri, Some(bad)).await.0, 400);

    let (s, t) = f
        .call(
            Method::POST,
            "/api/tasks",
            None,
            Some(json!({"projectId": project, "title": "T"})),
        )
        .await;
    assert_eq!(s, 201, "{t}");
    let input = json!({"question": "Which?", "options": ["A", "B"], "kind": "decision", "recommended": "A"});
    let q = f
        .state
        .services
        .get::<QuestionsService>()
        .ask(
            t["id"].as_str().unwrap(),
            serde_json::from_value(input).unwrap(),
            &Actor::agent(&agents[0]),
        )
        .await
        .unwrap()
        .question;
    let answer = format!("/api/questions/{}/answer", q.id);
    for a in &agents {
        for text in ["A", "B"] {
            let body = json!({"answer": text});
            let (s, r) = f.call(Method::POST, &answer, Some(a), Some(body)).await;
            assert_eq!(s, 403, "{r}");
        }
    }
    let list = "/api/questions?status=provisional";
    let (_, l) = f.call(Method::GET, list, None, None).await;
    assert_eq!(l.as_array().unwrap().len(), 1);
    let (s, r) = f
        .ui(Method::POST, &answer, Some(json!({"answer": "B"})))
        .await;
    assert_eq!((s, &r["provisional"]), (200, &json!("overturned")), "{r}");
}

/// Standing grants over REST: a human creates, lists and revokes; any agent header, even an unknown id, gets 403.
#[tokio::test]
async fn grants_are_for_humans() {
    let f = fx().await;
    let body = json!({"name": "a1", "project": "P1"});
    let (_, r) = f
        .call(Method::POST, "/api/agents/register", None, Some(body))
        .await;
    let project = r["projectId"].as_str().unwrap();
    let agents = [r["agentId"].as_str().unwrap(), "unknown-agent"];
    let uri = format!("/api/projects/{project}/grants");
    let decisions = format!("/api/projects/{project}/decisions");
    let live = format!("{decisions}?grants=live");
    let body =
        json!({"topic": " run-budget ", "limits": "5 USD", "validUntil": "2999-01-01T00:00:00Z"});
    let (s, g) = f.ui(Method::POST, &uri, Some(body.clone())).await;
    assert_eq!(s, 201, "{g}");
    assert_eq!(
        g["grant"],
        json!({"topic": "run-budget", "limits": "5 USD", "validUntil": "2999-01-01T00:00:00Z", "revokedAt": null, "live": true})
    );
    let revoke = format!("/api/decisions/{}/revoke", g["id"].as_str().unwrap());
    let one = format!("/api/decisions/{}", g["id"].as_str().unwrap());
    // `grant` fields on the ordinary decision routes make no grant.
    let plain = json!({"title": "T", "decision": "D", "status": "accepted", "topic": "x", "validUntil": "2999-01-01T00:00:00Z", "grant": g["grant"]});
    let replace =
        json!({"title": "T", "decision": "D", "status": "accepted", "supersedesId": g["id"]});
    for a in agents {
        for (method, uri, body) in [
            (Method::POST, &uri, Some(body.clone())),
            (Method::POST, &revoke, None),
            (Method::PATCH, &one, Some(json!({"decision": "No limits"}))),
            (Method::POST, &decisions, Some(replace.clone())),
        ] {
            let (s, r) = f.call(method, uri, Some(a), body).await;
            assert_eq!(s, 403, "{uri} {r}");
        }
        let r = f.call(Method::POST, &decisions, Some(a), Some(plain.clone()));
        let (s, d) = r.await;
        assert_eq!((s, &d["grant"]), (201, &json!(null)), "{d}");
    }
    let (_, l) = f.call(Method::GET, &live, None, None).await;
    assert_eq!(l.as_array().unwrap().len(), 1, "{l}");
    for bad in [
        json!({"topic": "x", "validUntil": "2020-01-01T00:00:00Z"}),
        json!({"topic": "x", "validUntil": "tomorrow"}),
        json!({"topic": "x"}),
        json!({"validUntil": "2999-01-01T00:00:00Z"}),
    ] {
        let (s, r) = f.ui(Method::POST, &uri, Some(bad)).await;
        assert_eq!(s, 400, "{r}");
    }
    let (s, r) = f.ui(Method::POST, &revoke, None).await;
    assert_eq!((s, &r["grant"]["live"]), (200, &json!(false)), "{r}");
    assert_eq!(f.ui(Method::POST, &revoke, None).await.0, 409);
    let (_, l) = f.call(Method::GET, &live, None, None).await;
    assert_eq!(l, json!([]));
}

/// Every human-only action, in each auth mode: only a browser request (`Origin`) without any agent identity passes.
#[tokio::test]
async fn human_only_actions_need_a_browser_in_every_auth_mode() {
    const TOKEN: &str = "server-token-0123456789";
    for (mode, token, require_loopback) in [
        ("off", None, false),
        ("token", Some(TOKEN), false),
        ("token-loopback", Some(TOKEN), true),
    ] {
        let options = AppOptions {
            auth: AuthConfig {
                token: token.map(Into::into),
                source: token.map_or(AuthSource::None, |_| AuthSource::Env),
                require_loopback,
                file_path: None,
            },
            ..Default::default()
        };
        let f = fx_with(options).await;
        let user = f
            .state
            .services
            .get::<UsersService>()
            .create(CreateUserInput {
                name: "Ann".into(),
                role: UserRole::Admin,
                email: None,
            })
            .await
            .unwrap()
            .token;
        let bearer = format!("Bearer {TOKEN}");
        let user_bearer = format!("Bearer {user}");
        let user_cookie = format!("awm_token={user}");
        let setup = [("authorization", bearer.as_str())];
        let body = json!({"name": "a1", "project": "P1"});
        let (s, r) = f
            .send(Method::POST, "/api/agents/register", &setup, Some(body))
            .await;
        assert_eq!(s, 200, "{mode} {r}");
        let agent = r["agentId"].as_str().unwrap();
        let project = format!("/api/projects/{}", r["projectId"].as_str().unwrap());
        let body = json!({"projectId": r["projectId"], "title": "T"});
        let (s, t) = f.send(Method::POST, "/api/tasks", &setup, Some(body)).await;
        assert_eq!(s, 201, "{mode} {t}");

        let auth = ("authorization", bearer.as_str());
        let user_auth = ("authorization", user_bearer.as_str());
        let cookie = ("cookie", user_cookie.as_str());
        let named = ("x-awm-agent-id", agent);
        let unknown = ("x-awm-agent-id", "unknown-agent");
        let secret = ("x-awm-agent-secret", "not-a-real-secret");
        let refused: [&[(&str, &str)]; 7] = [
            &[],
            &[auth],
            &[user_auth],
            &[cookie],
            &[auth, UI_ORIGIN, named],
            &[auth, UI_ORIGIN, unknown],
            &[auth, UI_ORIGIN, secret],
        ];
        // Without a credential the auth guard answers first when loopback is not exempt.
        let denied = |h: &[(&str, &str)]| {
            if h.is_empty() && require_loopback {
                401
            } else {
                403
            }
        };
        let browser = [cookie, UI_ORIGIN];

        let away = json!({"ownerAway": {"until": null}});
        for h in refused {
            let (s, r) = f.send(Method::PATCH, &project, h, Some(away.clone())).await;
            assert_eq!(s, denied(h), "{mode} ownerAway {h:?} {r}");
        }
        // An ordinary field stays open to scripts.
        let plain = json!({"description": "d"});
        let r = f.send(Method::PATCH, &project, &setup, Some(plain));
        assert_eq!(r.await.0, 200, "{mode}");
        let r = f.send(Method::PATCH, &project, &browser, Some(away));
        assert_eq!(r.await.0, 200, "{mode}");

        let input = json!({"question": "Which?", "options": ["A", "B"], "kind": "decision", "recommended": "A"});
        let q = f
            .state
            .services
            .get::<QuestionsService>()
            .ask(
                t["id"].as_str().unwrap(),
                serde_json::from_value(input).unwrap(),
                &Actor::agent(agent),
            )
            .await
            .unwrap()
            .question;
        let answer = format!("/api/questions/{}/answer", q.id);
        let grants = format!("{project}/grants");
        let grant = json!({"topic": "x", "validUntil": "2999-01-01T00:00:00Z"});
        for h in refused {
            for text in ["A", "B"] {
                let body = json!({"answer": text});
                let (s, r) = f.send(Method::POST, &answer, h, Some(body)).await;
                assert_eq!(s, denied(h), "{mode} answer {h:?} {r}");
            }
            let (s, r) = f.send(Method::POST, &grants, h, Some(grant.clone())).await;
            assert_eq!(s, denied(h), "{mode} grant {h:?} {r}");
        }
        let body = json!({"answer": "A"});
        let (s, r) = f.send(Method::POST, &answer, &browser, Some(body)).await;
        assert_eq!((s, &r["provisional"]), (200, &json!("confirmed")), "{mode}");
        let (s, g) = f.send(Method::POST, &grants, &browser, Some(grant)).await;
        assert_eq!(s, 201, "{mode} {g}");

        let one = format!("/api/decisions/{}", g["id"].as_str().unwrap());
        let revoke = format!("{one}/revoke");
        let decisions = format!("{project}/decisions");
        let edit = json!({"decision": "No limits"});
        let replace =
            json!({"title": "T", "decision": "D", "status": "accepted", "supersedesId": g["id"]});
        for h in refused {
            for (m, uri, body) in [
                (Method::POST, &revoke, None),
                (Method::PATCH, &one, Some(edit.clone())),
                (Method::POST, &decisions, Some(replace.clone())),
            ] {
                let (s, r) = f.send(m, uri, h, body).await;
                assert_eq!(s, denied(h), "{mode} {uri} {h:?} {r}");
            }
        }
        let (s, r) = f.send(Method::POST, &revoke, &browser, None).await;
        assert_eq!((s, &r["grant"]["live"]), (200, &json!(false)), "{mode} {r}");
    }
}

#[tokio::test]
async fn delete_project_is_admin_ui_only_and_only_for_empty_projects() {
    let f = fx().await;
    let (s, reg) = f
        .call(
            Method::POST,
            "/api/agents/register",
            None,
            Some(json!({"name": "a1", "project": "P1"})),
        )
        .await;
    assert_eq!(s, 200, "{reg}");
    let agent = reg["agentId"].as_str().unwrap();
    let project = reg["projectId"].as_str().unwrap();
    let uri = format!("/api/projects/{project}");

    let (s, e) = f.call(Method::DELETE, &uri, Some(agent), None).await;
    assert_eq!(
        (s, e["error"].clone()),
        (403, json!("Only an admin can delete a project"))
    );
    assert_eq!(f.call(Method::GET, &uri, None, None).await.0, 200);
    assert_eq!(
        f.call(Method::DELETE, "/api/projects/nope", None, None)
            .await
            .0,
        404
    );

    let (s, _) = f
        .call(
            Method::PUT,
            &format!("{uri}/notes"),
            None,
            Some(json!({"text": "keep"})),
        )
        .await;
    assert_eq!(s, 200);
    let (s, e) = f.call(Method::DELETE, &uri, None, None).await;
    assert_eq!(
        (s, e["error"].clone()),
        (
            409,
            json!("Project \"P1\" is not empty, it still has: project notes")
        )
    );
    assert_eq!(f.call(Method::GET, &uri, None, None).await.0, 200);

    let (s, _) = f
        .call(
            Method::PUT,
            &format!("{uri}/notes"),
            None,
            Some(json!({"text": ""})),
        )
        .await;
    assert_eq!(s, 200);
    assert_eq!(f.call(Method::DELETE, &uri, None, None).await.0, 204);
    let (s, list) = f.call(Method::GET, "/api/projects", None, None).await;
    assert_eq!((s, list), (200, json!([])));
}

#[tokio::test]
async fn delete_project_is_refused_for_a_user_who_cannot_manage_users() {
    let cfg = Config::from_env(|_: &str| None, None).unwrap();
    let db: Db<ServerEvent> = awm_db::pgtest::test_db().await;
    let services = Services::new(ServiceContext::new(db, EventBus::new())).start();
    let o = AppOptions {
        auth: AuthConfig {
            token: Some("0123456789abcdef0123456789abcdef".into()),
            source: AuthSource::Flag,
            require_loopback: false,
            file_path: None,
        },
        ..Default::default()
    };
    let state = Arc::new(AppState::new(services, &cfg, o));
    let member = state
        .services
        .get::<UsersService>()
        .create(CreateUserInput {
            name: "Ann".into(),
            role: UserRole::Member,
            email: None,
        })
        .await
        .unwrap()
        .token;
    let project = state
        .services
        .get::<awm_core::services::projects::ProjectsService>()
        .create(
            serde_json::from_value(json!({"name": "P"})).unwrap(),
            &Default::default(),
        )
        .await
        .unwrap()
        .id;
    let app = router(state.clone());
    let mut req = Request::builder()
        .method(Method::DELETE)
        .uri(format!("/api/projects/{project}"))
        .header("host", "localhost:4000")
        .header("authorization", format!("Bearer {member}"))
        .body(Body::empty())
        .unwrap();
    let addr: SocketAddr = "192.168.1.50:50000".parse().unwrap();
    req.extensions_mut().insert(ConnectInfo(addr));
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status().as_u16(), 403);
    let body: Value =
        serde_json::from_slice(&to_bytes(res.into_body(), 1 << 20).await.unwrap()).unwrap();
    assert_eq!(body["error"], "Only an admin can delete a project");
    state
        .services
        .get::<awm_core::services::projects::ProjectsService>()
        .must_get(&project)
        .await
        .unwrap();
}

#[tokio::test]
async fn park_routes_are_the_agents_own_and_a_wake_is_claimed_once() {
    let f = fx().await;
    let register = async |name: &str| {
        let (s, reg) = f
            .call(
                Method::POST,
                "/api/agents/register",
                None,
                Some(json!({"name": name, "project": "P1"})),
            )
            .await;
        assert_eq!(s, 200, "{reg}");
        (
            reg["agentId"].as_str().unwrap().to_string(),
            reg["projectId"].as_str().unwrap().to_string(),
        )
    };
    let (a, project) = register("alice").await;
    let (b, _) = register("bob").await;
    let (s, task) = f
        .call(
            Method::POST,
            "/api/tasks",
            None,
            Some(json!({"projectId": project, "title": "T"})),
        )
        .await;
    assert_eq!(s, 201, "{task}");
    let id = task["id"].as_str().unwrap().to_string();
    let claim = format!("/api/tasks/{id}/claim");
    let (s, v) = f.call(Method::POST, &claim, Some(&a), None).await;
    assert_eq!(s, 200, "{v}");

    let park = format!("/api/agents/{a}/park");
    let body = json!({"taskId": task["key"], "kind": "command", "target": "tests", "resume": "go on",
        "sessionId": "s1", "deadline": "2099-01-01T00:00:00Z"});
    for other in [None, Some(b.as_str())] {
        let (s, v) = f.call(Method::PUT, &park, other, Some(body.clone())).await;
        assert_eq!(s, 403, "{v}");
    }
    let (s, v) = f
        .call(Method::PUT, &park, Some(&a), Some(json!({"taskId": id})))
        .await;
    assert_eq!(s, 400, "{v}");
    let (s, parked) = f
        .call(Method::PUT, &park, Some(&a), Some(body.clone()))
        .await;
    assert_eq!(
        (s, parked["taskId"].as_str()),
        (200, Some(id.as_str())),
        "{parked}"
    );

    // the list carries the park without resume and ids, the detail with them
    let (_, list) = f
        .call(
            Method::GET,
            &format!("/api/projects/{project}/tasks"),
            None,
            None,
        )
        .await;
    let item = &list[0]["parked"][0];
    assert_eq!(item["agentName"], "alice", "{list}");
    assert!(item.get("resume").is_none() && item.get("sessionId").is_none());
    let (_, detail) = f
        .call(Method::GET, &format!("/api/tasks/{id}"), None, None)
        .await;
    assert_eq!(detail["parked"][0]["resume"], "go on", "{detail}");

    let wake = format!("{park}/wake");
    let claim_wake = json!({"since": parked["since"], "sessionId": "s1"});
    for other in [None, Some(b.as_str())] {
        let (s, v) = f
            .call(Method::POST, &wake, other, Some(claim_wake.clone()))
            .await;
        assert_eq!(s, 403, "{v}");
    }
    let (s, v) = f
        .call(Method::POST, &wake, Some(&a), Some(claim_wake.clone()))
        .await;
    assert_eq!((s, v["resume"].as_str()), (200, Some("go on")), "{v}");
    let (s, v) = f
        .call(Method::POST, &wake, Some(&a), Some(claim_wake))
        .await;
    assert_eq!(s, 409, "{v}");
    assert!(!v.to_string().contains("go on"), "{v}");

    assert_eq!(f.call(Method::DELETE, &park, Some(&b), None).await.0, 403);
    // another agent takes the released task over: its claim result carries the record it removed
    let (s, v) = f
        .call(Method::PUT, &park, Some(&a), Some(body.clone()))
        .await;
    assert_eq!(s, 200, "{v}");
    awm_db::query(
        "UPDATE agents SET stale_at = '2000-01-01T00:00:00.000Z', \
         last_seen_at = '2000-01-01T00:00:00.000Z' WHERE name = 'alice'",
    )
    .execute(f.state.services.ctx().db.pool())
    .await
    .unwrap();
    let (s, won) = f.call(Method::POST, &claim, Some(&b), None).await;
    assert_eq!(
        (s, won["parked"][0]["resume"].as_str()),
        (200, Some("go on")),
        "{won}"
    );
    let (_, detail) = f
        .call(Method::GET, &format!("/api/tasks/{id}"), None, None)
        .await;
    assert!(detail.get("parked").is_none(), "{detail}");
    for _ in 0..2 {
        assert_eq!(f.call(Method::DELETE, &park, Some(&a), None).await.0, 204);
    }
}

/// A restricted user cannot park against, probe or wake anything of a project hidden from them.
#[tokio::test]
async fn park_routes_hide_the_tasks_and_agents_of_a_hidden_project() {
    let db: Db<ServerEvent> = awm_db::pgtest::test_db().await;
    let services = Services::new(ServiceContext::new(db, EventBus::new())).start();
    let cfg = Config::from_env(|_: &str| None, None).unwrap();
    let admin = "0123456789abcdef0123456789abcdef";
    let o = AppOptions {
        auth: AuthConfig {
            token: Some(admin.into()),
            source: AuthSource::Flag,
            require_loopback: false,
            file_path: None,
        },
        ..Default::default()
    };
    let state = Arc::new(AppState::new(services, &cfg, o));
    let member = state
        .services
        .get::<UsersService>()
        .create(CreateUserInput {
            name: "Ann".into(),
            role: UserRole::Member,
            email: None,
        })
        .await
        .unwrap()
        .token;
    let app = router(state.clone());
    let call = async |token: &str, m: Method, uri: &str, agent: Option<&str>, body: Value| {
        let mut b = Request::builder()
            .method(m)
            .uri(uri)
            .header("host", "localhost:4000")
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json");
        if let Some(a) = agent {
            b = b.header("x-awm-agent-id", a);
        }
        let mut req = b.body(Body::from(body.to_string())).unwrap();
        let addr: SocketAddr = "192.168.1.50:50000".parse().unwrap();
        req.extensions_mut().insert(ConnectInfo(addr));
        let res = app.clone().oneshot(req).await.unwrap();
        let status = res.status().as_u16();
        let bytes = to_bytes(res.into_body(), 1 << 20).await.unwrap();
        (
            status,
            serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null),
        )
    };
    let mut ids = Vec::new();
    for (name, project) in [("open-agent", "Shown"), ("hidden-agent", "Hidden")] {
        let body = json!({"name": name, "project": project});
        let (s, r) = call(admin, Method::POST, "/api/agents/register", None, body).await;
        assert_eq!(s, 200, "{r}");
        ids.push((
            r["agentId"].as_str().unwrap().to_string(),
            r["projectId"].as_str().unwrap().to_string(),
        ));
    }
    let (shown, hidden) = (ids[0].0.clone(), ids[1].clone());
    let body = json!({"projectId": hidden.1, "title": "Secret"});
    let (s, task) = call(admin, Method::POST, "/api/tasks", None, body).await;
    assert_eq!(s, 201, "{task}");
    let owner = state
        .services
        .get::<UsersService>()
        .create(CreateUserInput {
            name: "Olga".into(),
            role: UserRole::Member,
            email: None,
        })
        .await
        .unwrap();
    let access = state
        .services
        .get::<awm_core::services::access::AccessService>();
    access
        .add_member(
            &hidden.1,
            &owner.user.id,
            awm_shared::model_d::ProjectMemberRole::Owner,
            &Default::default(),
        )
        .await
        .unwrap();
    access
        .set_visibility(
            &hidden.1,
            awm_shared::model_a::ProjectVisibility::Restricted,
            &Default::default(),
        )
        .await
        .unwrap();

    let body = |task: &Value| {
        json!({"taskId": task, "kind": "command", "target": "t", "resume": "r",
            "deadline": "2099-01-01T00:00:00Z"})
    };
    let park = format!("/api/agents/{shown}/park");
    for reference in [&task["key"], &task["id"]] {
        let (s, v) = call(&member, Method::PUT, &park, Some(&shown), body(reference)).await;
        let want = format!("Task not found: {}", reference.as_str().unwrap());
        assert_eq!((s, v["error"].as_str()), (404, Some(want.as_str())), "{v}");
    }
    let theirs = format!("/api/agents/{}/park", hidden.0);
    let wake = format!("{theirs}/wake");
    for (m, uri, b) in [
        (Method::PUT, &theirs, body(&task["id"])),
        (Method::DELETE, &theirs, json!({})),
        (
            Method::POST,
            &wake,
            json!({"since": "2000-01-01T00:00:00.000Z"}),
        ),
    ] {
        let (s, v) = call(&member, m, uri, Some(&hidden.0), b).await;
        assert_eq!(s, 404, "{uri} {v}");
    }
}

/// CONTRACT "Workers": a request that names an agent, even an unknown one, is not the owner for the marker label.
#[tokio::test]
async fn only_a_request_without_an_agent_identity_adds_a_marker_label() {
    let f = fx().await;
    let (s, reg) = f
        .call(
            Method::POST,
            "/api/agents/register",
            None,
            Some(json!({"name": "a1", "project": "P1"})),
        )
        .await;
    assert_eq!(s, 200, "{reg}");
    let pid = reg["projectId"].as_str().unwrap();
    let (s, label) = f
        .call(
            Method::POST,
            &format!("/api/projects/{pid}/labels"),
            None,
            Some(json!({"name": "ready-for-agent"})),
        )
        .await;
    assert_eq!(s, 201, "{label}");
    let (s, w) = f
        .call(
            Method::POST,
            "/api/workers/register",
            None,
            Some(json!({"project": "P1", "host": "h", "slot": 1, "version": "1", "label": "ready-for-agent"})),
        )
        .await;
    assert!(s < 300, "{w}");
    let (s, t) = f
        .call(
            Method::POST,
            "/api/tasks",
            None,
            Some(json!({"projectId": pid, "title": "t"})),
        )
        .await;
    assert_eq!(s, 201, "{t}");
    let task = format!("/api/tasks/{}", t["id"].as_str().unwrap());
    let create = json!({"projectId": pid, "title": "x", "labels": ["ready-for-agent"]});
    let add = json!({"labels": ["ready-for-agent"]});
    let mut named = create.clone();
    named["agentId"] = json!("nobody");

    for agent in [reg["agentId"].as_str().unwrap(), "unknown-agent"] {
        let (s, e) = f
            .call(
                Method::POST,
                "/api/tasks",
                Some(agent),
                Some(create.clone()),
            )
            .await;
        assert_eq!(s, 409, "{agent}: {e}");
        let (s, e) = f
            .call(Method::PATCH, &task, Some(agent), Some(add.clone()))
            .await;
        assert_eq!(s, 409, "{agent}: {e}");
    }
    let (s, e) = f.call(Method::POST, "/api/tasks", None, Some(named)).await;
    assert_eq!(s, 409, "{e}");

    let (s, e) = f.call(Method::POST, "/api/tasks", None, Some(create)).await;
    assert_eq!(s, 201, "{e}");
    let (s, e) = f.call(Method::PATCH, &task, None, Some(add)).await;
    assert_eq!(s, 200, "{e}");
}
