//! Start-up helpers of `awm serve`: the log lines `server.ts` prints once it listens (the deploy script and operators
//! read them), the hooks where the leader-only background loops start and stop, and the shutdown state.

use awm_core::auth::config::{AuthConfig, AuthSource};
use awm_core::config::AgentAuthMode;
use awm_core::net::{is_loopback_host, is_wildcard_host};
use std::sync::Arc;
use tokio::sync::watch;

/// `authLogLines`: authentication lines of the start-up log (the token itself only when it was just generated).
/// Lines starting with `WARNING` are logged at warn level. Shortcut: no network-interface list, so a generated token's
/// login link uses `localhost` for a wildcard bind; upgrade when an interface enumerator exists.
pub fn auth_log_lines(
    auth: &AuthConfig,
    host: &str,
    port: u16,
    scheme: &str,
    tty: bool,
) -> Vec<String> {
    if auth.source == AuthSource::Disabled {
        return if is_loopback_host(host) {
            vec!["auth: off (--no-auth)".into()]
        } else {
            vec!["WARNING auth: off (--no-auth / AWM_AUTH=off): anyone who can reach this port can read and change every task.".into()]
        };
    }
    let Some(token) = &auth.token else {
        return vec!["auth: off (loopback only)".into()];
    };
    let who = if auth.require_loopback {
        "every client (AWM_TOKEN_LOOPBACK=1)"
    } else {
        "non-loopback clients"
    };
    let file = auth.file_path.as_ref().map(|p| p.display().to_string());
    let mut lines = vec![format!(
        "auth: token required for {who} (source: {}{})",
        format!("{:?}", auth.source).to_lowercase(),
        file.as_ref().map(|f| format!(", {f}")).unwrap_or_default()
    )];
    if is_loopback_host(host) && !auth.require_loopback {
        lines.push("auth: bound to loopback, so the token is not checked (set AWM_TOKEN_LOOPBACK=1 to require it)".into());
    }
    if auth.source == AuthSource::Generated {
        let file = file.unwrap_or_default();
        let lan = if is_wildcard_host(host) || is_loopback_host(host) {
            "localhost".to_string()
        } else if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]")
        } else {
            host.to_string()
        };
        lines.push(format!(
            "auth: generated a new token and saved it to {file}"
        ));
        // The link carries the token: keep it out of container logs, which are not private.
        lines.push(if tty {
            format!("auth: UI: {scheme}://{lan}:{port}/#token={token}")
        } else {
            format!("auth: login link not logged (no terminal); read the token from {file}")
        });
    }
    lines
}

/// `agentAuthLogLine`.
pub fn agent_auth_log_line(mode: AgentAuthMode) -> &'static str {
    match mode {
        AgentAuthMode::On => {
            "agent auth: on (AWM_AGENT_AUTH): calls acting as an agent without its valid credential are rejected (403 / isError)"
        }
        AgentAuthMode::Warn => {
            "agent auth: warn (AWM_AGENT_AUTH): agent credentials are verified; failures are logged and counted, not rejected"
        }
        AgentAuthMode::Off => {
            "WARNING agent auth: off (AWM_AGENT_AUTH=off): agent ids are taken on trust (credentials are still issued)"
        }
    }
}

/// GitHub routes and pollers are on for a loopback bind, with a token, or with `AWM_GITHUB_REMOTE=1` (CONTRACT
/// "GitHub integration").
pub fn github_enabled(host: &str, auth: &AuthConfig, github_remote: Option<&str>) -> bool {
    is_loopback_host(host) || auth.token.is_some() || github_remote == Some("1")
}

/// Shutdown state shared with the HTTP, WebSocket and MCP layers: `shutdown()` flips to true when the listener stops
/// accepting, so blocking MCP calls (`wait_for_answer`) return their timed-out result and WebSockets close with 1012.
#[derive(Clone)]
pub struct Lifecycle {
    tx: Arc<watch::Sender<bool>>,
}

impl Lifecycle {
    pub fn new() -> Self {
        Self {
            tx: Arc::new(watch::channel(false).0),
        }
    }

    pub fn shutdown(&self) -> watch::Receiver<bool> {
        self.tx.subscribe()
    }

    pub fn stop(&self) {
        self.tx.send_replace(true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn auth(source: AuthSource, token: Option<&str>) -> AuthConfig {
        AuthConfig {
            token: token.map(String::from),
            source,
            require_loopback: false,
            file_path: Some(PathBuf::from("/h/token")),
        }
    }

    #[test]
    fn lines_match_node() {
        let off = AuthConfig::off();
        assert_eq!(
            auth_log_lines(&off, "127.0.0.1", 1, "http", false),
            ["auth: off (loopback only)"]
        );
        let dis = auth(AuthSource::Disabled, None);
        assert_eq!(
            auth_log_lines(&dis, "localhost", 1, "http", false),
            ["auth: off (--no-auth)"]
        );
        assert!(
            auth_log_lines(&dis, "0.0.0.0", 1, "http", false)[0].starts_with("WARNING auth: off")
        );
        let g = auth(AuthSource::Generated, Some("tok"));
        assert_eq!(
            auth_log_lines(&g, "0.0.0.0", 4000, "http", true),
            [
                "auth: token required for non-loopback clients (source: generated, /h/token)",
                "auth: generated a new token and saved it to /h/token",
                "auth: UI: http://localhost:4000/#token=tok",
            ]
        );
        let l = auth_log_lines(&g, "127.0.0.1", 4000, "http", false);
        assert_eq!(l.len(), 4);
        assert!(l[1].starts_with("auth: bound to loopback"));
        assert_eq!(
            l[3],
            "auth: login link not logged (no terminal); read the token from /h/token"
        );
    }

    #[test]
    fn github_follows_bind_token_and_remote_flag() {
        let none = AuthConfig::off();
        assert!(github_enabled("127.0.0.1", &none, None));
        assert!(!github_enabled("0.0.0.0", &none, None));
        assert!(!github_enabled("0.0.0.0", &none, Some("0")));
        assert!(github_enabled("0.0.0.0", &none, Some("1")));
        assert!(github_enabled(
            "0.0.0.0",
            &auth(AuthSource::Generated, Some("tok")),
            None
        ));
    }

    #[test]
    fn lifecycle_stop_reaches_subscribers() {
        let l = Lifecycle::new();
        let rx = l.shutdown();
        assert!(!*rx.borrow());
        l.stop();
        assert!(*rx.borrow());
    }
}
