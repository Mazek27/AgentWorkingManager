//! Where things are: the board, its token, `~/.awm` and the plugin (`lib.mjs`: argValue, baseUrl, awmHome, authToken,
//! stateDir, lockDir, safeName, pluginRoot, debug).

use crate::js;

/// `process.env[name]`, `''` when unset.
pub fn var(name: &str) -> String {
    std::env::var_os(name)
        .map(|v| v.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// One line on stderr, only with `AWM_DEBUG=1`.
pub fn debug(msg: impl std::fmt::Display) {
    if var("AWM_DEBUG") == "1" {
        use std::io::Write;
        // Not eprintln!: it panics when stderr is closed.
        let _ = writeln!(std::io::stderr(), "[awm] {msg}");
    }
}

/// Value of a `--<name>=<value>` argument after the command, or `''`. What follows `--` is not ours.
pub fn arg_value(name: &str) -> String {
    let prefix = format!("--{name}=");
    std::env::args_os()
        .skip(2)
        .take_while(|a| a != "--")
        .find_map(|a| a.to_string_lossy().strip_prefix(&prefix).map(str::to_owned))
        .unwrap_or_default()
}

static AWM_URL: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// A script's `--awm-url <url>`, which sets `process.env.AWM_URL` there (`set_var` is unsafe here).
pub fn set_awm_url(url: &str) {
    let _ = AWM_URL.set(url.to_owned());
}

/// The url of `set_awm_url`, which a child process inherits as `AWM_URL`.
pub fn awm_url() -> Option<&'static str> {
    AWM_URL.get().map(String::as_str)
}

/// The board's origin: `--awm-url=` > `AWM_URL` > `AWM_MCP_URL` > `http://127.0.0.1:4000`, without `/mcp`.
pub fn base_url() -> String {
    let raw = [
        AWM_URL.get().cloned().unwrap_or_default(),
        arg_value("awm-url"),
        var("AWM_URL"),
        var("AWM_MCP_URL"),
    ]
    .into_iter()
    .find(|v| !v.is_empty())
    .unwrap_or_else(|| "http://127.0.0.1:4000".to_owned());
    let url = js::trim(&raw).trim_end_matches('/');
    url.strip_suffix("/mcp").unwrap_or(url).to_owned()
}

/// `$AWM_HOME` or `~/.awm`.
pub fn awm_home() -> String {
    let home = var("AWM_HOME");
    if !home.is_empty() {
        return home;
    }
    let user = std::env::home_dir().unwrap_or_default();
    js::join(&[&user.to_string_lossy(), ".awm"])
}

/// The API token: `AWM_TOKEN`, else `$AWM_HOME/token`, else `''`.
pub fn auth_token() -> String {
    let env = var("AWM_TOKEN");
    let env = js::trim(&env);
    if !env.is_empty() {
        return env.to_owned();
    }
    read_text(&js::join(&[&awm_home(), "token"]))
        .map(|t| js::trim(&t).to_owned())
        .unwrap_or_default()
}

/// `readFileSync(path, 'utf8')`: invalid UTF-8 becomes U+FFFD.
pub fn read_text(path: &str) -> Option<String> {
    Some(String::from_utf8_lossy(&std::fs::read(path).ok()?).into_owned())
}

/// Per-session state: `$AWM_HOME/sessions`.
pub fn state_dir() -> String {
    js::join(&[&awm_home(), "sessions"])
}

/// Dedupe locks: `$AWM_HOME/locks`.
pub fn lock_dir() -> String {
    js::join(&[&awm_home(), "locks"])
}

/// An id as a file name; `''` becomes `unknown`.
pub fn safe_name(id: &str) -> String {
    if id.is_empty() {
        return "unknown".to_owned();
    }
    // Per UTF-16 unit, as the regex in lib.mjs: an emoji gives `__`.
    id.encode_utf16()
        .map(|u| match u8::try_from(u) {
            Ok(b) if b.is_ascii_alphanumeric() || b"_.-".contains(&b) => b as char,
            _ => '_',
        })
        .collect()
}

/// `$CLAUDE_PLUGIN_ROOT`, or `''`: this binary lives in `~/.awm/client`, so unlike a script it cannot find the plugin
/// from its own path.
pub fn plugin_root() -> String {
    var("CLAUDE_PLUGIN_ROOT")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_names() {
        assert_eq!(safe_name(""), "unknown");
        assert_eq!(safe_name("a-1_B.c"), "a-1_B.c");
        assert_eq!(safe_name("../ä😀"), ".._".to_owned() + "___");
    }
}
