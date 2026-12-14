//! Process configuration from `AWM_*` environment variables, with the defaults and the validation of the Node server
//! (`cli.ts` serve, `server.ts`, `http/limits.ts`, `auth/config.ts`). An invalid value stops the start with a
//! [`ConfigError`] naming the variable; values the Node server ignores with a warning are dropped and reported in
//! [`Config::warnings`]. Only what the Rust binary uses so far is read here: each later ticket adds its own variables
//! (mail, push, GitHub, devices, proxy trust, backups, ...) next to the code that needs them.

use std::fmt;
use std::path::PathBuf;

pub const DEFAULT_PORT: u16 = 4000;
pub const DEFAULT_HOST: &str = "127.0.0.1";
pub const DEFAULT_DRAIN_DELAY_MS: u64 = 0;
pub const DEFAULT_DRAIN_TIMEOUT_MS: u64 = 25_000;
pub const DEFAULT_MAX_BODY_BYTES: u64 = 1_048_576;
pub const DEFAULT_IMPORT_MAX_BYTES: u64 = 10 * 1024 * 1024;
pub const DEFAULT_RATE_LIMIT: u64 = 600;
pub const DEFAULT_RATE_WINDOW_MS: u64 = 60_000;
pub const AUTH_TOKEN_MIN_LENGTH: usize = 16;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

