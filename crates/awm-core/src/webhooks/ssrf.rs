//! `packages/server/src/webhooks/ssrf.ts`: the outbound address policy of webhook requests (CONTRACT "Webhooks", SSRF).
//! Pure part only; the guarded DNS resolver and HTTP client live in `awm-integrations`.

use std::net::{Ipv4Addr, Ipv6Addr};

use url::Url;

use crate::net::{cidr_contains, parse_cidr};

/// Outbound policy of webhook requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WebhookPolicy {
    /// `AWM_WEBHOOK_ALLOW_PRIVATE=1`: allow loopback / private / CGNAT targets (self-hosted ntfy on the LAN).
    pub allow_private: bool,
    /// AWM's own port: loopback / private targets on it stay blocked even with `allow_private` (no feedback loops).
    pub self_port: Option<u16>,
}

/// A target address is not allowed; never retried. Node's `BlockedAddressError` (code `EAWMBLOCKED`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockedAddressError(pub String);

impl BlockedAddressError {
    pub const CODE: &'static str = "EAWMBLOCKED";
}

impl std::fmt::Display for BlockedAddressError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for BlockedAddressError {}

// Always blocked: "this network", link-local (cloud metadata 169.254.169.254), multicast, reserved, broadcast,
// unspecified, IPv6 link-local / multicast, and the well-known metadata addresses inside private ranges.
const ALWAYS: &[&str] = &[
    "0.0.0.0/8",
    "169.254.0.0/16",
    "224.0.0.0/4",
    "240.0.0.0/4",        // includes 255.255.255.255
    "100.100.100.200/32", // Alibaba Cloud metadata (inside 100.64.0.0/10)
    "::/128",
    "fe80::/10",
    "ff00::/8",
    "fd00:ec2::254/128", // AWS IMDS over IPv6 (inside fc00::/7)
];

// Blocked unless allow_private: loopback, RFC 1918, CGNAT, benchmarking, IPv6 loopback / ULA.
const PRIVATE: &[&str] = &[
    "127.0.0.0/8",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "100.64.0.0/10",
    "198.18.0.0/15",
    "::1/128",
    "fc00::/7",
];

fn in_list(list: &[&str], ip: &str) -> bool {
    list.iter()
        .any(|c| parse_cidr(c).is_some_and(|c| cidr_contains(&c, ip)))
}

fn strip_zone(a: &str) -> &str {
    a.split_once('%').map_or(a, |(a, _)| a)
}

/// `net.isIP`: 4, 6 or 0 (an IPv6 zone id is allowed).
fn ip_family(ip: &str) -> u8 {
    if ip.parse::<Ipv4Addr>().is_ok() {
        4
    } else if strip_zone(ip).parse::<Ipv6Addr>().is_ok() {
        6
    } else {
        0
    }
}

/// The 8 16-bit groups of an IPv6 address (zone id ignored, dotted IPv4 tail allowed), or `None`.
pub fn parse_ipv6(address: &str) -> Option<[u16; 8]> {
    strip_zone(address)
        .parse::<Ipv6Addr>()
        .ok()
        .map(|a| a.segments())
}

/// The IPv4 address embedded in an IPv4-mapped (`::ffff:a.b.c.d`), NAT64 (`64:ff9b::/96`) or deprecated
/// IPv4-compatible (`::a.b.c.d`) IPv6 address, else `None`. Such addresses are judged by their IPv4 part.
pub fn embedded_ipv4(address: &str) -> Option<String> {
    let g = parse_ipv6(address)?;
    let zero = |from: usize, to: usize| g[from..to].iter().all(|x| *x == 0);
    let mapped = zero(0, 5) && g[5] == 0xffff;
    let nat64 = g[0] == 0x64 && g[1] == 0xff9b && zero(2, 6);
    let compat = zero(0, 6) && !(g[6] == 0 && g[7] <= 1);
    if !mapped && !nat64 && !compat {
        return None;
    }
    let [a, b] = g[6].to_be_bytes();
    let [c, d] = g[7].to_be_bytes();
    Some(Ipv4Addr::new(a, b, c, d).to_string())
}

