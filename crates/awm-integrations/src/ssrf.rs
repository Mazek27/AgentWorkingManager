//! The SSRF guard of outbound webhook requests (`guardedLookup` of `packages/server/src/webhooks/ssrf.ts`):
//! a reqwest DNS resolver that refuses blocked addresses and pins the connection to the checked ones, plus a
//! client that checks IP-literal targets and never follows redirects (Node `send.ts`: "redirect not followed").
//!
//! What the connection can reach: a host name only through `GuardedResolver` (hyper connects to exactly the
//! addresses it returns, no second resolution); an IP literal skips the resolver, so `guarded_client` runs
//! `check_target` first; the redirect policy re-checks a redirect target and refuses a blocked one, and stops
//! (does not follow) the others; env proxies are off, so the connection never goes to a proxy instead.

use std::error::Error;
use std::future::Future;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;

use awm_core::webhooks::ssrf::{
    BlockedAddressError, WebhookPolicy, blocked_reason, check_target, target_of,
};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::redirect;
use url::Url;

pub type BoxError = Box<dyn Error + Send + Sync>;
pub type LookupFuture = Pin<Box<dyn Future<Output = io::Result<Vec<IpAddr>>> + Send>>;
/// All addresses of a host name (`dns.lookup` with `{ all: true }`); injectable so tests resolve without real DNS.
pub type LookupAll = Arc<dyn Fn(String) -> LookupFuture + Send + Sync>;

/// The system resolver (getaddrinfo through tokio).
pub fn system_lookup() -> LookupAll {
    Arc::new(|host| {
        Box::pin(async move {
            Ok(tokio::net::lookup_host((host.as_str(), 0))
                .await?
                .map(|a| a.ip())
                .collect())
        })
    })
}

/// Resolves every address of the host and fails with `BlockedAddressError` when **any** of them is blocked
/// (mixed public + private answers, DNS rebinding), else returns exactly the checked addresses on `port`.
#[derive(Clone)]
pub struct GuardedResolver {
    pub policy: WebhookPolicy,
    pub port: u16,
    pub lookup: LookupAll,
}

impl GuardedResolver {
    pub async fn resolve_host(&self, host: String) -> Result<Vec<SocketAddr>, BoxError> {
        let addrs = (self.lookup)(host.clone()).await?;
        if addrs.is_empty() {
            return Err(
                io::Error::new(io::ErrorKind::NotFound, format!("No address for {host}")).into(),
            );
        }
        for a in &addrs {
            if let Some(reason) = blocked_reason(&a.to_string(), self.port, &self.policy) {
                return Err(BlockedAddressError(format!("{reason} (resolved from {host})")).into());
            }
        }
        Ok(addrs
            .into_iter()
            .map(|ip| SocketAddr::new(ip, self.port))
            .collect())
    }
}

impl Resolve for GuardedResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let this = self.clone();
        let host = name.as_str().to_string();
        Box::pin(async move { Ok(Box::new(this.resolve_host(host).await?.into_iter()) as Addrs) })
    }
}

/// Redirects are never followed; a redirect to a blocked IP-literal target fails with `BlockedAddressError`.
pub fn redirect_policy(policy: WebhookPolicy) -> redirect::Policy {
    redirect::Policy::custom(move |attempt| match check_target(attempt.url(), &policy) {
        Err(e) => attempt.error(e),
        Ok(()) => attempt.stop(),
    })
}

/// A client for one request to `url` (no connection reuse across targets, as Node's agent-less requests):
/// checks an IP-literal host, resolves names through `GuardedResolver` on the URL's port, no proxy, no redirects.
pub fn guarded_client(
    url: &Url,
    policy: WebhookPolicy,
    lookup: LookupAll,
) -> Result<reqwest::Client, BoxError> {
    check_target(url, &policy)?;
    let (_, port) = target_of(url);
    Ok(reqwest::Client::builder()
        .no_proxy()
        .redirect(redirect_policy(policy))
        .dns_resolver(GuardedResolver {
            policy,
            port,
            lookup,
        })
        .build()?)
}

