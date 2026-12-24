//! Smoke test of the tasks / comments / documents routes over an in-memory database (the parity scenarios
//! `rest-b-tasks` and `rest-b-parts` are the full proof; they need the other route groups too).

use crate::{AppOptions, AppState, router};
use awm_core::config::Config;
use awm_core::events::EventBus;
use awm_core::services::Services;
use awm_core::services::context::ServiceContext;
use awm_db::Db;
use awm_shared::model_d::ServerEvent;
use axum::body::{Body, to_bytes};
use axum::extract::ConnectInfo;
use axum::http::{Method, Request, StatusCode};
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::sync::Arc;
use tower::ServiceExt;

async fn app() -> axum::Router {
    let cfg = Config::from_env(|_| None, None).unwrap();
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let services = Services::new(ServiceContext::new(db, EventBus::new())).start();
    router(Arc::new(AppState::new(
        services,
        &cfg,
        AppOptions::default(),
    )))
}

/// Status, parsed JSON and `content-disposition|raw body`.
async fn call(
    app: &axum::Router,
    m: Method,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value, String) {
    let b = Request::builder()
        .method(m)
        .uri(uri)
        .header("host", "localhost:4000");
    let mut req = match body {
        Some(j) => b
            .header("content-type", "application/json")
            .body(Body::from(j.to_string()))
            .unwrap(),
        None => b.body(Body::empty()).unwrap(),
    };
    req.extensions_mut().insert(ConnectInfo(
        "127.0.0.1:50000".parse::<SocketAddr>().unwrap(),
    ));
    let res = app.clone().oneshot(req).await.unwrap();
    let (parts, body) = res.into_parts();
    let text = String::from_utf8_lossy(&to_bytes(body, 1 << 20).await.unwrap()).into_owned();
    let cd = parts
        .headers
        .get("content-disposition")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    (
        parts.status,
        serde_json::from_str(&text).unwrap_or(Value::Null),
        format!("{cd}|{text}"),
    )
}

#[tokio::test]
async fn task_crud_comments_and_documents_over_rest() {
    let app = app().await;
    let (st, p, _) = call(
        &app,
        Method::POST,
        "/api/projects",
        Some(json!({"name": "T", "rootPath": "/tmp/t"})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{p}");
    let pid = p["id"].as_str().unwrap().to_string();

    let (st, t, _) = call(
        &app,
        Method::POST,
        "/api/tasks",
        Some(json!({"projectId": pid, "title": "First", "subtasks": ["one"]})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{t}");
    assert!(t["modelWarning"].as_str().unwrap().contains("one"));
    assert_eq!(t["appType"], Value::Null);
    assert_eq!(t["budgetUsd"], Value::Null);
    let key = t["key"].as_str().unwrap().to_lowercase();
    let id = t["id"].as_str().unwrap().to_string();

    let (st, g, _) = call(&app, Method::GET, &format!("/api/tasks/{key}"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(g["id"], id);
    let (st, _, _) = call(
        &app,
        Method::GET,
        &format!("/api/tasks/{id}?activityLimit=999"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, _, _) = call(
        &app,
        Method::PATCH,
        &format!("/api/tasks/{id}"),
        Some(json!({"dueDate": "tomorrow"})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, u, _) = call(
        &app,
        Method::PATCH,
        &format!("/api/tasks/{id}"),
        Some(json!({"title": "Renamed"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(u["title"], "Renamed");
    let lists = json!({"changed": "c", "followUps": [{"title": "t", "why": "w"}], "ownerActions": [], "notVerified": ["n"]});
    let uri = format!("/api/tasks/{id}");
    let (st, _, _) = call(&app, Method::PATCH, &uri, Some(json!({"summary": lists}))).await;
    assert_eq!(st, StatusCode::OK);
    let (_, g, _) = call(&app, Method::GET, &uri, None).await;
    for k in ["followUps", "ownerActions", "notVerified"] {
        assert_eq!(g["summary"][k], lists[k], "{k}");
    }
    let (st, _, _) = call(
        &app,
        Method::PATCH,
        &uri,
        Some(json!({"summary": {"changed": "c", "ownerActions": [{"text": " "}]}})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, _, _) = call(&app, Method::POST, &format!("/api/tasks/{id}/claim"), None).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, c, _) = call(
        &app,
        Method::POST,
        &format!("/api/tasks/{id}/comments"),
        Some(json!({"body": "hello"})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{c}");
    let cid = c["id"].as_str().unwrap();
    let (st, _, _) = call(&app, Method::DELETE, &format!("/api/comments/{cid}"), None).await;
    assert_eq!(st, StatusCode::NO_CONTENT);

    let (st, d, _) = call(
        &app,
        Method::POST,
        &format!("/api/tasks/{id}/documents"),
        Some(json!({"name": "a.md", "content": "# hi"})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{d}");
    let did = d["id"].as_str().unwrap();
    let (st, _, raw) = call(
        &app,
        Method::GET,
        &format!("/api/documents/{did}?raw=1"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        raw,
        "attachment; filename=\"a.md\"; filename*=UTF-8''a.md|# hi"
    );

    let (st, _, _) = call(&app, Method::DELETE, &format!("/api/tasks/{id}"), None).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    let (st, _, _) = call(&app, Method::GET, &format!("/api/tasks/{id}"), None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, _, _) = call(
        &app,
        Method::GET,
        &format!("/api/tasks/{id}?includeDeleted=true"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
}
