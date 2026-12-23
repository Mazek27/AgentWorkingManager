//! `packages/server/src/net.ts`: host and IP helpers (loopback / wildcard checks, IP and CIDR parsing).

use std::net::{Ipv4Addr, Ipv6Addr};

pub fn is_loopback_host(host: &str) -> bool {
    matches!(
        host.to_lowercase().as_str(),
        "127.0.0.1" | "::1" | "localhost" | "[::1]"
    )
}

pub fn is_wildcard_host(host: &str) -> bool {
    matches!(host.to_lowercase().as_str(), "0.0.0.0" | "::" | "[::]")
}

/// 127.0.0.0/8, ::1 and IPv4-mapped ::ffff:127.x.
pub fn is_loopback_address(address: &str) -> bool {
    let a = address.to_lowercase();
    if a == "::1" {
        return true;
    }
    let v4 = a.strip_prefix("::ffff:").unwrap_or(&a);
    ipv4_bytes(v4).is_some_and(|b| b[0] == 127)
}

/// One address of a network interface (what `os.networkInterfaces()` lists).
pub struct IfaceAddr {
    pub address: String,
    pub internal: bool,
    pub ipv6: bool,
}

/// The machine's interface addresses; empty when they cannot be listed (the allowlist then stays narrow).
pub fn local_interfaces() -> Vec<IfaceAddr> {
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .map(|i| IfaceAddr {
            address: i.ip().to_string(),
            internal: i.is_loopback(),
            ipv6: i.ip().is_ipv6(),
        })
        .collect()
}

/// Host-header literals of the non-internal interface addresses (IPv6 bracketed, link-local `fe80::` skipped), deduplicated
/// in first-seen order.
pub fn interface_hosts(addrs: &[IfaceAddr]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for info in addrs.iter().filter(|i| !i.internal) {
        let mut address = info.address.to_lowercase();
        if let Some(p) = address.find('%') {
            address.truncate(p);
        }
        let host = if info.ipv6 || address.contains(':') {
            if address.starts_with("fe80:") {
                continue;
            }
            format!("[{address}]")
        } else {
            address
        };
        if !out.contains(&host) {
            out.push(host);
        }
    }
    out
}

/// An IP network: `bytes` (4 or 16) with the host bits cleared and the prefix length.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cidr {
    pub bytes: Vec<u8>,
    pub prefix: u32,
}

impl Cidr {
    /// Canonical text, e.g. `10.0.0.0/8`, `fd00::/8`.
    pub fn text(&self) -> String {
        format!("{}/{}", format_bytes(&self.bytes), self.prefix)
    }
}

fn ipv4_bytes(a: &str) -> Option<[u8; 4]> {
    let parts: Vec<&str> = a.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut out = [0u8; 4];
    for (i, p) in parts.iter().enumerate() {
        if p.is_empty() || p.len() > 3 || !p.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        out[i] = p.parse::<u16>().ok().and_then(|n| u8::try_from(n).ok())?;
    }
    Some(out)
}

fn format_bytes(b: &[u8]) -> String {
    match b.len() {
        4 => Ipv4Addr::new(b[0], b[1], b[2], b[3]).to_string(),
        _ => {
            let mut a = [0u8; 16];
            a.copy_from_slice(b);
            Ipv6Addr::from(a).to_string()
        }
    }
}

/// Parses an IPv4 dotted quad or IPv6 (optionally `[bracketed]`, a `%zone` dropped); an IPv4-mapped IPv6 address becomes the
/// IPv4 address. Returns the 4 or 16 bytes.
pub fn parse_ip(input: &str) -> Option<Vec<u8>> {
    let mut a = input.trim().to_lowercase();
    if a.starts_with('[') && a.ends_with(']') {
        a = a[1..a.len() - 1].to_string();
    }
    if a.is_empty() {
        return None;
    }
    if a.contains(':') {
        if let Some(p) = a.rfind('%') {
            a.truncate(p);
        }
        let v6: Ipv6Addr = a.parse().ok()?;
        let o = v6.octets();
        let mapped = o[..10].iter().all(|x| *x == 0) && o[10] == 0xff && o[11] == 0xff;
        Some(if mapped { o[12..].to_vec() } else { o.to_vec() })
    } else {
        ipv4_bytes(&a).map(|b| b.to_vec())
    }
}

/// Canonical text of an IP literal (IPv6 compressed, IPv4-mapped as IPv4); `None` when not an IP.
pub fn normalize_ip(input: &str) -> Option<String> {
    parse_ip(input).map(|b| format_bytes(&b))
}

fn byte_mask(prefix: u32, i: usize) -> u8 {
    let keep = prefix.saturating_sub(i as u32 * 8).min(8);
    ((0xffu16 << (8 - keep)) & 0xff) as u8
}

