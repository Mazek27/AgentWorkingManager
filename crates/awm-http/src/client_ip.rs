//! Client IP behind the proxy (`http/client-ip.ts`, CONTRACT "Reverse proxy"): `AWM_TRUST_PROXY`, `AWM_LOCAL_PEERS`,
//! `X-Forwarded-For` / `X-Forwarded-Proto` of a trusted peer.

use awm_core::net::{Cidr, cidr_contains, is_loopback_address, normalize_ip, parse_cidr};
use axum::extract::{ConnectInfo, Request};
use axum::http::HeaderMap;
use axum::middleware::Next;
use axum::response::Response;
use std::net::SocketAddr;

/// Trusted reverse proxies and extra local peers. Both empty = the TCP peer is the client, only loopback is local.
#[derive(Debug, Clone, Default)]
pub struct ProxyConfig {
    /// Peers whose `X-Forwarded-For` / `X-Forwarded-Proto` are believed (`AWM_TRUST_PROXY`).
    pub trusted: Vec<Cidr>,
    /// Client addresses that count as local like loopback (`AWM_LOCAL_PEERS`).
    pub local_peers: Vec<Cidr>,
    pub trusted_labels: Vec<String>,
    pub local_labels: Vec<String>,
    pub warnings: Vec<String>,
}

const ROUTE_FILE: &str = "/proc/net/route";

/// The IPv4 default gateways in a `/proc/net/route` text (little-endian hex gateway column, destination and mask 0,
/// RTF_GATEWAY set).
pub fn default_gateways(route_text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in route_text.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 8 {
            continue;
        }
        let (dest, gw, flags, mask) = (cols[1], cols[2], cols[3], cols[7]);
        if dest != "00000000" || mask != "00000000" || gw.len() != 8 {
            continue;
        }
        let (Ok(n), Ok(f)) = (u32::from_str_radix(gw, 16), u32::from_str_radix(flags, 16)) else {
            continue;
        };
        if f & 0x2 == 0 || n == 0 {
            continue;
        }
        let ip = format!(
            "{}.{}.{}.{}",
            n & 0xff,
            (n >> 8) & 0xff,
            (n >> 16) & 0xff,
            (n >> 24) & 0xff
        );
        if !out.contains(&ip) {
            out.push(ip);
        }
    }
    out
}

/// The IPv4 subnets this machine is directly attached to, from a `/proc/net/route` text: on-link routes (no gateway,
/// non-zero mask) as `a.b.c.d/prefix`. What Node's `subnet` keyword reads from its network interfaces.
pub fn interface_subnets(route_text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in route_text.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 8 {
            continue;
        }
        let (Ok(dest), Ok(gw), Ok(mask)) = (
            u32::from_str_radix(cols[1], 16),
            u32::from_str_radix(cols[2], 16),
            u32::from_str_radix(cols[7], 16),
        ) else {
            continue;
        };
        if gw != 0 || mask == 0 {
            continue;
        }
        // the columns are little-endian: the first octet is the lowest byte
        let cidr = format!(
            "{}.{}.{}.{}/{}",
            dest & 0xff,
            (dest >> 8) & 0xff,
            (dest >> 16) & 0xff,
            (dest >> 24) & 0xff,
            mask.count_ones()
        );
        if !out.contains(&cidr) {
            out.push(cidr);
        }
    }
    out
}

fn label(c: &Cidr) -> String {
    let t = c.text();
    if c.prefix as usize == c.bytes.len() * 8 {
        t[..t.find('/').unwrap_or(t.len())].to_string()
    } else {
        t
    }
}

