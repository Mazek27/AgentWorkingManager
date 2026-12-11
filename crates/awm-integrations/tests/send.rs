//! Port of `packages/server/src/webhooks/send.test.ts`, plus the Node-generated fixtures of `testdata/send_cases.json`
//! (signatures and built requests as the Node `signatureFor` / `buildRequest` produced them). Sending tests talk to a
//! throwaway receiver on a free 127.0.0.1 port only (no outside host, no real DNS).

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use awm_core::webhooks::envelope::Envelope;
use awm_core::webhooks::ssrf::{BlockedAddressError, WebhookPolicy};
use awm_core::webhooks::{DeliveryJob, JobDelivery, JobWebhook};
use awm_integrations::send::*;
use awm_integrations::ssrf::LookupAll;
use awm_shared::model_d::WebhookFormat;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;

fn envelope() -> Envelope {
    Envelope::from_value(&json!({
        "version": 1, "event": "note.added", "activityId": "a1", "occurredAt": "2026-10-08T12:00:00.000Z",
        "project": {"id": "p1", "name": "demo"}, "task": {"id": "t1", "title": "Task", "status": "todo"},
        "subtask": null, "agent": null, "data": {"text": "hi"}, "url": null,
    }))
    .unwrap()
}

fn job(
    format: WebhookFormat,
    secret: Option<&str>,
    headers: Option<Vec<(&str, &str)>>,
) -> DeliveryJob {
    DeliveryJob {
        delivery: JobDelivery {
            id: "d1".into(),
            event: "note.added".into(),
            envelope: envelope(),
        },
        webhook: JobWebhook {
            id: "w1".into(),
            url: "https://example.com/hook".into(),
            format,
            secret: secret.map(Into::into),
            headers: headers.map(|h| h.into_iter().map(|(k, v)| (k.into(), v.into())).collect()),
        },
    }
}

fn header<'a>(req: &'a OutgoingRequest, name: &str) -> Option<&'a str> {
    req.headers
        .iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.as_str())
}

fn hmac_hex(secret: &str, msg: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(msg.as_bytes());
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

// buildRequest: 'signs "<timestamp>.<body>" with HMAC-SHA256 and sets the AWM headers'
#[test]
fn signs_timestamp_dot_body_and_sets_the_awm_headers() {
    let secret = "super-secret-value";
    let req = build_request(
        &job(
            WebhookFormat::Json,
            Some(secret),
            Some(vec![("Authorization", "Bearer x")]),
        ),
        1_760_000_000_500,
        "AWM-Webhook/test",
    )
    .unwrap();
    let expected = hmac_hex(secret, &format!("1760000000.{}", req.body));
    let want = [
        ("Content-Type", "application/json"),
        ("User-Agent", "AWM-Webhook/test"),
        ("X-AWM-Event", "note.added"),
        ("X-AWM-Delivery", "d1"),
        ("X-AWM-Timestamp", "1760000000"),
    ];
    for (k, v) in want {
        assert_eq!(header(&req, k), Some(v), "{k}");
    }
    assert_eq!(
        header(&req, "X-AWM-Signature"),
        Some(format!("sha256={expected}").as_str())
    );
    assert_eq!(header(&req, "Authorization"), Some("Bearer x"));
    assert_eq!(
        signature_for(secret, 1760000000, &req.body),
        format!("sha256={expected}")
    );
    assert_eq!(
        serde_json::from_str::<Value>(&req.body).unwrap(),
        envelope().to_value()
    );
}

// buildRequest: 'omits the signature without a secret and adds ntfy headers'
#[test]
fn omits_the_signature_without_a_secret_and_adds_ntfy_headers() {
    let req = build_request(&job(WebhookFormat::Ntfy, None, None), 0, "ua").unwrap();
    assert_eq!(header(&req, "X-AWM-Signature"), None);
    assert_eq!(
        header(&req, "Content-Type"),
        Some("text/plain; charset=utf-8")
    );
    assert_eq!(header(&req, "Title"), Some("AWM: demo"));
    assert_eq!(header(&req, "Tags"), Some("memo"));
}

// buildRequest: 'rejects CR/LF in header values and reserved header names'
#[test]
fn rejects_crlf_in_header_values_and_reserved_header_names() {
    let bad =
        |h: Vec<(&str, &str)>| build_request(&job(WebhookFormat::Json, None, Some(h)), 0, "ua");
    assert!(matches!(
        bad(vec![("X-Evil", "a\r\nHost: x")]),
        Err(SendError::Invalid(_))
    ));
    assert!(matches!(
        bad(vec![("X-AWM-Signature", "x")]),
        Err(SendError::Invalid(_))
    ));
}

fn json_of(s: &str) -> Value {
    serde_json::from_str(s).unwrap()
}

fn job_from(v: &Value) -> DeliveryJob {
    let (d, w) = (&v["delivery"], &v["webhook"]);
    DeliveryJob {
        delivery: JobDelivery {
            id: d["id"].as_str().unwrap().into(),
            event: d["event"].as_str().unwrap().into(),
            envelope: Envelope::from_value(&d["envelope"]).unwrap(),
        },
        webhook: JobWebhook {
            id: w["id"].as_str().unwrap().into(),
            url: w["url"].as_str().unwrap().into(),
            format: serde_json::from_value(w["format"].clone()).unwrap(),
            secret: w["secret"].as_str().map(Into::into),
            headers: w["headers"].as_object().map(|m| {
                m.iter()
                    .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string()))
                    .collect()
            }),
        },
    }
}

