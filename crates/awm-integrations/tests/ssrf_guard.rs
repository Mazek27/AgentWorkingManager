//! The SSRF guard against a throwaway receiver on a free 127.0.0.1 port (no outside host, no real DNS).

use std::io::{Read, Write};
use std::net::{IpAddr, TcpListener};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use awm_core::webhooks::ssrf::WebhookPolicy;
use awm_integrations::ssrf::{LookupAll, blocked_error, guarded_client};
use url::Url;

/// A receiver answering every request with `response`; returns its port and the count of accepted connections.
fn receiver(response: String) -> (u16, Arc<AtomicUsize>) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let hits = Arc::new(AtomicUsize::new(0));
    let h = hits.clone();
    std::thread::spawn(move || {
        for mut s in l.incoming().flatten() {
            h.fetch_add(1, Ordering::SeqCst);
            let mut buf = [0u8; 4096];
            let _ = s.read(&mut buf);
            let _ = s.write_all(response.as_bytes());
        }
    });
    (port, hits)
}

fn ok_receiver() -> (u16, Arc<AtomicUsize>) {
    receiver("HTTP/1.1 204 No Content\r\nconnection: close\r\n\r\n".into())
}

/// `receiver.test` resolves to 127.0.0.1.
fn loopback_lookup() -> LookupAll {
    Arc::new(|_| Box::pin(async { Ok(vec![IpAddr::from([127, 0, 0, 1])]) }))
}

const STRICT: WebhookPolicy = WebhookPolicy {
    allow_private: false,
    self_port: None,
};
const LAN: WebhookPolicy = WebhookPolicy {
    allow_private: true,
    self_port: None,
};

async fn get(url: &str, policy: WebhookPolicy) -> Result<u16, String> {
    let u = Url::parse(url).unwrap();
    let client = guarded_client(&u, policy, loopback_lookup()).map_err(|e| e.to_string())?;
    match client.get(u).send().await {
        Ok(r) => Ok(r.status().as_u16()),
        Err(e) => {
            Err(blocked_error(&e).map_or_else(|| format!("other error: {e:?}"), |b| b.0.clone()))
        }
    }
}

#[tokio::test]
async fn private_target_refused_unless_allowed() {
    let (port, hits) = ok_receiver();
    let by_name = format!("http://receiver.test:{port}/hook");
    let literal = format!("http://127.0.0.1:{port}/hook");

    let e = get(&by_name, STRICT).await.unwrap_err();
    assert!(
        e.starts_with("blocked address 127.0.0.1 (private;")
            && e.ends_with("(resolved from receiver.test)"),
        "{e}"
    );
    let e = get(&literal, STRICT).await.unwrap_err();
    assert!(e.starts_with("blocked address 127.0.0.1 (private;"), "{e}");
    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "no connection may reach the receiver"
    );

    assert_eq!(get(&by_name, LAN).await, Ok(204));
    assert_eq!(get(&literal, LAN).await, Ok(204));
    assert_eq!(hits.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn own_port_refused_even_with_allow_private() {
    let (port, hits) = ok_receiver();
    let lan_self = WebhookPolicy {
        allow_private: true,
        self_port: Some(port),
    };
    let e = get(&format!("http://receiver.test:{port}/"), lan_self)
        .await
        .unwrap_err();
    assert!(e.contains("AWM's own port"), "{e}");
    assert_eq!(hits.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn redirect_to_blocked_address_refused_and_others_not_followed() {
    // The blocked redirect target is a real listener (AWM's own port), to prove nothing connects to it.
    let (self_port, self_hits) = ok_receiver();
    let lan_self = WebhookPolicy {
        allow_private: true,
        self_port: Some(self_port),
    };
    let redirect = |to: &str| {
        receiver(format!(
            "HTTP/1.1 302 Found\r\nlocation: {to}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
        ))
    };

    let (port, hits) = redirect(&format!("http://127.0.0.1:{self_port}/api"));
    let e = get(&format!("http://receiver.test:{port}/"), lan_self)
        .await
        .unwrap_err();
    assert_eq!(
        e,
        format!("blocked address 127.0.0.1:{self_port} (AWM's own port)")
    );
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    let (port, _) = redirect("http://169.254.169.254/latest/meta-data");
    let e = get(&format!("http://127.0.0.1:{port}/"), lan_self)
        .await
        .unwrap_err();
    assert_eq!(e, "blocked address 169.254.169.254");

    // An allowed target is not followed either: the 3xx comes back (Node: "redirect not followed").
    let (port, _) = redirect(&format!("http://receiver.test:{self_port}/"));
    assert_eq!(
        get(&format!("http://127.0.0.1:{port}/"), LAN).await,
        Ok(302)
    );
    assert_eq!(self_hits.load(Ordering::SeqCst), 0);
}