/// Reads `AWM_TRUST_PROXY` (addresses, CIDRs) and `AWM_LOCAL_PEERS` (addresses, CIDRs, keyword `gateway` = the IPv4
/// default gateway of `route_table`; keyword `subnet` = the IPv4 subnets this machine is attached to, from the same
/// table). A keyword that finds nothing warns and trusts nobody (the safe side).
/// `Err` names the variable and the entry.
pub fn load_proxy_config(
    get: impl Fn(&str) -> Option<String>,
    route_table: Option<&str>,
) -> Result<ProxyConfig, String> {
    let mut cfg = ProxyConfig::default();
    let parse = |name: &str,
                 keyword: &str,
                 out: &mut Vec<Cidr>,
                 labels: &mut Vec<String>,
                 warnings: &mut Vec<String>| {
        let mut seen: Vec<String> = Vec::new();
        for raw in get(name).unwrap_or_default().split(',') {
            let entry = raw.trim();
            if entry.is_empty() {
                continue;
            }
            let lower = entry.to_lowercase();
            let (cidrs, suffix): (Vec<Cidr>, String) = if lower == keyword {
                let found: Vec<Cidr> = match (keyword, route_table) {
                    ("gateway", Some(t)) => default_gateways(t)
                        .iter()
                        .filter_map(|g| parse_cidr(g))
                        .collect(),
                    ("subnet", Some(t)) => interface_subnets(t)
                        .iter()
                        .filter_map(|g| parse_cidr(g))
                        .collect(),
                    _ => Vec::new(),
                };
                if found.is_empty() {
                    warnings.push(format!(
                        "{name}: keyword \"{keyword}\" found nothing (no route in {ROUTE_FILE})"
                    ));
                }
                (found, format!(" ({keyword})"))
            } else {
                match parse_cidr(entry) {
                    Some(c) => (vec![c], String::new()),
                    None => {
                        return Err(format!(
                            "Invalid {name} entry {entry:?}: expected an IPv4/IPv6 address or CIDR or the keyword \"{keyword}\""
                        ));
                    }
                }
            };
            for c in cidrs {
                if seen.contains(&c.text()) {
                    continue;
                }
                seen.push(c.text());
                labels.push(format!("{}{suffix}", label(&c)));
                out.push(c);
            }
        }
        Ok(())
    };
    let (mut t, mut tl, mut w) = (Vec::new(), Vec::new(), Vec::new());
    parse("AWM_TRUST_PROXY", "subnet", &mut t, &mut tl, &mut w)?;
    let (mut l, mut ll) = (Vec::new(), Vec::new());
    parse("AWM_LOCAL_PEERS", "gateway", &mut l, &mut ll, &mut w)?;
    cfg.trusted = t;
    cfg.trusted_labels = tl;
    cfg.local_peers = l;
    cfg.local_labels = ll;
    cfg.warnings = w;
    Ok(cfg)
}

/// Reads `/proc/net/route` for [`load_proxy_config`] (`None` when unreadable).
pub fn read_route_table() -> Option<String> {
    std::fs::read_to_string(ROUTE_FILE).ok()
}

/// Why the default gateway may stand for clients of other machines: the board is published on `bind` beyond loopback and
/// Docker does not keep their source address. `None` = it does (native Linux) or only this host can connect.
fn shared_gateway_reason(bind: &str, osrelease: &str, uid_map: &str) -> Option<&'static str> {
    let bind = bind.trim_matches(['[', ']']);
    if bind.is_empty() || bind == "localhost" || is_loopback_address(bind) {
        return None;
    }
    let kernel = osrelease.to_lowercase();
    // rootless maps container root to one unprivileged uid; userns-remap (keeps addresses) maps a whole range
    let rootless = uid_map.lines().any(|l| {
        let c: Vec<&str> = l.split_whitespace().collect();
        matches!(c[..], ["0", outside, "1"] if outside != "0")
    });
    if ["linuxkit", "microsoft", "orbstack"]
        .iter()
        .any(|k| kernel.contains(k))
    {
        Some("Docker runs in a desktop VM")
    } else if rootless {
        Some("Docker is rootless")
    } else if bind.contains(':') {
        Some("Docker proxies IPv6 clients to the IPv4 compose network")
    } else {
        None
    }
}

