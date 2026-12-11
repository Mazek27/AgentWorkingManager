//! Devices and forward-auth configuration (`auth/devices-config.ts`, CONTRACT "Devices and forward-auth"), read once at
//! start: `AWM_DEVICE_PORTAL`, `AWM_DEVICE_DOMAINS` and `AWM_DEVICE_ADMIN_IPS`.

use crate::net::{Cidr, parse_cidr};
use std::fmt;

pub const DEFAULT_DEVICE_DOMAINS: &[&str] = &["home"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceConfig {
    /// The portal host (`host` or `host:port`, lowercase); `None` = the `Host` of the request being answered.
    pub portal: Option<String>,
    /// Parent domains a service host may belong to (lowercase, no leading dot); default `["home"]`.
    pub domains: Vec<String>,
    /// Who may approve devices while `AWM_AUTH` is off (`AWM_DEVICE_ADMIN_IPS`): empty = anyone who can open the board;
    /// otherwise only these addresses / networks (and loopback). Ignored when a token is required.
    pub admin_ips: Vec<Cidr>,
    /// Human-readable `admin_ips` for the startup line.
    pub admin_ip_labels: Vec<String>,
}

impl Default for DeviceConfig {
    fn default() -> Self {
        Self {
            portal: None,
            domains: DEFAULT_DEVICE_DOMAINS
                .iter()
                .map(|d| (*d).to_string())
                .collect(),
            admin_ips: Vec::new(),
            admin_ip_labels: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceConfigError(pub String);

impl fmt::Display for DeviceConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for DeviceConfigError {}

/// JS `JSON.stringify` of a string.
fn quote(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_default()
}

/// Whether `h` is a DNS host name (lowercase labels of letters, digits and inner hyphens).
pub fn is_host_name(h: &str) -> bool {
    let label = |l: &str| {
        let b = l.as_bytes();
        let ok = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
        !b.is_empty() && ok(b[0]) && ok(b[b.len() - 1]) && b.iter().all(|c| ok(*c) || *c == b'-')
    };
    h.len() <= 253 && h.split('.').all(label)
}

/// Parses `AWM_DEVICE_PORTAL` (a host, optionally `host:port`), `AWM_DEVICE_DOMAINS` (comma-separated domains, default
/// `home`) and `AWM_DEVICE_ADMIN_IPS` (comma-separated IPv4 / IPv6 addresses or CIDRs). Errors name the variable and
/// the entry.
pub fn load_device_config(
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<DeviceConfig, DeviceConfigError> {
    let mut cfg = DeviceConfig::default();
    if let Some(raw) = env("AWM_DEVICE_PORTAL")
        .map(|v| v.trim().to_lowercase())
        .filter(|v| !v.is_empty())
    {
        let (host, port) = match raw.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (raw.as_str(), None),
        };
        let port_ok = port.is_none_or(|p| {
            (1..=5).contains(&p.len())
                && p.bytes().all(|c| c.is_ascii_digit())
                && p.parse::<u32>().is_ok_and(|n| n <= 65535)
        });
        if host.is_empty() || !is_host_name(host) || !port_ok {
            return Err(DeviceConfigError(format!(
                "Invalid AWM_DEVICE_PORTAL {}: expected a host or host:port",
                quote(&raw)
            )));
        }
        cfg.portal = Some(raw);
    }
    if let Some(list) = env("AWM_DEVICE_DOMAINS").filter(|v| !v.trim().is_empty()) {
        cfg.domains = Vec::new();
        for raw in list.split(',') {
            let d = raw.trim().to_lowercase();
            let d = d.trim_start_matches('.');
            if d.is_empty() {
                continue;
            }
            if !is_host_name(d) {
                return Err(DeviceConfigError(format!(
                    "Invalid AWM_DEVICE_DOMAINS entry {}: expected a domain",
                    quote(raw.trim())
                )));
            }
            if !cfg.domains.iter().any(|x| x == d) {
                cfg.domains.push(d.to_string());
            }
        }
    }
    for raw in env("AWM_DEVICE_ADMIN_IPS").unwrap_or_default().split(',') {
        let entry = raw.trim();
        if entry.is_empty() {
            continue;
        }
        let cidr = parse_cidr(entry).ok_or_else(|| {
            DeviceConfigError(format!(
                "Invalid AWM_DEVICE_ADMIN_IPS entry {}: expected an IPv4/IPv6 address or CIDR",
                quote(entry)
            ))
        })?;
        if cfg.admin_ips.contains(&cidr) {
            continue;
        }
        let text = cidr.text();
        let single = cidr.prefix as usize == cidr.bytes.len() * 8;
        cfg.admin_ip_labels.push(match text.find('/') {
            Some(i) if single => text[..i].to_string(),
            _ => text,
        });
        cfg.admin_ips.push(cidr);
    }
    Ok(cfg)
}

/// Startup line for what is set (nothing when every value is the default).
pub fn device_config_log_lines(cfg: &DeviceConfig) -> Vec<String> {
    let is_default = cfg.portal.is_none()
        && cfg.domains == DeviceConfig::default().domains
        && cfg.admin_ips.is_empty();
    if is_default {
        return Vec::new();
    }
    let domains: Vec<String> = cfg.domains.iter().map(|d| format!("*.{d}")).collect();
    let mut line = format!(
        "devices: portal {}, service hosts under {}",
        cfg.portal.as_deref().unwrap_or("(request Host)"),
        domains.join(", ")
    );
    if !cfg.admin_ips.is_empty() {
        line.push_str(&format!(
            ", approval with auth off only from loopback, {}",
            cfg.admin_ip_labels.join(", ")
        ));
    }
    vec![line]
}

/// Host without port, lowercase (`Cam.home:8080` -> `cam.home`, `[::1]:80` -> `[::1]`); `None` when empty.
pub fn host_without_port(value: Option<&str>) -> Option<String> {
    let v = value?.trim().to_lowercase();
    if v.is_empty() {
        return None;
    }
    if v.starts_with('[') {
        return v.find(']').filter(|e| *e > 0).map(|e| v[..=e].to_string());
    }
    let host = v.split(':').next().unwrap_or_default();
    (!host.is_empty()).then(|| host.to_string())
}

/// Whether `host` (lowercase, no port) is a service host: `<x>.<domain>` for one of the device domains, and not the
/// portal host itself.
pub fn is_service_host(cfg: &DeviceConfig, host: Option<&str>, portal_host: Option<&str>) -> bool {
    let Some(host) = host.filter(|h| is_host_name(h)) else {
        return false;
    };
    if portal_host.is_some() && Some(host) == host_without_port(portal_host).as_deref() {
        return false;
    }
    cfg.domains
        .iter()
        .any(|d| host.len() > d.len() + 1 && host.ends_with(&format!(".{d}")))
}

/// What `valid_rd` found out about an accepted `rd` URL (the parts of a WHATWG `URL` the HTTP layer needs).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidRd {
    /// `http` or `https`.
    pub scheme: String,
    /// Lowercase host name, no port.
    pub hostname: String,
    /// The explicit port, if any.
    pub port: Option<u16>,
    /// Path, query and fragment as written (`/` when empty).
    pub rest: String,
}

impl ValidRd {
    /// `url.host`: the host name plus the explicit port.
    pub fn host(&self) -> String {
        match self.port {
            Some(p) => format!("{}:{p}", self.hostname),
            None => self.hostname.clone(),
        }
    }

    /// `url.href` (shortcut: no percent-encoding normalisation of the path, as the WHATWG parser does).
    pub fn href(&self) -> String {
        format!("{}://{}{}", self.scheme, self.host(), self.rest)
    }
}

/// The `rd` URL when it is an absolute `http:` / `https:` URL without userinfo whose host is a service host; else
/// `None`. Never redirect to anything else (no open redirect).
///
/// shortcut: a small hand parser instead of the WHATWG `URL` (no `url` crate in awm-core): hosts with percent-escapes,
/// non-ASCII (IDNA) names, IPv4 shorthands and default-port stripping are not normalised; such an `rd` is refused
/// (`is_host_name` fails), which is the safe side. Upgrade when the `url` crate is allowed.
pub fn valid_rd(
    cfg: &DeviceConfig,
    rd: Option<&str>,
    portal_host: Option<&str>,
) -> Option<ValidRd> {
    let rd = rd.filter(|r| !r.is_empty())?;
    // Only what was written as `scheme://` is taken (`new URL` also accepts `http:cam.home`).
    let lower = rd.to_ascii_lowercase();
    let scheme = ["http", "https"]
        .into_iter()
        .find(|s| lower.starts_with(&format!("{s}://")))?;
    // The URL parser drops tabs and newlines and reads `\` as `/` in special schemes.
    let body: String = rd[scheme.len() + 3..]
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\r'))
        .map(|c| if c == '\\' { '/' } else { c })
        .collect();
    let end = body.find(['/', '?', '#']).unwrap_or(body.len());
    let (authority, rest) = body.split_at(end);
    let (userinfo, hostport) = match authority.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, authority),
    };
    // `http://@cam.home/` has an empty username and password, which Node accepts.
    if userinfo.is_some_and(|u| !u.is_empty() && u != ":") {
        return None;
    }
    let (hostname, port) = match hostport.rsplit_once(':') {
        Some((h, p)) => {
            let port = if p.is_empty() {
                None
            } else if p.bytes().all(|c| c.is_ascii_digit()) {
                Some(p.parse::<u16>().ok()?)
            } else {
                return None;
            };
            (h, port)
        }
        _ => (hostport, None),
    };
    let hostname = hostname.to_lowercase();
    if !is_service_host(cfg, Some(&hostname), portal_host) {
        return None;
    }
    let rest = if rest.is_empty() || !rest.starts_with('/') {
        format!("/{rest}")
    } else {
        rest.to_string()
    };
    Some(ValidRd {
        scheme: scheme.to_string(),
        hostname,
        port,
        rest,
    })
}

#[cfg(test)]
mod tests;