fn err<T>(message: String) -> Result<T, ConfigError> {
    Err(ConfigError(message))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentAuthMode {
    Off,
    Warn,
    On,
}

impl AgentAuthMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Warn => "warn",
            Self::On => "on",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Limits {
    pub max_body_bytes: u64,
    pub import_max_bytes: u64,
    pub rate_limit: u64,
    pub rate_window_ms: u64,
    pub rate_limit_loopback: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tls {
    pub cert_file: String,
    pub key_file: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub host: String,
    pub port: u16,
    /// `AWM_DB_PATH`, default `~/.awm/awm.db` (not under `AWM_HOME`, as Node `defaultDbPath`).
    pub db_path: PathBuf,
    /// `AWM_HOME`, default `~/.awm`.
    pub home: PathBuf,
    /// `AWM_AUTH=off`.
    pub auth_disabled: bool,
    /// `AWM_TOKEN` (validated), if set.
    pub token: Option<String>,
    /// `AWM_TOKEN_LOOPBACK=1`.
    pub token_loopback: bool,
    pub agent_auth: AgentAuthMode,
    pub drain_delay_ms: u64,
    pub drain_timeout_ms: u64,
    pub limits: Limits,
    pub allowed_hosts: Vec<String>,
    pub public_url: Option<String>,
    pub tls: Option<Tls>,
    /// `AWM_WS` is not `off`.
    pub ws_enabled: bool,
    pub metrics_token: Option<String>,
    pub webhook_allow_private: bool,
    /// `AWM_SMTP_URL` is set (mail is on; the URL itself is read by the mail crate).
    pub email_enabled: bool,
    /// Ignored values (the Node server logs them at warn on start).
    pub warnings: Vec<String>,
}

impl Config {
    /// Reads the configuration through `get` (the environment in production, a map in tests) and `home_dir` (`~`).
    pub fn from_env(
        get: impl Fn(&str) -> Option<String>,
        home_dir: Option<PathBuf>,
    ) -> Result<Self, ConfigError> {
        let mut warnings = Vec::new();
        let var = |name: &str| get(name).filter(|v| !v.is_empty());

        let port = match var("AWM_PORT") {
            None => DEFAULT_PORT,
            Some(v) => match v.trim().parse::<u16>() {
                Ok(p) => p,
                Err(_) => {
                    return err(format!(
                        "Invalid AWM_PORT=\"{v}\": Port must be an integer 0-65535."
                    ));
                }
            },
        };
        let user_awm = home_dir.unwrap_or_default().join(".awm");
        let home = var("AWM_HOME").map_or_else(|| user_awm.clone(), PathBuf::from);
        // Node `defaultDbPath`: `AWM_DB_PATH` or `~/.awm/awm.db`; `AWM_HOME` moves only the token file.
        let db_path = var("AWM_DB_PATH").map_or_else(|| user_awm.join("awm.db"), PathBuf::from);

        let token = match get("AWM_TOKEN")
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
        {
            Some(t) => Some(validate_token(&t, "AWM_TOKEN")?),
            None => None,
        };
        let metrics_token = match get("AWM_METRICS_TOKEN")
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
        {
            Some(t) => Some(validate_token(&t, "AWM_METRICS_TOKEN")?),
            None => None,
        };

        let drain_delay_ms = ms_var(
            "AWM_DRAIN_DELAY_MS",
            get("AWM_DRAIN_DELAY_MS"),
            DEFAULT_DRAIN_DELAY_MS,
            &mut warnings,
        );
        let drain_timeout_ms = ms_var(
            "AWM_DRAIN_TIMEOUT_MS",
            get("AWM_DRAIN_TIMEOUT_MS"),
            DEFAULT_DRAIN_TIMEOUT_MS,
            &mut warnings,
        );

        let limits = Limits {
            max_body_bytes: int_var(
                &get,
                "AWM_MAX_BODY_BYTES",
                DEFAULT_MAX_BODY_BYTES,
                0,
                "an integer >= 0 (bytes; 0 disables)",
            )?,
            import_max_bytes: int_var(
                &get,
                "AWM_IMPORT_MAX_BYTES",
                DEFAULT_IMPORT_MAX_BYTES,
                0,
                "an integer >= 0 (bytes; 0 disables)",
            )?,
            rate_limit: int_var(
                &get,
                "AWM_RATE_LIMIT",
                DEFAULT_RATE_LIMIT,
                0,
                "an integer >= 0 (requests per window; 0 disables)",
            )?,
            rate_window_ms: int_var(
                &get,
                "AWM_RATE_WINDOW_MS",
                DEFAULT_RATE_WINDOW_MS,
                1000,
                "an integer >= 1000 (ms)",
            )?,
            rate_limit_loopback: get("AWM_RATE_LIMIT_LOOPBACK").as_deref() == Some("1"),
        };

        let tls = {
            let cert = get("AWM_TLS_CERT")
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty());
            let key = get("AWM_TLS_KEY")
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty());
            match (cert, key) {
                (None, None) => None,
                (Some(cert_file), Some(key_file)) => Some(Tls {
                    cert_file,
                    key_file,
                }),
                _ => return err("Set both AWM_TLS_CERT and AWM_TLS_KEY (or neither)".into()),
            }
        };

        Ok(Self {
            host: var("AWM_HOST").unwrap_or_else(|| DEFAULT_HOST.into()),
            port,
            db_path,
            home,
            auth_disabled: get("AWM_AUTH").is_some_and(|v| v.trim().eq_ignore_ascii_case("off")),
            token,
            token_loopback: get("AWM_TOKEN_LOOPBACK").as_deref() == Some("1"),
            agent_auth: agent_auth_mode(get("AWM_AGENT_AUTH").as_deref())?,
            drain_delay_ms,
            drain_timeout_ms,
            limits,
            allowed_hosts: allowed_hosts(get("AWM_ALLOWED_HOSTS").as_deref(), &mut warnings),
            public_url: public_url(get("AWM_PUBLIC_URL").as_deref(), &mut warnings),
            tls,
            ws_enabled: !get("AWM_WS").is_some_and(|v| v.trim().eq_ignore_ascii_case("off")),
            metrics_token,
            webhook_allow_private: get("AWM_WEBHOOK_ALLOW_PRIVATE").as_deref() == Some("1"),
            email_enabled: var("AWM_SMTP_URL").is_some_and(|v| !v.trim().is_empty()),
            warnings,
        })
    }

    pub fn from_process_env() -> Result<Self, ConfigError> {
        Self::from_env(|k| std::env::var(k).ok(), std::env::home_dir())
    }
}

/// At least 16 printable ASCII characters without spaces (`auth/config.ts` `validateToken`).
pub fn validate_token(token: &str, where_: &str) -> Result<String, ConfigError> {
    if token.chars().count() < AUTH_TOKEN_MIN_LENGTH {
        return err(format!(
            "The token from {where_} is too short (at least {AUTH_TOKEN_MIN_LENGTH} characters)."
        ));
    }
    if !token.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return err(format!(
            "The token from {where_} may only contain printable ASCII characters without spaces."
        ));
    }
    Ok(token.to_string())
}

