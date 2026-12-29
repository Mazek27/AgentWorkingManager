//! Plugin and server versions, `awm init` hook timeouts.

use std::sync::LazyLock;

use regex_lite::Regex;
use serde_json::{Value, json};

use crate::{env, js, text};

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("regex")
}

/// -1, 0 or 1; 0 when either is not a version.
pub fn compare_versions(a: &str, b: &str) -> i32 {
    static RE: LazyLock<Regex> =
        LazyLock::new(|| re(r"^([0-9]+(?:\.[0-9]+)*)(?:[-+][^\n\r\u{2028}\u{2029}]*)?$"));
    let parse = |v: &str| -> Option<Vec<f64>> {
        let v = js::trim(v);
        let caps = RE.captures(v.strip_prefix('v').unwrap_or(v))?;
        Some(
            caps[1]
                .split('.')
                .map(|n| n.parse().unwrap_or(0.0))
                .collect(),
        )
    };
    let (Some(a), Some(b)) = (parse(a), parse(b)) else {
        return 0;
    };
    for i in 0..a.len().max(b.len()) {
        let at = |v: &[f64]| v.get(i).copied().unwrap_or(0.0);
        match at(&a).partial_cmp(&at(&b)) {
            Some(std::cmp::Ordering::Less) => return -1,
            Some(std::cmp::Ordering::Greater) => return 1,
            _ => {}
        }
    }
    0
}

/// `readFileSync` + `JSON.parse`, with `strip_bom` as `.replace(/^\uFEFF/, '')`.
fn read_json(path: &str, strip_bom: bool) -> Option<Value> {
    let text = env::read_text(path)?;
    let text = match text.strip_prefix('\u{feff}') {
        Some(rest) if strip_bom => rest,
        _ => &text,
    };
    js::parse(text)
}

/// `version` of `<root>/.claude-plugin/plugin.json`, or `''`.
pub fn plugin_version(root: &str) -> String {
    // An unknown root must not read the plugin.json of the current directory.
    if root.is_empty() {
        return String::new();
    }
    read_json(&js::join(&[root, ".claude-plugin", "plugin.json"]), false)
        .and_then(|v| v["version"].as_str().map(str::to_owned))
        .unwrap_or_default()
}

fn normalize_path(p: &str) -> String {
    let s = p.replace('\\', "/");
    let s = s.trim_end_matches('/');
    let drive = matches!(s.as_bytes(), [d, b':', ..] if d.is_ascii_alphabetic());
    if drive || cfg!(windows) {
        s.to_lowercase()
    } else {
        s.to_owned()
    }
}

/// Highest `awm@<marketplace>` version Claude Code has installed for `cwd`, or `''`.
pub fn installed_plugin_version(cwd: &str) -> String {
    let mut dir = env::var("CLAUDE_CONFIG_DIR");
    if dir.is_empty() {
        let home = std::env::home_dir().unwrap_or_default();
        dir = js::join(&[&home.to_string_lossy(), ".claude"]);
    }
    let file = js::join(&[&dir, "plugins", "installed_plugins.json"]);
    let Some(installed) = read_json(&file, false) else {
        return String::new();
    };
    let here = normalize_path(cwd);
    let mut best = String::new();
    for (key, entries) in installed["plugins"].as_object().into_iter().flatten() {
        if !key.starts_with("awm@") {
            continue;
        }
        for e in entries.as_array().into_iter().flatten() {
            let Some(version) = e["version"].as_str() else {
                continue;
            };
            let applies = !js::truthy(&e["scope"])
                || e["scope"] == "user"
                || (js::truthy(&e["projectPath"])
                    && normalize_path(&text::template(e.get("projectPath"))) == here);
            if applies && (best.is_empty() || compare_versions(version, &best) > 0) {
                version.clone_into(&mut best);
            }
        }
    }
    best
}

pub fn plugin_behind_line(running: &str, installed: &str, latest: &str) -> String {
    if compare_versions(latest, running) <= 0 {
        return String::new();
    }
    if compare_versions(installed, running) > 0 && compare_versions(installed, latest) >= 0 {
        return format!(
            "AWM plugin v{installed} is installed but this session runs v{running}: run /reload-plugins (or restart Claude Code)."
        );
    }
    format!(
        "AWM plugin v{running} is older than the latest release v{latest}, so newer hooks, skills and tools are missing: run `claude plugin marketplace update awm && claude plugin update awm@awm`, then /reload-plugins."
    )
}

/// `meta` as from [`text::meta_from_settled`] (`Null` = unknown).
pub fn versions_line(running: &str, meta: &Value, plugin_protocol: i64) -> String {
    let v = if running.is_empty() {
        String::new()
    } else {
        format!(" v{running}")
    };
    let plugin = format!("AWM plugin{v} (protocol {plugin_protocol})");
    if !js::truthy(meta) {
        return format!("{plugin}.");
    }
    let server = match meta.get("serverVersion").filter(|s| js::truthy(s)) {
        Some(s) => format!(" v{}", text::template(Some(s))),
        None => String::new(),
    };
    let protocol = text::template(meta.get("protocolVersion"));
    format!("{plugin}; server{server} (protocol {protocol}).")
}