// Rust addition: HMAC signature header values against Node's createHmac (ASCII, non-ASCII, empty, 5000-byte bodies;
// numeric and string timestamps).
#[test]
fn signatures_match_node() {
    let all = json_of(include_str!("../testdata/send_cases.json"));
    for c in all["signatures"].as_array().unwrap() {
        let ts = match &c["timestamp"] {
            Value::String(s) => s.clone(),
            n => n.to_string(),
        };
        let got = signature_for(
            c["secret"].as_str().unwrap(),
            ts,
            c["body"].as_str().unwrap(),
        );
        assert_eq!(got, c["expected"].as_str().unwrap(), "{c}");
    }
}

// Rust addition: whole requests (rendered body, header names, casing and order, signature, timestamp, custom
// headers, the errors of rejected headers) against Node's buildRequest.
#[test]
fn built_requests_match_node() {
    let all = json_of(include_str!("../testdata/send_cases.json"));
    let cases = all["requests"].as_array().unwrap();
    assert_eq!(cases.len(), 13);
    for c in cases {
        let name = c["name"].as_str().unwrap();
        let j = job_from(&json_of(c["job"].as_str().unwrap()));
        let got = build_request(
            &j,
            c["nowMs"].as_i64().unwrap(),
            c["userAgent"].as_str().unwrap(),
        );
        if let Some(err) = c["error"].as_str() {
            assert_eq!(got.unwrap_err(), SendError::Invalid(err.into()), "{name}");
            continue;
        }
        let want = &c["expected"];
        let got = got.unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(got.url, want["url"].as_str().unwrap(), "{name}");
        assert_eq!(got.body, want["body"].as_str().unwrap(), "{name}");
        let headers: Vec<(String, String)> = want["headers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| (h[0].as_str().unwrap().into(), h[1].as_str().unwrap().into()))
            .collect();
        assert_eq!(got.headers, headers, "{name}");
    }
}

fn res(status: u16, retry_after: Option<&str>) -> TransportResponse {
    TransportResponse {
        status,
        retry_after: retry_after.map(Into::into),
        snippet: String::new(),
    }
}

// classify: 'maps statuses to ok / retryable / final'
#[test]
fn maps_statuses_to_ok_retryable_final() {
    let a = classify_response(&res(204, None), 5, 0);
    assert!(
        a.ok && a.response_status == Some(204)
            && a.duration_ms == 5
            && !a.retryable
            && a.error.is_none()
    );
    let a = classify_response(&res(302, None), 5, 0);
    assert!(!a.ok && !a.retryable);
    assert_eq!(a.error.as_deref(), Some("redirect not followed"));
    let a = classify_response(&res(404, None), 5, 0);
    assert!(!a.ok && !a.retryable);
    assert_eq!(a.error.as_deref(), Some("HTTP 404"));
    for s in [408, 425, 429, 500, 502, 503] {
        assert!(classify_response(&res(s, None), 5, 0).retryable, "{s}");
    }
    assert_eq!(
        classify_response(&res(429, Some("120")), 5, 0).retry_after_ms,
        Some(120_000)
    );
    assert_eq!(
        classify_response(
            &res(503, Some("Wed, 08 Oct 2026 12:01:00 GMT")),
            5,
            1_791_460_800_000
        )
        .retry_after_ms,
        Some(60_000)
    );
    assert_eq!(
        classify_response(&res(500, Some("120")), 5, 0).retry_after_ms,
        None
    );
}

// classify: 'treats blocked addresses and invalid requests as final, network errors as retryable'
#[test]
fn blocked_and_invalid_are_final_network_errors_retryable() {
    let a = classify_error(
        &SendError::Blocked(BlockedAddressError("blocked address 10.0.0.1".into())),
        1,
    );
    assert!(!a.retryable);
    assert_eq!(a.error.as_deref(), Some("blocked address 10.0.0.1"));
    assert!(!classify_error(&SendError::Invalid("bad".into()), 1).retryable);
    let a = classify_error(
        &SendError::Network {
            code: Some("ECONNREFUSED".into()),
            message: "connect refused".into(),
        },
        1,
    );
    assert!(a.retryable);
    assert_eq!(a.error.as_deref(), Some("ECONNREFUSED: connect refused"));
    // A message that already names the code stays as it is.
    let a = classify_error(
        &SendError::Network {
            code: Some("ECONNRESET".into()),
            message: "read ECONNRESET".into(),
        },
        1,
    );
    assert_eq!(a.error.as_deref(), Some("read ECONNRESET"));
    let a = classify_error(
        &SendError::Network {
            code: None,
            message: "boom".into(),
        },
        1,
    );
    assert_eq!((a.retryable, a.error.as_deref()), (true, Some("boom")));
    let a = classify_error(&SendError::Timeout(100), 1);
    assert!(a.retryable);
    assert_eq!(a.error.as_deref(), Some("timeout after 100 ms"));
    assert_eq!(a.response_status, None);
}

// classify: 'parses Retry-After'
#[test]
fn parses_retry_after() {
    assert_eq!(parse_retry_after(None, 0), None);
    assert_eq!(parse_retry_after(Some("7"), 0), Some(7000));
    assert_eq!(parse_retry_after(Some("soon"), 0), None);
    assert_eq!(parse_retry_after(Some(" 7 "), 0), Some(7000));
    // A date in the past is 0 ms, not absent.
    assert_eq!(
        parse_retry_after(Some("Wed, 08 Oct 2026 12:00:00 GMT"), 1_791_460_900_000),
        Some(0)
    );
}

// ---------------------------------------------------------------------------------------------------------------
// httpSend (local server)
// ---------------------------------------------------------------------------------------------------------------

struct Hit {
    url: String,
    headers: HashMap<String, String>,
    body: String,
}

/// A receiver on a free 127.0.0.1 port: `/ok` 200 "fine", `/big` 500 with 100 000 bytes, `/redirect` 302 to `/ok`,
/// `/slow` answers after 2 s, `/retry` 429 with `Retry-After: 7`, anything else 404.
struct Receiver {
    port: u16,
    hits: Arc<Mutex<Vec<Hit>>>,
}

fn serve(mut s: TcpStream, hits: Arc<Mutex<Vec<Hit>>>) {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        match s.read(&mut chunk) {
            Ok(0) | Err(_) => return,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break p + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let url = lines.next().unwrap().split(' ').nth(1).unwrap().to_string();
    let headers: HashMap<String, String> = lines
        .filter_map(|l| l.split_once(": "))
        .map(|(k, v)| (k.to_lowercase(), v.to_string()))
        .collect();
    let len: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    while buf.len() < head_end + len {
        match s.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    }
    let body = String::from_utf8_lossy(&buf[head_end..]).into_owned();
    hits.lock().unwrap().push(Hit {
        url: url.clone(),
        headers,
        body,
    });
    let head = |status: &str, extra: &str, len: usize| {
        format!("HTTP/1.1 {status}\r\n{extra}content-length: {len}\r\nconnection: close\r\n\r\n")
    };
    let _ = match url.as_str() {
        "/ok" => s.write_all(
            format!("{}fine", head("200 OK", "content-type: text/plain\r\n", 4)).as_bytes(),
        ),
        "/big" => s.write_all(
            format!(
                "{}{}",
                head("500 Internal Server Error", "", 100_000),
                "x".repeat(100_000)
            )
            .as_bytes(),
        ),
        "/redirect" => s.write_all(head("302 Found", "location: /ok\r\n", 0).as_bytes()),
        "/retry" => s.write_all(head("429 Too Many Requests", "retry-after: 7\r\n", 0).as_bytes()),
        "/slow" => {
            std::thread::sleep(Duration::from_secs(2));
            s.write_all(format!("{}late", head("200 OK", "", 4)).as_bytes())
        }
        _ => s.write_all(format!("{}nope", head("404 Not Found", "", 4)).as_bytes()),
    };
}

fn receiver() -> Receiver {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let hits = Arc::new(Mutex::new(Vec::new()));
    let h = hits.clone();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let h = h.clone();
            std::thread::spawn(move || serve(s, h));
        }
    });
    Receiver { port, hits }
}