/// `AWM_AGENT_AUTH`: off | warn | on (any case); unset / empty = warn; anything else is an error.
pub fn agent_auth_mode(value: Option<&str>) -> Result<AgentAuthMode, ConfigError> {
    match value.map(|v| v.trim().to_lowercase()).as_deref() {
        None | Some("") | Some("warn") => Ok(AgentAuthMode::Warn),
        Some("off") => Ok(AgentAuthMode::Off),
        Some("on") => Ok(AgentAuthMode::On),
        Some(_) => err(format!(
            "Invalid AWM_AGENT_AUTH={:?}: use off, warn or on",
            value.unwrap_or_default()
        )),
    }
}

/// A duration variable: whole milliseconds >= 0; unset / empty = `fallback`; invalid = `fallback` with a warning.
fn ms_var(name: &str, value: Option<String>, fallback: u64, warnings: &mut Vec<String>) -> u64 {
    match value {
        Some(v) if !v.trim().is_empty() => match v.trim().parse::<u64>() {
            Ok(ms) => ms,
            Err(_) => {
                warnings.push(format!(
                    "ignoring {name}={v} (not a whole number of ms >= 0); using {fallback}"
                ));
                fallback
            }
        },
        _ => fallback,
    }
}

/// An integer variable (digits only, a safe integer, >= `min`); an invalid value is an error.
fn int_var(
    get: &impl Fn(&str) -> Option<String>,
    name: &str,
    fallback: u64,
    min: u64,
    hint: &str,
) -> Result<u64, ConfigError> {
    let Some(raw) = get(name) else {
        return Ok(fallback);
    };
    let t = raw.trim();
    if t.is_empty() {
        return Ok(fallback);
    }
    match t.parse::<u64>() {
        Ok(n) if t.bytes().all(|b| b.is_ascii_digit()) && n <= MAX_SAFE_INTEGER && n >= min => {
            Ok(n)
        }
        _ => err(format!("Invalid {name}=\"{raw}\": expected {hint}")),
    }
}

/// `AWM_ALLOWED_HOSTS`: comma-separated host names (lower-cased, no port, no scheme); invalid entries are dropped.
pub fn allowed_hosts(value: Option<&str>, warnings: &mut Vec<String>) -> Vec<String> {
    let mut hosts = Vec::new();
    for raw in value.unwrap_or_default().split(',') {
        let h = raw.trim().to_lowercase();
        if h.is_empty() {
            continue;
        }
        if h.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
            && !h.starts_with('.')
            && !h.ends_with('.')
        {
            hosts.push(h);
        } else {
            warnings.push(format!(
                "ignoring AWM_ALLOWED_HOSTS entry {:?} (a host name without scheme or port)",
                raw.trim()
            ));
        }
    }
    hosts
}