/// Why `ip` (on `port`) may not be contacted under `policy`, or `None` when it is allowed.
pub fn blocked_reason(ip: &str, port: u16, policy: &WebhookPolicy) -> Option<String> {
    let family = ip_family(ip);
    if family == 0 {
        return Some(format!("blocked address {ip} (not an IP address)"));
    }
    if family == 6
        && let Some(v4) = embedded_ipv4(ip)
    {
        return blocked_reason(&v4, port, policy)
            .map(|inner| format!("blocked address {ip} ({inner})"));
    }
    let bare = strip_zone(ip);
    if in_list(ALWAYS, bare) {
        return Some(format!("blocked address {ip}"));
    }
    if in_list(PRIVATE, bare) {
        if !policy.allow_private {
            return Some(format!(
                "blocked address {ip} (private; set AWM_WEBHOOK_ALLOW_PRIVATE=1 to allow)"
            ));
        }
        if policy.self_port == Some(port) {
            return Some(format!("blocked address {ip}:{port} (AWM's own port)"));
        }
    }
    None
}

fn bare_host(hostname: &str) -> &str {
    hostname
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(hostname)
}

/// The target of a request: the bare host (no IPv6 brackets, WHATWG serialisation) and the effective port.
pub fn target_of(u: &Url) -> (String, u16) {
    (
        bare_host(u.host_str().unwrap_or("")).to_string(),
        u.port_or_known_default().unwrap_or(80),
    )
}

/// Static check of a webhook URL at save time: http(s) only, no credentials, IP-literal hosts and `localhost`
/// judged by `blocked_reason`. Other host names are accepted here and resolved (and checked) at send time.
/// Returns the problem, or `None` when the URL may be saved.
pub fn static_url_problem(raw: &str, policy: &WebhookPolicy) -> Option<String> {
    let Ok(u) = Url::parse(raw) else {
        return Some("Invalid URL".into());
    };
    if u.scheme() != "http" && u.scheme() != "https" {
        return Some("Only http and https URLs are allowed".into());
    }
    if !u.username().is_empty() || u.password().is_some_and(|p| !p.is_empty()) {
        return Some("URL must not contain credentials (use a custom header instead)".into());
    }
    let (host, port) = target_of(&u);
    if ip_family(&host) != 0 {
        return blocked_reason(&host, port, policy);
    }
    let lower = host.to_lowercase();
    let lower = lower.strip_suffix('.').unwrap_or(&lower);
    if lower == "localhost" || lower.ends_with(".localhost") {
        return blocked_reason("127.0.0.1", port, policy);
    }
    None
}