/// Drops the compose default `AWM_LOCAL_PEERS=gateway` when every LAN client would arrive as the gateway, i.e. as a
/// token-free admin. docker-compose.yml passes `AWM_BIND` and `AWM_LOCAL_PEERS_EXPLICIT` (non-empty = the user chose
/// the value, also an empty one, which always wins); without `AWM_BIND` nothing changes.
pub fn guard_default_gateway(
    cfg: &mut ProxyConfig,
    get: impl Fn(&str) -> Option<String>,
    osrelease: &str,
    uid_map: &str,
) {
    let var = |name: &str| get(name).unwrap_or_default().trim().to_string();
    if cfg.local_peers.is_empty() || !var("AWM_LOCAL_PEERS_EXPLICIT").is_empty() {
        return;
    }
    let bind = var("AWM_BIND");
    if let Some(reason) = shared_gateway_reason(&bind, osrelease, uid_map) {
        cfg.local_peers.clear();
        cfg.local_labels.clear();
        cfg.warnings.push(format!(
            "proxy: AWM_BIND={bind} and {reason}, so LAN clients can look like the Docker host: the default AWM_LOCAL_PEERS=gateway is ignored and every client needs the token. Set AWM_LOCAL_PEERS explicitly to override."
        ));
    }
}

/// Startup lines (only for what is set); `warnings` go to stderr.
pub fn proxy_log_lines(cfg: &ProxyConfig) -> (Vec<String>, Vec<String>) {
    let mut lines = Vec::new();
    if !cfg.trusted_labels.is_empty() {
        lines.push(format!(
            "proxy: trusting X-Forwarded-For / X-Forwarded-Proto from {} (AWM_TRUST_PROXY)",
            cfg.trusted_labels.join(", ")
        ));
    }
    if !cfg.local_labels.is_empty() {
        lines.push(format!(
            "proxy: clients from loopback, {} count as local, like loopback (AWM_LOCAL_PEERS)",
            cfg.local_labels.join(", ")
        ));
    }
    (
        lines,
        cfg.warnings
            .iter()
            .map(|w| format!("WARNING {w}"))
            .collect(),
    )
}

fn matches_any(list: &[Cidr], ip: &str) -> bool {
    list.iter().any(|c| cidr_contains(c, ip))
}

/// The client IP behind `peer` (CONTRACT "Reverse proxy"). An untrusted (or unknown) peer is the client and its
/// `X-Forwarded-For` is ignored. From a trusted peer the header (all instances, comma-separated) is walked right to
/// left, skipping trusted hops: the first untrusted one is the client; all trusted -> the left-most; a malformed entry
/// stops the walk at the last valid hop seen (or the peer); no header -> the peer.
pub fn resolve_client_ip(
    peer: Option<&str>,
    xff: Option<&str>,
    trusted: &[Cidr],
) -> Option<String> {
    let p = peer.map(|p| normalize_ip(p).unwrap_or_else(|| p.to_string()));
    let peer_ip = p.as_deref()?;
    let Some(xff) = xff.filter(|x| !x.is_empty()) else {
        return p;
    };
    if trusted.is_empty() || !matches_any(trusted, peer_ip) {
        return p;
    }
    let mut client = peer_ip.to_string();
    for hop in xff.split(',').rev() {
        let Some(ip) = normalize_ip(hop) else {
            return Some(client);
        };
        client = ip.clone();
        if !matches_any(trusted, &ip) {
            return Some(ip);
        }
    }
    Some(client)
}