const LAN: WebhookPolicy = WebhookPolicy {
    allow_private: true,
    self_port: Some(1),
};

/// Names resolve through this fake instead of real DNS.
fn loopback() -> LookupAll {
    Arc::new(|_| Box::pin(async { Ok(vec![IpAddr::from([127, 0, 0, 1])]) }))
}

async fn send(
    r: &Receiver,
    path: &str,
    policy: WebhookPolicy,
    timeout_ms: u64,
    host: &str,
) -> Result<TransportResponse, SendError> {
    let req = OutgoingRequest {
        url: format!("http://{host}:{}{path}", r.port),
        headers: vec![
            ("Content-Type".into(), "application/json".into()),
            ("X-AWM-Delivery".into(), "d1".into()),
        ],
        body: "{\"a\":1}".into(),
    };
    http_send(
        &req,
        &TransportOptions {
            timeout_ms,
            policy,
            lookup: loopback(),
        },
    )
    .await
}

// httpSend (local server): 'posts the body and headers and reads the response'
#[tokio::test]
async fn posts_the_body_and_headers_and_reads_the_response() {
    let r = receiver();
    let got = send(&r, "/ok", LAN, 2000, "127.0.0.1").await.unwrap();
    assert_eq!(
        got,
        TransportResponse {
            status: 200,
            retry_after: None,
            snippet: "fine".into()
        }
    );
    let hits = r.hits.lock().unwrap();
    let hit = hits.last().unwrap();
    assert_eq!((hit.url.as_str(), hit.body.as_str()), ("/ok", "{\"a\":1}"));
    assert_eq!(hit.headers["x-awm-delivery"], "d1");
    assert_eq!(hit.headers["content-type"], "application/json");
    assert_eq!(hit.headers["content-length"], "7");
}