/// `AWM_PUBLIC_URL` when it is an http(s) URL (trailing slashes removed), else `None` with a warning.
fn public_url(value: Option<&str>, warnings: &mut Vec<String>) -> Option<String> {
    let v = value?.trim();
    if v.is_empty() {
        return None;
    }
    let lower = v.to_lowercase();
    let rest = lower
        .strip_prefix("http://")
        .or_else(|| lower.strip_prefix("https://"));
    if rest
        .is_some_and(|r| !r.is_empty() && !r.starts_with('/') && !r.contains(char::is_whitespace))
    {
        return Some(v.trim_end_matches('/').to_string());
    }
    warnings.push(format!(
        "ignoring AWM_PUBLIC_URL / publicUrl (not an http(s) URL): {v}"
    ));
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(pairs: &[(&str, &str)]) -> Result<Config, ConfigError> {
        let m: Vec<(String, String)> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        Config::from_env(
            move |k| m.iter().find(|p| p.0 == k).map(|p| p.1.clone()),
            Some(PathBuf::from("/home/u")),
        )
    }

    #[test]
    fn defaults() {
        let c = cfg(&[]).unwrap();
        assert_eq!((c.host.as_str(), c.port), ("127.0.0.1", 4000));
        assert_eq!(c.db_path, PathBuf::from("/home/u/.awm/awm.db"));
        let h = cfg(&[("AWM_HOME", "/data")]).unwrap();
        assert_eq!(
            (h.home, h.db_path),
            (PathBuf::from("/data"), PathBuf::from("/home/u/.awm/awm.db"))
        );
        assert_eq!(c.agent_auth, AgentAuthMode::Warn);
        assert_eq!((c.drain_delay_ms, c.drain_timeout_ms), (0, 25_000));
        assert_eq!(
            c.limits,
            Limits {
                max_body_bytes: 1_048_576,
                import_max_bytes: 10_485_760,
                rate_limit: 600,
                rate_window_ms: 60_000,
                rate_limit_loopback: false
            }
        );
        assert!(
            c.ws_enabled
                && !c.auth_disabled
                && c.token.is_none()
                && c.tls.is_none()
                && c.warnings.is_empty()
        );
    }

    #[test]
    fn overrides() {
        let c = cfg(&[
            ("AWM_PORT", "8080"),
            ("AWM_HOST", "0.0.0.0"),
            ("AWM_HOME", "/data"),
            ("AWM_AUTH", " OFF "),
            ("AWM_WS", "off"),
            ("AWM_AGENT_AUTH", "On"),
            ("AWM_RATE_LIMIT", "0"),
            ("AWM_SMTP_URL", "smtp://x"),
            ("AWM_PUBLIC_URL", "https://awm.example/"),
            (
                "AWM_ALLOWED_HOSTS",
                "Foo.example, bad host ,.x,192.168.1.22",
            ),
        ])
        .unwrap();
        assert_eq!(
            (c.port, c.host.as_str(), c.db_path.to_str()),
            (8080, "0.0.0.0", Some("/home/u/.awm/awm.db")) // AWM_HOME moves the token file only (Node `defaultDbPath`)
        );
        assert!(c.auth_disabled && !c.ws_enabled && c.email_enabled);
        assert_eq!((c.agent_auth, c.limits.rate_limit), (AgentAuthMode::On, 0));
        assert_eq!(c.public_url.as_deref(), Some("https://awm.example"));
        assert_eq!(c.allowed_hosts, ["foo.example", "192.168.1.22"]);
        assert_eq!(c.warnings.len(), 2, "{:?}", c.warnings);
    }

    #[test]
    fn invalid_values_stop_the_start() {
        for (k, v) in [
            ("AWM_PORT", "70000"),
            ("AWM_PORT", "x"),
            ("AWM_MAX_BODY_BYTES", "-1"),
            ("AWM_RATE_WINDOW_MS", "999"),
            ("AWM_RATE_LIMIT", "1.5"),
            ("AWM_AGENT_AUTH", "maybe"),
            ("AWM_TOKEN", "short"),
            ("AWM_TOKEN", "has space in it......"),
            ("AWM_TLS_CERT", "/c.pem"),
            ("AWM_TLS_KEY", "/k.pem"),
        ] {
            let e = cfg(&[(k, v)]).unwrap_err();
            assert!(
                e.0.contains(k.trim_start_matches("AWM_"))
                    || e.0.contains("token")
                    || e.0.contains("AWM_"),
                "{k}: {e}"
            );
        }
        assert!(
            cfg(&[("AWM_MAX_BODY_BYTES", "-1")])
                .unwrap_err()
                .0
                .contains("Invalid AWM_MAX_BODY_BYTES=\"-1\"")
        );
        assert_eq!(
            cfg(&[("AWM_TLS_CERT", "/c"), ("AWM_TLS_KEY", "/k")])
                .unwrap()
                .tls,
            Some(Tls {
                cert_file: "/c".into(),
                key_file: "/k".into()
            })
        );
    }

    #[test]
    fn drain_values_fall_back_with_a_warning() {
        let c = cfg(&[
            ("AWM_DRAIN_DELAY_MS", "soon"),
            ("AWM_DRAIN_TIMEOUT_MS", "1500"),
        ])
        .unwrap();
        assert_eq!((c.drain_delay_ms, c.drain_timeout_ms), (0, 1500));
        assert_eq!(c.warnings.len(), 1);
    }

    #[test]
    fn token_rules() {
        assert!(validate_token("0123456789abcdef", "x").is_ok());
        assert!(validate_token("0123456789abcde", "x").is_err());
        assert!(validate_token("0123456789abcdé!", "x").is_err());
    }
}