/// Send-time check of a request URL (also of a redirect target): an IP-literal host is judged by `blocked_reason`
/// here, because IP literals never reach the guarded DNS resolver. Host names pass (the resolver checks them).
pub fn check_target(u: &Url, policy: &WebhookPolicy) -> Result<(), BlockedAddressError> {
    let (host, port) = target_of(u);
    if ip_family(&host) == 0 {
        return Ok(());
    }
    blocked_reason(&host, port, policy).map_or(Ok(()), |r| Err(BlockedAddressError(r)))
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

    fn blocked(ip: &str, port: u16, p: &WebhookPolicy) -> String {
        blocked_reason(ip, port, p).unwrap_or_else(|| panic!("{ip}:{port} should be blocked"))
    }

    // blockedReason: 'blocks %s by default'
    #[test]
    fn blocks_by_default() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.5",
            "100.64.0.1",
            "169.254.169.254",
            "0.0.0.0",
            "224.0.0.1",
            "255.255.255.255",
            "::1",
            "::",
            "fe80::1",
            "fc00::1",
            "fd00:ec2::254",
            "ff02::1",
            "::ffff:10.0.0.1",
            "::ffff:127.0.0.1",
            "::ffff:a9fe:a9fe",
            "64:ff9b::a00:1",
            "::10.0.0.1",
            // Rust additions: CGNAT edge, Alibaba metadata, benchmarking range.
            "100.127.255.255",
            "100.100.100.200",
            "198.19.0.1",
        ] {
            assert!(
                blocked(ip, 80, &STRICT).starts_with("blocked address"),
                "{ip}"
            );
        }
    }

    // blockedReason: 'allows public %s'
    #[test]
    fn allows_public() {
        for ip in [
            "93.184.216.34",
            "1.1.1.1",
            "2606:4700:4700::1111",
            "::ffff:8.8.8.8",
            "64:ff9b::808:808",
            "100.128.0.1",
        ] {
            assert_eq!(blocked_reason(ip, 443, &STRICT), None, "{ip}");
        }
    }

    // blockedReason: 'allowPrivate permits private / loopback, but not link-local, metadata or AWM own port'
    #[test]
    fn allow_private_and_self_port() {
        assert_eq!(blocked_reason("192.168.1.5", 80, &LAN), None);
        assert_eq!(blocked_reason("127.0.0.1", 8080, &LAN), None);
        assert_eq!(blocked_reason("::1", 8080, &LAN), None);
        assert!(blocked("169.254.169.254", 80, &LAN).contains("blocked"));
        assert!(blocked("fe80::1", 80, &LAN).contains("blocked"));
        assert!(blocked("100.100.100.200", 80, &LAN).contains("blocked"));
        assert!(blocked("fd00:ec2::254", 80, &LAN).contains("blocked"));
        assert!(blocked("127.0.0.1", 4000, &LAN).contains("own port"));
        assert!(blocked("::ffff:127.0.0.1", 4000, &LAN).contains("own port"));
        assert_eq!(blocked_reason("8.8.8.8", 4000, &LAN), None);
    }

    // blockedReason: 'rejects non-IP input'
    #[test]
    fn rejects_non_ip() {
        assert!(blocked("example.com", 80, &STRICT).contains("not an IP"));
        // Node's isIP rejects leading zeros and a trailing dot as well.
        assert!(blocked("01.1.1.1", 80, &STRICT).contains("not an IP"));
        assert!(blocked("1.2.3.4.", 80, &STRICT).contains("not an IP"));
    }

    // Byte-identical messages (outputs of the Node implementation).
    #[test]
    fn messages_match_node() {
        let cases: [(&str, u16, &WebhookPolicy, &str); 5] = [
            (
                "10.0.0.5",
                443,
                &STRICT,
                "blocked address 10.0.0.5 (private; set AWM_WEBHOOK_ALLOW_PRIVATE=1 to allow)",
            ),
            (
                "169.254.169.254",
                80,
                &LAN,
                "blocked address 169.254.169.254",
            ),
            (
                "127.0.0.1",
                4000,
                &LAN,
                "blocked address 127.0.0.1:4000 (AWM's own port)",
            ),
            (
                "::ffff:a9fe:a9fe",
                80,
                &LAN,
                "blocked address ::ffff:a9fe:a9fe (blocked address 169.254.169.254)",
            ),
            ("x", 80, &LAN, "blocked address x (not an IP address)"),
        ];
        for (ip, port, p, want) in cases {
            assert_eq!(blocked(ip, port, p), want);
        }
    }

    // IPv6 helpers: 'parses compressed, full and dotted forms'
    #[test]
    fn parses_ipv6_forms() {
        assert_eq!(parse_ipv6("::1"), Some([0, 0, 0, 0, 0, 0, 0, 1]));
        assert_eq!(
            parse_ipv6("2001:db8::8:800:200c:417a"),
            Some([0x2001, 0xdb8, 0, 0, 8, 0x800, 0x200c, 0x417a])
        );
        assert_eq!(
            parse_ipv6("::ffff:1.2.3.4"),
            Some([0, 0, 0, 0, 0, 0xffff, 0x102, 0x304])
        );
        assert_eq!(
            parse_ipv6("fe80::1%eth0"),
            Some([0xfe80, 0, 0, 0, 0, 0, 0, 1])
        );
        assert_eq!(parse_ipv6("1::2::3"), None);
        assert_eq!(parse_ipv6("12345::"), None);
    }

    // IPv6 helpers: 'extracts embedded IPv4 of mapped, NAT64 and compatible addresses only'
    #[test]
    fn extracts_embedded_ipv4() {
        assert_eq!(
            embedded_ipv4("::ffff:10.0.0.1").as_deref(),
            Some("10.0.0.1")
        );
        assert_eq!(embedded_ipv4("64:ff9b::a00:1").as_deref(), Some("10.0.0.1"));
        assert_eq!(embedded_ipv4("::a00:1").as_deref(), Some("10.0.0.1"));
        assert_eq!(embedded_ipv4("::1"), None);
        assert_eq!(embedded_ipv4("2001:db8::1"), None);
    }

    // staticUrlProblem: 'accepts public host names and IPs, rejects credentials, other schemes and blocked literals'
    #[test]
    fn static_url_checks() {
        let p = |u: &str, pol: &WebhookPolicy| static_url_problem(u, pol);
        let has = |u: &str, pol: &WebhookPolicy, s: &str| {
            let r = p(u, pol).unwrap_or_else(|| panic!("{u} should be rejected"));
            assert!(r.contains(s), "{u}: {r}");
        };
        assert_eq!(p("https://hooks.slack.com/services/x", &STRICT), None);
        assert_eq!(p("http://93.184.216.34:8080/", &STRICT), None);
        has("https://a:b@example.com/", &STRICT, "credentials");
        has("ftp://example.com/", &STRICT, "http");
        has("not a url", &STRICT, "Invalid");
        has("http://[::1]:9/", &STRICT, "blocked");
        has("http://localhost/", &STRICT, "private");
        has("http://api.localhost./", &STRICT, "private");
        assert_eq!(p("http://localhost:8080/", &LAN), None);
        has("http://localhost:4000/api/projects", &LAN, "own port");
        // Names are resolved (and checked) at send time.
        assert_eq!(p("http://10.0.0.1.nip.io/", &STRICT), None);
    }

    // Odd hosts: WHATWG parsing as Node's `new URL` (expected strings are Node's output).
    #[test]
    fn odd_hosts_like_node() {
        let want = "blocked address 127.0.0.1 (private; set AWM_WEBHOOK_ALLOW_PRIVATE=1 to allow)";
        for u in [
            "http://2130706433/",
            "http://0x7f.1/",
            "http://0177.0.0.1/",
            "http://127.1/",
            "http://0x7f000001/",
            "http://%31%32%37.0.0.1/",
            "http://127.0.0.1./",
            "http://LOCALHOST/",
            "http://localhost./",
        ] {
            assert_eq!(static_url_problem(u, &STRICT).as_deref(), Some(want), "{u}");
        }
        assert_eq!(
            static_url_problem("http://[::ffff:127.0.0.1]:4000/", &LAN).as_deref(),
            Some("blocked address ::ffff:7f00:1 (blocked address 127.0.0.1:4000 (AWM's own port))")
        );
        assert_eq!(
            static_url_problem("http://[::]/", &LAN).as_deref(),
            Some("blocked address ::")
        );
        // `http://1.2.3/` is 1.2.0.3 (public).
        assert_eq!(static_url_problem("http://1.2.3/", &STRICT), None);
        assert_eq!(
            static_url_problem("http://[fe80::1%25eth0]/", &STRICT).as_deref(),
            Some("Invalid URL")
        );
        assert_eq!(
            static_url_problem("http://exa mple.com/", &STRICT).as_deref(),
            Some("Invalid URL")
        );
        assert!(
            static_url_problem("javascript:alert(1)", &STRICT).is_some_and(|r| r.contains("http"))
        );
        // Userinfo: an empty `:@` is no credential in Node either; a bare user name is.
        assert_eq!(static_url_problem("http://:@example.com/", &STRICT), None);
        assert!(
            static_url_problem("http://a@example.com/", &STRICT)
                .is_some_and(|r| r.contains("credentials"))
        );
    }

    #[test]
    fn target_and_check() {
        let u = |s: &str| Url::parse(s).unwrap();
        assert_eq!(target_of(&u("https://x/")), ("x".into(), 443));
        assert_eq!(target_of(&u("http://x:443/")), ("x".into(), 443));
        assert_eq!(target_of(&u("http://[::1]/")), ("::1".into(), 80));
        assert_eq!(check_target(&u("http://example.test/"), &STRICT), Ok(()));
        assert_eq!(check_target(&u("http://8.8.8.8/"), &STRICT), Ok(()));
        assert!(check_target(&u("http://169.254.169.254/latest"), &LAN).is_err());
        assert!(check_target(&u("http://2130706433/"), &STRICT).is_err());
        assert!(check_target(&u("http://127.0.0.1:4000/"), &LAN).is_err());
        assert_eq!(check_target(&u("http://127.0.0.1:4001/"), &LAN), Ok(()));
    }
}