/// The last value of a comma-separated header (all instances), trimmed.
pub fn last_value(headers: &HeaderMap, name: &str) -> Option<String> {
    let all: Vec<&str> = headers
        .get_all(name)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();
    all.join(",")
        .rsplit(',')
        .next()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

/// What the server knows about a request's client (a request extension set by [`client_middleware`]).
#[derive(Debug, Clone)]
pub struct ClientInfo {
    /// Canonical text, `"unknown"` without socket info: the rate-limit key.
    pub ip: String,
    /// Loopback or in `AWM_LOCAL_PEERS`, and known (the token / rate-limit exemption).
    pub local: bool,
    /// `X-Forwarded-Proto` of a trusted peer: `Some(true)` = https; `None` = not forwarded.
    pub forwarded_secure: Option<bool>,
}

impl ClientInfo {
    /// Whether the client used https: the trusted proxy's `X-Forwarded-Proto`, else the request scheme (never https
    /// here: TLS is terminated by the proxy; `AWM_TLS_*` is the boot ticket's).
    pub fn secure(&self) -> bool {
        self.forwarded_secure.unwrap_or(false)
    }
}

/// Whether a resolved client IP is local: loopback or in `AWM_LOCAL_PEERS`.
pub fn is_local_ip(cfg: &ProxyConfig, ip: &str) -> bool {
    is_loopback_address(ip) || matches_any(&cfg.local_peers, ip)
}

/// The TCP peer address of a request: the `ConnectInfo` of `axum::serve`; tests insert it by hand. `None` without it.
pub fn peer_of(req: &Request) -> Option<String> {
    req.extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip().to_string())
}