/// One phrase per version change; `baseline` = `{serverVersion, serverProtocol}` of the session start.
pub fn version_changes(
    running: &str,
    installed: &str,
    meta: &Value,
    baseline: &Value,
    plugin_protocol: i64,
) -> Vec<String> {
    let mut out = Vec::new();
    if !running.is_empty() && !installed.is_empty() && compare_versions(installed, running) > 0 {
        out.push(format!(
            "plugin {installed} is installed but this session runs {running}"
        ));
    }
    if !js::truthy(meta) {
        return out;
    }
    let protocol = meta["protocolVersion"].as_f64();
    let shown = text::template(meta.get("protocolVersion"));
    let before = baseline["serverProtocol"]
        .as_f64()
        .filter(|f| f.fract() == 0.0);
    if protocol != Some(plugin_protocol as f64) {
        out.push(format!(
            "server speaks protocol {shown}, plugin {plugin_protocol}"
        ));
    } else if before.is_some() && before != protocol {
        let was = text::template(baseline.get("serverProtocol"));
        out.push(format!("server protocol changed {was} -> {shown}"));
    }
    let (was, is) = (&baseline["serverVersion"], &meta["serverVersion"]);
    if js::truthy(was) && js::truthy(is) && was != is {
        out.push(format!(
            "server changed {} -> {}",
            text::template(Some(was)),
            text::template(Some(is))
        ));
    }
    out
}

/// `(script, smallest timeout)` of the handlers in a hooks.json-shaped object, in order of appearance.
fn handler_timeouts(settings: &Value, init_only: bool) -> Vec<(String, Value)> {
    static INIT: LazyLock<Regex> = LazyLock::new(|| {
        // JavaScript's `\s`.
        let s = r"\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
        re(&format!(r"(?:^|[{s}])--awm-source=init(?:[{s}]|$)"))
    });
    static SCRIPT: LazyLock<Regex> =
        LazyLock::new(|| re(r#"/hooks/scripts/([0-9A-Za-z_-]+\.mjs)""#));
    let mut out: Vec<(String, Value)> = Vec::new();
    let events = settings["hooks"].as_object().into_iter().flatten();
    let groups = events.flat_map(|(_, g)| g.as_array().into_iter().flatten());
    for h in groups.flat_map(|g| g["hooks"].as_array().into_iter().flatten()) {
        let (Some(command), timeout) = (h["command"].as_str(), &h["timeout"]) else {
            continue;
        };
        if !timeout.is_number() || (init_only && !INIT.is_match(command)) {
            continue;
        }
        let command = command.replace('\\', "/");
        let Some(m) = SCRIPT.captures(&command) else {
            continue;
        };
        match out.iter_mut().find(|(s, _)| *s == m[1]) {
            Some((_, t)) if timeout.as_f64() < t.as_f64() => *t = timeout.clone(),
            Some(_) => {}
            None => out.push((m[1].to_owned(), timeout.clone())),
        }
    }
    out
}

/// `[{script, timeout, expected}]` of the `awm init --hooks` entries below the plugin's timeout.
pub fn low_init_hook_timeouts(local_settings: &Value, template: &Value) -> Vec<Value> {
    let expected = handler_timeouts(template, false);
    handler_timeouts(local_settings, true)
        .into_iter()
        .filter_map(|(script, timeout)| {
            let (_, want) = expected.iter().find(|(s, _)| *s == script)?;
            (timeout.as_f64() < want.as_f64())
                .then(|| json!({"script": script, "timeout": timeout, "expected": want}))
        })
        .collect()
}

pub fn init_hook_timeout_line(cwd: &str, root: &str) -> String {
    if cwd.is_empty() || root.is_empty() {
        return String::new();
    }
    let path = js::join(&[cwd, ".claude", "settings.local.json"]);
    let Some(local) = read_json(&path, true) else {
        return String::new();
    };
    let template = read_json(&js::join(&[root, "hooks", "hooks.json"]), true);
    let low = low_init_hook_timeouts(&local, &template.unwrap_or_default());
    if low.is_empty() {
        return String::new();
    }
    let list: Vec<String> = low
        .iter()
        .map(|l| {
            format!(
                "{} {} s (needs {} s)",
                text::template(l.get("script")),
                text::template(l.get("timeout")),
                text::template(l.get("expected"))
            )
        })
        .collect();
    format!(
        "AWM: .claude/settings.local.json has AWM hooks from `awm init --hooks` with a timeout below the plugin's: {}. Tell the user to run `awm init` in this repository to refresh them (gates can be cut off otherwise).",
        list.join(", ")
    )
}
