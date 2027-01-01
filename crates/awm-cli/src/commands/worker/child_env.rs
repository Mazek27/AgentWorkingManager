//! The environment of the processes that run model-chosen or project commands on the host (`--sandbox none`): an
//! allowlist, as the docker mode has (`sandbox.rs`), so that a secret of the worker's shell or service stays there.

use std::collections::HashMap;

/// What a session and `--setup` need, without upper / lower case (`http_proxy`, Windows' `Path`).
const ALLOWED: &[&str] = &[
    // the user and the shell
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "PATH",
    "TERM",
    "COLORTERM",
    "LANG",
    "LANGUAGE",
    "TZ",
    "TMPDIR",
    "TMP",
    "TEMP",
    // the login keyring, where gh keeps its token
    "DBUS_SESSION_BUS_ADDRESS",
    // git and gh
    "SSH_AUTH_SOCK",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_CONFIG_GLOBAL",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "GH_CONFIG_DIR",
    "GH_HOST",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    // node
    "NVM_DIR",
    "VOLTA_HOME",
    "PNPM_HOME",
    "COREPACK_HOME",
    // cargo and docker
    "CARGO_HOME",
    "CARGO_INCREMENTAL",
    "CARGO_TARGET_DIR",
    "RUSTUP_HOME",
    "RUSTC_WRAPPER",
    "SCCACHE_DIR",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    // proxy and certificates
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "NODE_USE_ENV_PROXY",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    // AWM
    "AWM_HOME",
    "AWM_REQUIRE_RUST",
    // Windows
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
];
const ALLOWED_PREFIXES: &[&str] = &["LC_", "XDG_", "CARGO_BUILD_"];

/// Only for the Claude session. No other `CLAUDE_CODE_*`: a worker started inside a Claude Code session inherits those
/// of that session.
const SESSION_ONLY: &[&str] = &[
    "CLAUDE_CONFIG_DIR",
    "ENABLE_CLAUDEAI_MCP_SERVERS",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
];

/// The allowed variables whose value must not reach the board.
const CREDENTIALS: [&str; 5] = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
];

fn pick(env: &HashMap<String, String>, lists: &[&[&str]]) -> HashMap<String, String> {
    env.iter()
        .filter(|(name, _)| {
            let name = name.to_ascii_uppercase();
            lists.iter().any(|l| l.contains(&name.as_str()))
                || ALLOWED_PREFIXES.iter().any(|p| name.starts_with(p))
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

/// For `--setup`: no Claude and no board credentials.
pub fn setup_env(env: &HashMap<String, String>) -> HashMap<String, String> {
    pick(env, &[ALLOWED])
}

/// For `claude`, before the variables the runner sets.
pub fn session_env(env: &HashMap<String, String>) -> HashMap<String, String> {
    pick(env, &[ALLOWED, SESSION_ONLY])
}

pub fn credentials(env: &HashMap<String, String>) -> impl Iterator<Item = String> {
    CREDENTIALS.iter().filter_map(|k| env.get(*k).cloned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(env: HashMap<String, String>) -> Vec<String> {
        let mut names: Vec<String> = env.into_keys().collect();
        names.sort();
        names
    }

    #[test]
    fn only_listed_variables_pass_and_setup_gets_no_claude_credentials() {
        let env: HashMap<String, String> = [
            "HOME",
            "Path",
            "LC_ALL",
            "XDG_RUNTIME_DIR",
            "DBUS_SESSION_BUS_ADDRESS",
            "GH_TOKEN",
            "https_proxy",
            "CARGO_BUILD_BUILD_DIR",
            "AWM_REQUIRE_RUST",
            // the session only
            "CLAUDE_CONFIG_DIR",
            "ANTHROPIC_API_KEY",
            "CLAUDE_CODE_OAUTH_TOKEN",
            // nobody
            "AWS_SECRET_ACCESS_KEY",
            "DATABASE_URL",
            "CARGO_REGISTRY_TOKEN",
            "AWM_TOKEN",
            "AWM_AGENT_SECRET",
            "CLAUDECODE",
            "CLAUDE_CODE_SESSION_ID",
            "GIT_DIR",
        ]
        .map(|k| (k.to_string(), "x".to_string()))
        .into();
        let setup = [
            "AWM_REQUIRE_RUST",
            "CARGO_BUILD_BUILD_DIR",
            "DBUS_SESSION_BUS_ADDRESS",
            "GH_TOKEN",
            "HOME",
            "LC_ALL",
            "Path",
            "XDG_RUNTIME_DIR",
            "https_proxy",
        ];
        assert_eq!(names(setup_env(&env)), setup);
        let mut session = setup.to_vec();
        session.extend([
            "ANTHROPIC_API_KEY",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "CLAUDE_CONFIG_DIR",
        ]);
        session.sort_unstable();
        assert_eq!(names(session_env(&env)), session);
    }
}
