//! Tests of the config-like route groups of AWM-744 (milestones, sprints, labels, fields, app types, templates,
//! schedules, tips, overview). Status codes and bodies as in the Node routes; the parity scenarios of these groups
//! also need the projects and agents routes, so the cases here start from services.

use crate::{AppOptions, AppState, router};
use awm_core::config::Config;
use awm_core::events::EventBus;
use awm_core::services::Services;
use awm_core::services::context::{Actor, ServiceContext};
use awm_core::services::labels::LabelsService;
use awm_core::services::projects::ProjectsService;
use awm_db::Db;
use awm_shared::model_a::CreateLabelInput;
use awm_shared::model_b::CreateProjectInput;
use awm_shared::model_d::ServerEvent;
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::ConnectInfo;
use axum::http::{Method, Request};
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::sync::Arc;
use tower::ServiceExt;

struct Fx {
    app: Router,
    state: Arc<AppState>,
}

async fn fx() -> Fx {
    let cfg = Config::from_env(|_| None, None).unwrap();
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let services = Services::new(ServiceContext::new(db, EventBus::new())).start();
    let state = Arc::new(AppState::new(services, &cfg, AppOptions::default()));
    Fx {
        app: router(state.clone()),
        state,
    }
}

impl Fx {
    async fn send(&self, method: Method, uri: &str, body: Option<Value>) -> (u16, Value) {
        let b = Request::builder()
            .method(method)
            .uri(uri)
            .header("host", "localhost:4000");
        let mut req = match body {
            Some(j) => b
                .header("content-type", "application/json")
                .body(Body::from(j.to_string()))
                .unwrap(),
            None => b.body(Body::empty()).unwrap(),
        };
        let peer: SocketAddr = "127.0.0.1:50000".parse().unwrap();
        req.extensions_mut().insert(ConnectInfo(peer));
        let res = self.app.clone().oneshot(req).await.unwrap();
        let status = res.status().as_u16();
        let bytes = to_bytes(res.into_body(), 1 << 20).await.unwrap();
        let v = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, v)
    }
}

#[tokio::test]
async fn unknown_ids_answer_404_and_bad_bodies_400() {
    let f = fx().await;
    for group in [
        "milestones",
        "sprints",
        "labels",
        "fields",
        "app-types",
        "templates",
        "schedules",
    ] {
        let (s, _) = f
            .send(
                Method::PATCH,
                &format!("/api/{group}/nosuch"),
                Some(json!({})),
            )
            .await;
        assert!(s == 404 || s == 400, "{group} patch unknown: {s}");
        let (s, _) = f
            .send(Method::DELETE, &format!("/api/{group}/nosuch"), None)
            .await;
        assert_eq!(s, 404, "{group} delete unknown");
    }
    assert_eq!(
        f.send(Method::GET, "/api/milestones/nosuch/forecast", None)
            .await
            .0,
        404
    );
    assert_eq!(
        f.send(Method::POST, "/api/sprints/nosuch/start", None)
            .await
            .0,
        404
    );
    assert_eq!(
        f.send(
            Method::POST,
            "/api/sprints/nosuch/complete",
            Some(json!({"openTasks": "keep"}))
        )
        .await
        .0,
        404
    );
    assert_eq!(
        f.send(
            Method::POST,
            "/api/sprints/nosuch/complete",
            Some(json!({"openTasks": "move"}))
        )
        .await
        .0,
        400
    );
    assert_eq!(
        f.send(Method::POST, "/api/schedules/nosuch/run", None)
            .await
            .0,
        404
    );
}

#[tokio::test]
async fn label_update_conflict_and_delete() {
    let f = fx().await;
    let p = f
        .state
        .services
        .get::<ProjectsService>()
        .create(
            CreateProjectInput {
                name: "Labels".into(),
                ..serde_json::from_value(json!({"name": "Labels"})).unwrap()
            },
            &Actor::default(),
        )
        .await
        .unwrap();
    let labels = f.state.services.get::<LabelsService>();
    let mk = |name: &str| CreateLabelInput {
        name: name.into(),
        color: None,
    };
    let a = labels
        .create(&p.id, mk("feature"), &Actor::default())
        .await
        .unwrap();
    labels
        .create(&p.id, mk("bug"), &Actor::default())
        .await
        .unwrap();
    let uri = format!("/api/labels/{}", a.id);
    let (s, v) = f
        .send(Method::PATCH, &uri, Some(json!({"name": "defect"})))
        .await;
    assert_eq!((s, v["name"].as_str()), (200, Some("defect")));
    assert_eq!(
        f.send(Method::PATCH, &uri, Some(json!({"name": "bug"})))
            .await
            .0,
        409
    );
    assert_eq!(
        f.send(Method::PATCH, &uri, Some(json!({"color": "plaid"})))
            .await
            .0,
        400
    );
    assert_eq!(f.send(Method::DELETE, &uri, None).await.0, 204);
    assert_eq!(f.send(Method::DELETE, &uri, None).await.0, 404);
}

#[tokio::test]
async fn tips_and_overview() {
    let f = fx().await;
    let (s, v) = f.send(Method::GET, "/api/tips", None).await;
    assert_eq!((s, v["reports"].is_array()), (200, true));
    assert_eq!(f.send(Method::GET, "/api/tips?days=7", None).await.0, 200);
    for bad in ["0", "91", "abc"] {
        assert_eq!(
            f.send(Method::GET, &format!("/api/tips?days={bad}"), None)
                .await
                .0,
            400,
            "days={bad}"
        );
    }
    let (s, v) = f.send(Method::GET, "/api/overview", None).await;
    assert_eq!(s, 200);
    assert!(v["tasks"].is_array() && v["throughput"].is_array());
    let (s, v) = f
        .send(Method::GET, "/api/overview?view=summary", None)
        .await;
    assert_eq!(s, 200);
    assert!(v["counts"].is_object());
    assert_eq!(
        f.send(Method::GET, "/api/overview?view=bogus", None)
            .await
            .0,
        400
    );
}