/// The `BlockedAddressError` somewhere in an error's source chain (blocked targets are never retried).
pub fn blocked_error<'a>(e: &'a (dyn Error + 'static)) -> Option<&'a BlockedAddressError> {
    let mut cur = Some(e);
    while let Some(err) = cur {
        if let Some(b) = err.downcast_ref::<BlockedAddressError>() {
            return Some(b);
        }
        cur = err.source();
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const STRICT: WebhookPolicy = WebhookPolicy {
        allow_private: false,
        self_port: Some(4000),
    };
    const LAN: WebhookPolicy = WebhookPolicy {
        allow_private: true,
        self_port: Some(4000),
    };

    fn fake(answers: &[&str]) -> LookupAll {
        let ips: Vec<IpAddr> = answers.iter().map(|a| a.parse().unwrap()).collect();
        Arc::new(move |_| {
            let ips = ips.clone();
            Box::pin(async move { Ok(ips) })
        })
    }

    async fn run(answers: &[&str], policy: WebhookPolicy) -> Result<Vec<SocketAddr>, BoxError> {
        GuardedResolver {
            policy,
            port: 443,
            lookup: fake(answers),
        }
        .resolve_host("example.test".into())
        .await
    }

    fn blocked_msg(r: Result<Vec<SocketAddr>, BoxError>) -> String {
        let e = r.expect_err("should be blocked");
        blocked_error(e.as_ref())
            .expect("BlockedAddressError")
            .0
            .clone()
    }

    // guardedLookup: 'rejects a mixed public + private answer (any blocked address fails)'
    #[tokio::test]
    async fn rejects_mixed_answer() {
        let m = blocked_msg(run(&["93.184.216.34", "10.0.0.5"], STRICT).await);
        assert_eq!(
            m,
            "blocked address 10.0.0.5 (private; set AWM_WEBHOOK_ALLOW_PRIVATE=1 to allow) (resolved from example.test)"
        );
    }

    // guardedLookup: 'rejects a DNS answer with a private IP, allows it with allowPrivate'
    #[tokio::test]
    async fn private_answer_and_allow_private() {
        blocked_msg(run(&["192.168.0.10"], STRICT).await);
        assert_eq!(
            run(&["192.168.0.10"], LAN).await.unwrap(),
            vec!["192.168.0.10:443".parse().unwrap()]
        );
    }

    // guardedLookup: 'returns the first address, or all of them when asked' (reqwest always takes all: every
    // checked address, on the request port, in answer order; none other).
    #[tokio::test]
    async fn returns_all_checked_addresses() {
        let got = run(&["93.184.216.34", "2606:2800::1"], STRICT)
            .await
            .unwrap();
        let want: Vec<SocketAddr> = vec![
            "93.184.216.34:443".parse().unwrap(),
            "[2606:2800::1]:443".parse().unwrap(),
        ];
        assert_eq!(got, want);
        let e = run(&[], STRICT).await.expect_err("no address");
        assert_eq!(e.to_string(), "No address for example.test");
        assert!(blocked_error(e.as_ref()).is_none());
    }

    // Rust addition: the metadata / special ranges of the brief, as DNS answers.
    #[tokio::test]
    async fn blocks_special_answers() {
        for ip in [
            "127.0.0.1",
            "169.254.169.254",
            "100.64.0.1",
            "100.100.100.200",
            "fd00:ec2::254",
            "::ffff:127.0.0.1",
            "64:ff9b::a9fe:a9fe",
            "::10.0.0.1",
        ] {
            blocked_msg(run(&[ip], STRICT).await);
        }
        for ip in [
            "169.254.169.254",
            "100.100.100.200",
            "fd00:ec2::254",
            "64:ff9b::a9fe:a9fe",
        ] {
            blocked_msg(run(&[ip], LAN).await);
        }
        // allow_private, but AWM's own port.
        let own = GuardedResolver {
            policy: LAN,
            port: 4000,
            lookup: fake(&["127.0.0.1"]),
        };
        assert!(blocked_msg(own.resolve_host("x".into()).await).contains("AWM's own port"));
    }

    #[test]
    fn literal_targets_are_checked_before_sending() {
        let u = |s: &str| Url::parse(s).unwrap();
        let e = guarded_client(
            &u("http://169.254.169.254/latest/meta-data"),
            LAN,
            fake(&[]),
        )
        .unwrap_err();
        assert_eq!(
            blocked_error(e.as_ref()).unwrap().0,
            "blocked address 169.254.169.254"
        );
        assert!(guarded_client(&u("http://[::ffff:7f00:1]/"), STRICT, fake(&[])).is_err());
        assert!(guarded_client(&u("http://example.test/"), STRICT, fake(&[])).is_ok());
    }
}