// httpSend (local server): 'reads at most 1 KiB of the response'
#[tokio::test]
async fn reads_at_most_1_kib_of_the_response() {
    let r = receiver();
    let got = send(&r, "/big", LAN, 2000, "127.0.0.1").await.unwrap();
    assert_eq!(got.status, 500);
    assert!(
        got.snippet.len() <= 1024 && got.snippet.starts_with("xxx"),
        "{}",
        got.snippet.len()
    );
    let a = classify_response(&got, 1, 0);
    assert_eq!(a.error.as_deref(), Some("HTTP 500"));
    assert!(a.retryable);
}

// httpSend (local server): 'does not follow redirects'
#[tokio::test]
async fn does_not_follow_redirects() {
    let r = receiver();
    let got = send(&r, "/redirect", LAN, 2000, "127.0.0.1").await.unwrap();
    assert_eq!(got.status, 302);
    tokio::time::sleep(Duration::from_millis(50)).await;
    let urls: Vec<String> = r
        .hits
        .lock()
        .unwrap()
        .iter()
        .map(|h| h.url.clone())
        .collect();
    assert_eq!(urls, ["/redirect"]);
}

// httpSend (local server): 'times out a slow target'
#[tokio::test]
async fn times_out_a_slow_target() {
    let r = receiver();
    let e = send(&r, "/slow", LAN, 150, "127.0.0.1").await.unwrap_err();
    assert_eq!(e, SendError::Timeout(150));
    assert_eq!(
        classify_error(&e, 150).error.as_deref(),
        Some("timeout after 150 ms")
    );
}