/// Resolves the client once per request and stores [`ClientInfo`] (Node: `createClientResolver`, `protoMiddleware`).
pub async fn client_middleware(
    axum::extract::State(app): axum::extract::State<std::sync::Arc<crate::AppState>>,
    mut req: Request,
    next: Next,
) -> Response {
    let cfg = &app.proxy;
    let peer = peer_of(&req);
    let xff: Option<String> = {
        let all: Vec<&str> = req
            .headers()
            .get_all("x-forwarded-for")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .collect();
        (!all.is_empty()).then(|| all.join(","))
    };
    let ip = resolve_client_ip(peer.as_deref(), xff.as_deref(), &cfg.trusted)
        .unwrap_or_else(|| "unknown".into());
    let trusted_peer = peer
        .as_deref()
        .is_some_and(|p| matches_any(&cfg.trusted, p));
    let forwarded_secure = if trusted_peer {
        last_value(req.headers(), "x-forwarded-proto")
            .map(|p| p.to_lowercase())
            .and_then(|p| match p.as_str() {
                "https" => Some(true),
                "http" => Some(false),
                _ => None,
            })
    } else {
        None
    };
    let local = ip != "unknown" && is_local_ip(cfg, &ip);
    req.extensions_mut().insert(ClientInfo {
        ip,
        local,
        forwarded_secure,
    });
    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cidrs(v: &[&str]) -> Vec<Cidr> {
        v.iter().map(|c| parse_cidr(c).unwrap()).collect()
    }

    // The route table of the board's container (docker network 172.18.0.0/16).
    #[test]
    fn subnet_keyword_trusts_the_attached_networks() {
        let routes = "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n\
                      eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n\
                      eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n";
        assert_eq!(interface_subnets(routes), ["172.18.0.0/16"]);
        let env = |k: &str| (k == "AWM_TRUST_PROXY").then(|| "subnet".to_string());
        let cfg = load_proxy_config(env, Some(routes)).unwrap();
        assert_eq!(cfg.trusted_labels, ["172.18.0.0/16 (subnet)"]);
        assert!(cfg.warnings.is_empty());
        assert_eq!(
            resolve_client_ip(Some("172.18.0.5"), Some("192.168.1.21"), &cfg.trusted).as_deref(),
            Some("192.168.1.21")
        );
        assert_eq!(load_proxy_config(env, None).unwrap().warnings.len(), 1);
    }

    // Ported from client-ip.test.ts "resolveClientIp".
    #[test]
    fn untrusted_peer_is_the_client() {
        let t = cidrs(&["10.0.0.0/8"]);
        assert_eq!(
            resolve_client_ip(Some("1.2.3.4"), Some("9.9.9.9"), &t).as_deref(),
            Some("1.2.3.4")
        );
        assert_eq!(
            resolve_client_ip(Some("1.2.3.4"), Some("9.9.9.9"), &[]).as_deref(),
            Some("1.2.3.4")
        );
        assert_eq!(resolve_client_ip(None, Some("9.9.9.9"), &t), None);
    }

    #[test]
    fn trusted_peer_walks_xff_from_the_right() {
        let t = cidrs(&["10.0.0.0/8"]);
        assert_eq!(
            resolve_client_ip(Some("10.0.0.1"), Some("8.8.8.8, 10.0.0.5"), &t).as_deref(),
            Some("8.8.8.8")
        );
        assert_eq!(
            resolve_client_ip(Some("10.0.0.1"), Some("7.7.7.7, 8.8.8.8"), &t).as_deref(),
            Some("8.8.8.8")
        );
        assert_eq!(
            resolve_client_ip(Some("10.0.0.1"), Some("10.0.0.3, 10.0.0.4"), &t).as_deref(),
            Some("10.0.0.3")
        );
        assert_eq!(
            resolve_client_ip(Some("10.0.0.1"), Some("8.8.8.8, bogus"), &t).as_deref(),
            Some("10.0.0.1")
        );
        assert_eq!(
            resolve_client_ip(Some("10.0.0.1"), None, &t).as_deref(),
            Some("10.0.0.1")
        );
        assert_eq!(
            resolve_client_ip(Some("::ffff:10.0.0.1"), Some("8.8.8.8"), &t).as_deref(),
            Some("8.8.8.8")
        );
    }

    #[test]
    fn default_gateway_is_dropped_only_where_it_can_be_a_lan_client() {
        const NATIVE: &str = "7.0.0-48-generic";
        const ROOT: &str = "         0          0 4294967295\n";
        const ROOTLESS: &str =
            "         0       1000          1\n         1     100000      65536\n";
        const REMAP: &str = "         0     100000      65536\n";
        let kept = |bind: &str, explicit: &str, kernel: &str, uid_map: &str| {
            let mut cfg = ProxyConfig {
                local_peers: cidrs(&["172.18.0.1"]),
                local_labels: vec!["172.18.0.1 (gateway)".into()],
                ..Default::default()
            };
            let env = |n: &str| match n {
                "AWM_BIND" => Some(bind.to_string()),
                "AWM_LOCAL_PEERS_EXPLICIT" => Some(explicit.to_string()),
                _ => None,
            };
            guard_default_gateway(&mut cfg, env, kernel, uid_map);
            let kept = is_local_ip(&cfg, "172.18.0.1");
            assert_eq!(kept, cfg.warnings.is_empty());
            assert_eq!(kept, !cfg.local_labels.is_empty());
            kept
        };
        let vms = [
            "6.10.14-linuxkit",
            "5.15.167.4-microsoft-standard-WSL2",
            "6.12.0-orbstack-00001",
        ];
        for kernel in vms {
            assert!(!kept("0.0.0.0", "", kernel, ROOT), "{kernel}");
            assert!(kept("0.0.0.0", "1", kernel, ROOT), "explicit, {kernel}");
            for bind in ["", "127.0.0.1", "localhost", "::1", "[::1]"] {
                assert!(kept(bind, "", kernel, ROOT), "{bind} {kernel}");
            }
        }
        assert!(!kept("192.168.1.5", "", NATIVE, ROOTLESS));
        assert!(kept("127.0.0.1", "", NATIVE, ROOTLESS));
        assert!(!kept("[::]", "", NATIVE, ROOT));
        for uid_map in [ROOT, REMAP, ""] {
            assert!(kept("0.0.0.0", "", NATIVE, uid_map), "{uid_map}");
        }
    }

    // Ported from client-ip.test.ts "defaultGateways".
    #[test]
    fn gateway_from_the_route_table() {
        let t = "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n\
                 eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n\
                 eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n";
        assert_eq!(default_gateways(t), vec!["172.18.0.1".to_string()]);
        let cfg = load_proxy_config(
            |n| (n == "AWM_LOCAL_PEERS").then(|| "gateway, 192.168.1.5".to_string()),
            Some(t),
        )
        .unwrap();
        assert_eq!(
            cfg.local_labels,
            vec!["172.18.0.1 (gateway)", "192.168.1.5"]
        );
        assert!(
            load_proxy_config(
                |n| (n == "AWM_TRUST_PROXY").then(|| "nope".to_string()),
                None
            )
            .is_err()
        );
    }
}
