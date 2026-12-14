//! `GET /metrics`, the route label and the capture of handler failures. Ported from the "GET /metrics" cases of
//! `server.test.ts` / `http/auth.test.ts` and `metrics/index.test.ts`.

use super::*;

const SCRAPER: &str = "abcdefghijklmnopqrstuvwxyz012345";

#[tokio::test]
async fn metrics_text_counts_requests_by_route_and_skips_itself() {
    let f = fx().await;
    f.get("/api/health").await;
    assert_eq!(f.get("/api/health?ready=1").await.status, 200);
    f.get("/api/nope").await;
    f.send(Method::PUT, "/api/health", &[], None, "127.0.0.1")
        .await;
    f.get("/some/ui/page").await;
    let r = f.get("/metrics").await;
    assert_eq!(r.status, 200);
    assert_eq!(
        r.headers["content-type"],
        "text/plain; version=0.0.4; charset=utf-8"
    );
    assert_eq!(r.headers["cache-control"], "no-store");
    let count = |method: &str, route: &str, status: u16, n: u8| {
        format!(
            "awm_http_request_duration_seconds_count{{method=\"{method}\",route=\"{route}\",status=\"{status}\"}} {n}"
        )
    };
    for l in [
        count("GET", "/api/health", 200, 2),
        count("GET", "unmatched", 404, 2),
        count("PUT", "unmatched", 404, 1),
        "awm_mail_outbox_pending 0".to_string(),
        "awm_backup_last_success_timestamp_seconds 0".to_string(),
        "awm_unhandled_errors_total{source=\"http\"} 0".to_string(),
    ] {
        assert!(r.text.lines().any(|x| x == l), "missing {l}\n{}", r.text);
    }
    assert!(!r.text.contains("route=\"/metrics\""));
}

#[tokio::test]
async fn metrics_token_opens_only_metrics() {
    let f = fx_with(&[("AWM_METRICS_TOKEN", SCRAPER)], with_token).await;
    let status = |uri: &'static str, auth: Option<String>| {
        let f = &f;
        async move {
            let h = auth.unwrap_or_default();
            let headers = if h.is_empty() {
                vec![]
            } else {
                vec![("authorization", h.as_str())]
            };
            f.lan(Method::GET, uri, &headers, None).await.status
        }
    };
    assert_eq!(status("/metrics", None).await, 401);
    assert_eq!(status("/metrics", Some(bearer("wrong"))).await, 401);
    assert_eq!(status("/metrics", Some(bearer(SCRAPER))).await, 200);
    assert_eq!(status("/metrics", Some(bearer(TOKEN))).await, 200);
    assert_eq!(status("/api/projects", Some(bearer(SCRAPER))).await, 401);
}

// Node: a handler that throws answers 500 `Internal server error` and is counted as `http`; here also a panic.
#[tokio::test]
async fn a_panicking_handler_is_a_500_and_an_http_error_and_the_server_goes_on() {
    use axum::routing::get;
    let f = fx().await;
    let app = Router::new()
        .route(
            "/boom/{id}",
            get(|| async {
                if true {
                    panic!("handler exploded")
                }
                "never"
            }),
        )
        .route("/ok", get(|| async { "ok" }))
        .layer(axum::middleware::from_fn(crate::metrics::record_route))
        .layer(from_fn_with_state(f.state.clone(), crate::metrics::observe));
    let call = |uri: &str| {
        let req = Request::builder().uri(uri).body(Body::empty()).unwrap();
        app.clone().oneshot(req)
    };
    let r = call("/boom/7").await.unwrap();
    assert_eq!(r.status(), 500);
    let body = to_bytes(r.into_body(), 1 << 16).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({"error": "Internal server error"})
    );
    assert_eq!(call("/ok").await.unwrap().status(), 200);
    let snap = f.state.errors.snapshot();
    assert_eq!((snap.http, snap.uncaught_exception), (1, 0));
    assert_eq!(snap.recent[0].message, "handler exploded");
    assert_eq!(snap.recent[0].path.as_deref(), Some("/boom/7"));
    let text = f.get("/metrics").await.text;
    assert!(text.contains("awm_unhandled_errors_total{source=\"http\"} 1"));
    assert!(text.contains("route=\"/boom/:id\",status=\"500\"} 1"));
}