/// Parses `address` or `address/prefix` (IPv4 or IPv6); host bits are cleared.
pub fn parse_cidr(input: &str) -> Option<Cidr> {
    let s = input.trim();
    let (addr, pfx) = match s.split_once('/') {
        Some((a, p)) => (a, Some(p)),
        None => (s, None),
    };
    let mut bytes = parse_ip(addr)?;
    // `::ffff:10.0.0.0/104` is the IPv4 network 10.0.0.0/8.
    let was_mapped = bytes.len() == 4 && addr.contains(':');
    let mut prefix = bytes.len() as u32 * 8;
    if let Some(p) = pfx {
        if p.is_empty() || p.len() > 3 || !p.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let n: i64 = p.parse().ok()?;
        let n = n - if was_mapped { 96 } else { 0 };
        if n < 0 || n > bytes.len() as i64 * 8 {
            return None;
        }
        prefix = n as u32;
    }
    for (i, b) in bytes.iter_mut().enumerate() {
        *b &= byte_mask(prefix, i);
    }
    Some(Cidr { bytes, prefix })
}

/// Whether the IP `address` lies in `cidr`; false for an invalid address or another family.
pub fn cidr_contains(cidr: &Cidr, address: &str) -> bool {
    let Some(b) = parse_ip(address) else {
        return false;
    };
    b.len() == cidr.bytes.len()
        && b.iter()
            .enumerate()
            .all(|(i, x)| x & byte_mask(cidr.prefix, i) == cidr.bytes[i])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts() {
        assert!(
            is_loopback_host("LOCALHOST")
                && is_loopback_host("[::1]")
                && !is_loopback_host("0.0.0.0")
        );
        assert!(
            is_wildcard_host("::") && is_wildcard_host("0.0.0.0") && !is_wildcard_host("127.0.0.1")
        );
    }

    #[test]
    fn loopback_address() {
        for a in ["127.0.0.1", "127.1.2.3", "::1", "::ffff:127.0.0.1"] {
            assert!(is_loopback_address(a), "{a}");
        }
        for a in ["128.0.0.1", "10.0.0.1", "::2", "::ffff:10.0.0.1", "127.0.0"] {
            assert!(!is_loopback_address(a), "{a}");
        }
    }

    #[test]
    fn ip_forms() {
        assert_eq!(normalize_ip("::ffff:1.2.3.4").as_deref(), Some("1.2.3.4"));
        assert_eq!(normalize_ip("::ffff:7f00:1").as_deref(), Some("127.0.0.1"));
        assert_eq!(
            normalize_ip("[2001:DB8:0:0:0:0:0:1]").as_deref(),
            Some("2001:db8::1")
        );
        assert_eq!(normalize_ip("fe80::1%eth0").as_deref(), Some("fe80::1"));
        assert_eq!(
            normalize_ip("64:ff9b::1.2.3.4").as_deref(),
            Some("64:ff9b::102:304")
        );
        for bad in [
            "",
            "1.2.3",
            "1.2.3.256",
            "1.2.3.4.5",
            "::g",
            "1::2::3",
            "hello",
        ] {
            assert_eq!(normalize_ip(bad), None, "{bad}");
        }
    }

    #[test]
    fn cidr() {
        let c = parse_cidr("10.1.2.3/8").unwrap();
        assert_eq!(c.text(), "10.0.0.0/8");
        assert!(
            cidr_contains(&c, "10.255.0.1")
                && !cidr_contains(&c, "11.0.0.1")
                && !cidr_contains(&c, "fd00::1")
        );
        assert_eq!(parse_cidr("192.168.1.5").unwrap().text(), "192.168.1.5/32");
        assert_eq!(
            parse_cidr("::ffff:10.0.0.0/104").unwrap().text(),
            "10.0.0.0/8"
        );
        assert_eq!(parse_cidr("fd00::1/8").unwrap().text(), "fd00::/8");
        assert!(cidr_contains(&parse_cidr("fd00::/8").unwrap(), "fdab::1"));
        for bad in ["10.0.0.0/33", "10.0.0.0/", "x/8", "10.0.0.0/-1", "::/129"] {
            assert_eq!(parse_cidr(bad), None, "{bad}");
        }
    }

    #[test]
    fn interfaces() {
        let a = |address: &str, internal, ipv6| IfaceAddr {
            address: address.into(),
            internal,
            ipv6,
        };
        let hosts = interface_hosts(&[
            a("127.0.0.1", true, false),
            a("192.168.1.22", false, false),
            a("fe80::1%eth0", false, true),
            a("FD00::5", false, true),
            a("192.168.1.22", false, false),
        ]);
        assert_eq!(hosts, ["192.168.1.22", "[fd00::5]"]);
    }
}