// httpSend (local server): 'blocks private literals and names by default, and AWM own port always'
#[tokio::test]
async fn blocks_private_literals_and_names_by_default_and_own_port_always() {
    let r = receiver();
    let strict = WebhookPolicy {
        allow_private: false,
        self_port: None,
    };
    let e = send(&r, "/ok", strict, 2000, "127.0.0.1")
        .await
        .unwrap_err();
    assert!(matches!(e, SendError::Blocked(_)), "{e:?}");
    let e = send(&r, "/ok", strict, 2000, "localhost")
        .await
        .unwrap_err();
    assert!(matches!(e, SendError::Blocked(_)), "{e:?}");
    assert!(!classify_error(&e, 1).retryable);
    let own = WebhookPolicy {
        allow_private: true,
        self_port: Some(r.port),
    };
    let e = send(&r, "/ok", own, 2000, "127.0.0.1").await.unwrap_err();
    assert!(e.to_string().contains("own port"), "{e}");
    assert_eq!(r.hits.lock().unwrap().len(), 0);
}

// httpSend (local server): 'connects to the address a name resolved to (pinned lookup)'
#[tokio::test]
async fn connects_to_the_address_a_name_resolved_to() {
    let r = receiver();
    let got = send(&r, "/ok", LAN, 2000, "hook.test").await.unwrap();
    assert_eq!(got.status, 200);
    assert_eq!(
        r.hits.lock().unwrap().last().unwrap().headers["host"],
        format!("hook.test:{}", r.port)
    );
}

// httpSend (local server): 'aborts on signal' (Rust: dropping the future is the abort)
#[tokio::test]
async fn aborts_when_the_future_is_dropped() {
    let r = receiver();
    let started = std::time::Instant::now();
    let raced = tokio::time::timeout(
        Duration::from_millis(20),
        send(&r, "/slow", LAN, 5000, "127.0.0.1"),
    )
    .await;
    assert!(raced.is_err());
    assert!(started.elapsed() < Duration::from_secs(1));
}

// Rust addition: Retry-After of a 429 reaches the classified result; custom and format headers go on the wire;
// a connection refused is a retryable network error; bad URLs and header characters are final.
#[tokio::test]
async fn retry_after_and_wire_headers() {
    let r = receiver();
    let got = send(&r, "/retry", LAN, 2000, "127.0.0.1").await.unwrap();
    assert_eq!(got.retry_after.as_deref(), Some("7"));
    assert_eq!(classify_response(&got, 1, 0).retry_after_ms, Some(7000));

    let j = job(
        WebhookFormat::Json,
        Some("sekret-sekret-sekret"),
        Some(vec![("X-Other", "é")]),
    );
    let mut req = build_request(&j, 1_760_000_000_000, "AWM/1").unwrap();
    req.url = format!("http://127.0.0.1:{}/ok", r.port);
    http_send(
        &req,
        &TransportOptions {
            timeout_ms: 2000,
            policy: LAN,
            lookup: loopback(),
        },
    )
    .await
    .unwrap();
    {
        let hits = r.hits.lock().unwrap();
        let h = &hits.last().unwrap().headers;
        assert_eq!(h["user-agent"], "AWM/1");
        assert_eq!(
            h["x-awm-signature"],
            header(&req, "X-AWM-Signature").unwrap()
        );
        assert_eq!(h["x-awm-timestamp"], "1760000000");
    }

    let dead = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = dead.local_addr().unwrap().port();
    drop(dead);
    let e = http_send(
        &OutgoingRequest {
            url: format!("http://127.0.0.1:{port}/"),
            headers: vec![],
            body: String::new(),
        },
        &TransportOptions {
            timeout_ms: 2000,
            policy: LAN,
            lookup: loopback(),
        },
    )
    .await
    .unwrap_err();
    let a = classify_error(&e, 1);
    assert!(a.retryable);
    assert!(a.error.unwrap().starts_with("ECONNREFUSED: "), "{e:?}");

    let opts = TransportOptions::new(1000, LAN);
    let bad = |url: &str, headers: Vec<(&str, &str)>| OutgoingRequest {
        url: url.into(),
        headers: headers
            .into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect(),
        body: String::new(),
    };
    assert_eq!(
        http_send(&bad("not a url", vec![]), &opts)
            .await
            .unwrap_err(),
        SendError::Invalid("invalid URL".into())
    );
    assert_eq!(
        http_send(&bad("ftp://example.com/", vec![]), &opts)
            .await
            .unwrap_err(),
        SendError::Invalid("only http and https URLs are allowed".into())
    );
    let e = http_send(&bad("http://127.0.0.1:9/", vec![("X-Wide", "ż😀")]), &opts)
        .await
        .unwrap_err();
    assert!(matches!(e, SendError::Invalid(_)), "{e:?}");
    assert!(!classify_error(&e, 1).retryable);
}
