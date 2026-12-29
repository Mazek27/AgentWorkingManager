//! Pure transforms of the files `awm init` writes: hook entries (`cli/hooks.ts`), the statusLine entry
//! (`cli/statusline.ts`), the AWM permission rules (`cli/project-permissions.ts`) and the default `.claude/awm.json`
//! (`cli/repo-settings.ts`). Key order is preserved (serde_json `preserve_order`; removals use `shift_remove`), so the
//! files are byte-equal to the Node CLI's.

use regex::Regex;
use serde_json::{Map, Number, Value, json};
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

pub type Settings = Map<String, Value>;

pub const HOOK_SET_NAMES: [&str; 3] = ["stop", "pretool", "all"];
/// Marker appended to every command `awm init` writes; how its entries are found again.
pub const AWM_HOOK_MARKER: &str = "--awm-source=init";
/// `client/awm.sh install`: downloads the native client and runs nothing.
const INSTALL: &str = "install.mjs";
pub const STATUSLINE_SCRIPT: &str = "statusline/awm-status.mjs";
pub const AWM_PERMISSION_RULES: [&str; 2] = ["mcp__plugin_awm_awm__*", "mcp__awm__*"];
pub const PROJECT_SETTINGS_FILE: &str = ".claude/settings.json";
pub const REPO_SETTINGS_FILE: &str = ".claude/awm.json";
pub const SETTINGS_FILE: &str = ".claude/settings.local.json";

static TEMPLATE_COMMAND_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^node "\$\{CLAUDE_PLUGIN_ROOT\}/hooks/scripts/([A-Za-z0-9_-]+\.mjs)"$"#).unwrap()
});
/// The native client's form, valid in sh and in PowerShell (docs/INSTALL-NATIVE.md "Plugin client").
static TEMPLATE_CLIENT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r##"^set a \\'; exec sh "\$\{CLAUDE_PLUGIN_ROOT\}/client/awm\.sh" ([a-z0-9-]+); #'; powershell -NoProfile -ExecutionPolicy Bypass -File "\$\{CLAUDE_PLUGIN_ROOT\}/client/awm\.ps1" ([a-z0-9-]+); exit \$LASTEXITCODE$"##,
    )
    .unwrap()
});
static INSTALLED_SCRIPT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"/hooks/scripts/([A-Za-z0-9_-]+)\.mjs"|/client/awm\.sh" ([a-z0-9-]+)"#).unwrap()
});
static MARKER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|\s)--awm-source=init(?:\s|$)").unwrap());
static URL_PLAIN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_:/.\-\[\]%@~+]+$").unwrap());

pub fn to_posix(p: &str) -> String {
    p.replace('\\', "/")
}

pub fn json_text(value: &Value) -> String {
    format!(
        "{}\n",
        serde_json::to_string_pretty(value).expect("a JSON value serialises")
    )
}

/// `JSON.stringify(value)`.
pub fn compact(v: &Value) -> String {
    serde_json::to_string(v).expect("a JSON value serialises")
}

/// `JSON.stringify(a) === JSON.stringify(b)`: equal including key order.
pub fn same_json(a: &Value, b: &Value) -> bool {
    compact(a) == compact(b)
}

/// `path.resolve(p)`: absolute, lexically normalised (`.` and `..` folded, no symlink resolution).
pub fn resolve_path(cwd: &Path, p: &str) -> PathBuf {
    let joined = cwd.join(p);
    let mut out = PathBuf::new();
    for c in joined.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

// ---- hook sets ----

/// The scripts of a set; `all` = every entry of hooks.json (handled by the caller).
fn hook_set_scripts(set: &str) -> &'static [&'static str] {
    match set {
        "stop" => &["capture-state.mjs", "stop-reminder.mjs"],
        "pretool" => &[
            "capture-state.mjs",
            "pretool-reminder.mjs",
            "push-gate.mjs",
            "posttool-links.mjs",
            "test-result.mjs",
        ],
        _ => &[],
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HooksOption {
    /// `--hooks none`: remove the AWM hooks.
    None,
    /// The (deduplicated, lowercase) sets of `--hooks [sets]`.
    Sets(Vec<String>),
}

/// Value of `--hooks [sets]`: `None` (bare flag) = `stop`; otherwise a comma list of stop / pretool / all, or `none`.
pub fn parse_hook_sets(value: Option<&str>) -> Result<HooksOption, String> {
    let Some(value) = value else {
        return Ok(HooksOption::Sets(vec!["stop".into()]));
    };
    let raw: Vec<&str> = value
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let parts: Vec<String> = raw.iter().map(|s| s.to_lowercase()).collect();
    if parts.len() == 1 && parts[0] == "none" {
        return Ok(HooksOption::None);
    }
    let bad: Vec<&str> = raw
        .iter()
        .zip(&parts)
        .filter(|(_, p)| !HOOK_SET_NAMES.contains(&p.as_str()))
        .map(|(r, _)| *r)
        .collect();
    if parts.is_empty() || !bad.is_empty() {
        let shown = if bad.is_empty() {
            value.to_string()
        } else {
            bad.join(",")
        };
        return Err(format!(
            "Unknown hook set \"{shown}\": use stop, pretool, all (comma-separated) or none. Put the target directory before --hooks (awm init <dir> --hooks)."
        ));
    }
    let mut out: Vec<String> = Vec::new();
    for p in parts {
        if !out.contains(&p) {
            out.push(p);
        }
    }
    Ok(HooksOption::Sets(out))
}

/// One handler of plugin/hooks/hooks.json.
#[derive(Debug, Clone)]
pub struct HookTemplate {
    pub event: String,
    pub matcher: Option<String>,
    /// `<name>.mjs`, also when the native client runs it.
    pub script: String,
    /// Run by the native client (`client/awm.sh`) instead of Node.
    pub client: bool,
    pub timeout: Option<Number>,
}

/// A hook entry to write: one matcher group with one command handler.
#[derive(Debug, Clone)]
pub struct HookEntry {
    pub event: String,
    pub matcher: Option<String>,
    pub command: String,
    pub timeout: Option<Number>,
    /// `"onFailure": "continue"`: in PowerShell a PreToolUse exit code other than 0 or 2 would block the tool.
    pub continue_on_failure: bool,
}

fn is_plugin_dir(dir: &Path) -> bool {
    dir.join("hooks").join("hooks.json").exists()
}

/// The AWM plugin directory (`<awm>/plugin`): `override_dir` (--plugin-dir) > env AWM_PLUGIN_DIR > the nearest
/// ancestor of the executable (then of the working directory) holding `plugin/.claude-plugin/plugin.json`.
pub fn resolve_plugin_dir(
    override_dir: Option<&str>,
    env_dir: Option<&str>,
    cwd: &Path,
) -> Result<PathBuf, String> {
    if let Some(explicit) = override_dir.or(env_dir).filter(|s| !s.is_empty()) {
        let dir = resolve_path(cwd, explicit);
        if !is_plugin_dir(&dir) {
            return Err(format!(
                "Not an AWM plugin directory (no hooks/hooks.json): {}",
                dir.display()
            ));
        }
        return Ok(dir);
    }
    let starts = [
        std::env::current_exe()
            .ok()
            .and_then(|e| e.parent().map(Path::to_path_buf)),
        Some(cwd.to_path_buf()),
    ];
    for start in starts.into_iter().flatten() {
        for dir in start.ancestors() {
            let candidate = dir.join("plugin");
            if candidate
                .join(".claude-plugin")
                .join("plugin.json")
                .exists()
                && is_plugin_dir(&candidate)
            {
                return Ok(candidate);
            }
        }
    }
    Err("Hooks need the AWM checkout: plugin/ not found (use --plugin-dir)".into())
}

/// Parses `<plugin_dir>/hooks/hooks.json` into one [`HookTemplate`] per handler (template order). Every command
/// must have the form `node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/<name>.mjs"` or the native client's
/// ([`TEMPLATE_CLIENT_RE`]).
pub fn load_hook_template(plugin_dir: &Path) -> Result<Vec<HookTemplate>, String> {
    let file = plugin_dir.join("hooks").join("hooks.json");
    let shown = file.display();
    let text = std::fs::read_to_string(&file).map_err(|e| format!("Cannot read {shown}: {e}"))?;
    let json: Value =
        serde_json::from_str(&text).map_err(|e| format!("Cannot read {shown}: {e}"))?;
    let Some(hooks) = json.get("hooks").and_then(Value::as_object) else {
        return Err(format!("{shown}: missing \"hooks\" object"));
    };
    let mut out = Vec::new();
    for (event, groups) in hooks {
        let Some(groups) = groups.as_array() else {
            return Err(format!("{shown}: hooks.{event} must be an array"));
        };
        for group in groups {
            let Some(handlers) = group.get("hooks").and_then(Value::as_array) else {
                return Err(format!(
                    "{shown}: hooks.{event} has a group without \"hooks\""
                ));
            };
            let matcher = group
                .get("matcher")
                .and_then(Value::as_str)
                .map(str::to_string);
            for h in handlers {
                let command = match (h.get("type").and_then(Value::as_str), h.get("command")) {
                    (Some("command"), Some(Value::String(c))) => c.as_str(),
                    _ => "",
                };
                let node = TEMPLATE_COMMAND_RE.captures(command);
                let client = TEMPLATE_CLIENT_RE
                    .captures(command)
                    .filter(|m| m[1] == m[2]);
                let Some(script) = node
                    .map(|m| m[1].to_string())
                    .or_else(|| client.as_ref().map(|m| format!("{}.mjs", &m[1])))
                else {
                    let what = if command.is_empty() {
                        h.to_string()
                    } else {
                        command.to_string()
                    };
                    return Err(format!(
                        "{shown}: hooks.{event} command not in the template form node \"${{CLAUDE_PLUGIN_ROOT}}/hooks/scripts/<name>.mjs\" or that of client/awm.sh: {what}"
                    ));
                };
                let timeout = match h.get("timeout") {
                    Some(Value::Number(n)) => Some(n.clone()),
                    _ => None,
                };
                out.push(HookTemplate {
                    event: event.clone(),
                    matcher: matcher.clone(),
                    script,
                    client: client.is_some(),
                    timeout,
                });
            }
        }
    }
    Ok(out)
}

/// Template entries of the given sets (union, template order).
pub fn select_hooks(template: &[HookTemplate], sets: &[String]) -> Vec<HookTemplate> {
    if sets.iter().any(|s| s == "all") {
        return template.to_vec();
    }
    let scripts: Vec<&str> = sets
        .iter()
        .flat_map(|s| hook_set_scripts(s))
        .copied()
        .collect();
    template
        .iter()
        .filter(|t| scripts.contains(&t.script.as_str()))
        .cloned()
        .collect()
}

/// REST origin for `--awm-url`: the MCP URL without a trailing slash or /mcp.
pub fn hooks_origin(mcp_url: &str) -> String {
    let t = mcp_url.trim().trim_end_matches('/');
    t.strip_suffix("/mcp").unwrap_or(t).to_string()
}

/// ` --awm-url=<origin>` (quoted when it has shell-special characters) for a non-default MCP URL, else ''.
pub fn awm_url_arg(url: Option<&str>) -> String {
    let Some(url) = url.filter(|u| !u.is_empty()) else {
        return String::new();
    };
    let origin = hooks_origin(url);
    if URL_PLAIN_RE.is_match(&origin) {
        format!(" --awm-url={origin}")
    } else {
        format!(" \"--awm-url={}\"", origin.replace('"', "%22"))
    }
}

/// The native client's command. The space before each `;` keeps the marker a word of its own (`MARKER_RE`).
// shortcut: a `'` in the plugin path breaks the PowerShell half, so such a path needs Git Bash on Windows.
pub fn build_client_command(plugin_dir: &Path, script: &str, url: Option<&str>) -> String {
    let dir = to_posix(&plugin_dir.display().to_string());
    let name = script.trim_end_matches(".mjs");
    let args = format!("{name} {AWM_HOOK_MARKER}{}", awm_url_arg(url));
    format!(
        "set a \\'; exec sh \"{dir}/client/awm.sh\" {args} ; #'; powershell -NoProfile -ExecutionPolicy Bypass -File \"{dir}/client/awm.ps1\" {args} ; exit $LASTEXITCODE"
    )
}

pub fn build_hook_command(plugin_dir: &Path, script: &str, url: Option<&str>) -> String {
    format!(
        "node \"{}/hooks/scripts/{script}\" {AWM_HOOK_MARKER}{}",
        to_posix(&plugin_dir.display().to_string()),
        awm_url_arg(url)
    )
}

pub fn hook_entries(
    plugin_dir: &Path,
    template: &[HookTemplate],
    url: Option<&str>,
) -> Vec<HookEntry> {
    // Only session-start fetches the native client: a set without it gets an entry that does just that. It is no hook
    // of the template, so `installed_awm_scripts` leaves it out.
    let install = template.iter().any(|t| t.client)
        && !template.iter().any(|t| t.script == "session-start.mjs");
    let install = install.then(|| HookEntry {
        event: "SessionStart".into(),
        matcher: None,
        command: build_client_command(plugin_dir, INSTALL, url),
        timeout: Some(20.into()),
        continue_on_failure: true,
    });
    let entries = template.iter().map(|t| HookEntry {
        event: t.event.clone(),
        matcher: t.matcher.clone(),
        command: if t.client {
            build_client_command(plugin_dir, &t.script, url)
        } else {
            build_hook_command(plugin_dir, &t.script, url)
        },
        timeout: t.timeout.clone(),
        continue_on_failure: t.client,
    });
    install.into_iter().chain(entries).collect()
}

fn is_awm_handler(h: &Value) -> bool {
    h.get("command")
        .and_then(Value::as_str)
        .is_some_and(|c| MARKER_RE.is_match(c))
}

/// Script names of the AWM (marker-carrying) handlers in `settings.hooks`, in order, unique.
pub fn installed_awm_scripts(settings: &Settings) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let Some(hooks) = settings.get("hooks").and_then(Value::as_object) else {
        return out;
    };
    for groups in hooks.values() {
        let Some(groups) = groups.as_array() else {
            continue;
        };
        for g in groups {
            let Some(handlers) = g.get("hooks").and_then(Value::as_array) else {
                continue;
            };
            for h in handlers.iter().filter(|h| is_awm_handler(h)) {
                let command = to_posix(h["command"].as_str().unwrap_or(""));
                if let Some(m) = INSTALLED_SCRIPT_RE.captures(&command) {
                    let name = m.get(1).or(m.get(2)).map_or("", |n| n.as_str());
                    let name = format!("{name}.mjs");
                    if name != INSTALL && !out.contains(&name) {
                        out.push(name);
                    }
                }
            }
        }
    }
    out
}

/// Removes AWM handlers; returns the copy and the event names whose array this emptied.
fn strip_awm(settings: &Settings) -> (Settings, Vec<String>) {
    let mut next = settings.clone();
    let mut emptied = Vec::new();
    let Some(Value::Object(hooks)) = next.get_mut("hooks") else {
        return (next, emptied);
    };
    for (event, groups) in hooks.iter_mut() {
        let Some(arr) = groups.as_array() else {
            continue;
        };
        let mut kept: Vec<Value> = Vec::new();
        for g in arr {
            match g.get("hooks").and_then(Value::as_array) {
                Some(handlers) if handlers.iter().any(is_awm_handler) => {
                    let rest: Vec<Value> = handlers
                        .iter()
                        .filter(|h| !is_awm_handler(h))
                        .cloned()
                        .collect();
                    if !rest.is_empty() {
                        let mut group = g.clone();
                        group["hooks"] = Value::Array(rest);
                        kept.push(group);
                    }
                }
                _ => kept.push(g.clone()),
            }
        }
        if kept.is_empty() && !arr.is_empty() {
            emptied.push(event.clone());
        }
        *groups = Value::Array(kept);
    }
    (next, emptied)
}

fn prune_emptied(mut settings: Settings, emptied: &[String], had_hooks: bool) -> Settings {
    let Some(Value::Object(hooks)) = settings.get_mut("hooks") else {
        return settings;
    };
    for event in emptied {
        if hooks
            .get(event)
            .and_then(Value::as_array)
            .is_some_and(Vec::is_empty)
        {
            hooks.shift_remove(event);
        }
    }
    if had_hooks && hooks.is_empty() {
        settings.shift_remove("hooks");
    }
    settings
}

/// Drops AWM handlers, then the groups and event arrays emptied by that, then an emptied `hooks` object.
pub fn remove_awm_hooks(settings: &Settings) -> Settings {
    let (next, emptied) = strip_awm(settings);
    prune_emptied(next, &emptied, !emptied.is_empty())
}

/// `remove_awm_hooks`, then one matcher group per entry appended to its event. Pure and idempotent.
pub fn upsert_awm_hooks(settings: &Settings, entries: &[HookEntry]) -> Result<Settings, String> {
    if settings.get("hooks").is_some_and(|h| !h.is_object()) {
        return Err("\"hooks\" in the settings file must be an object".into());
    }
    let (mut next, emptied) = strip_awm(settings);
    if !entries.is_empty() {
        if !next.get("hooks").is_some_and(Value::is_object) {
            next.insert("hooks".into(), Value::Object(Map::new()));
        }
        let hooks = next["hooks"].as_object_mut().expect("just made an object");
        for e in entries {
            if !hooks.get(&e.event).is_some_and(Value::is_array) {
                hooks.insert(e.event.clone(), Value::Array(Vec::new()));
            }
            let mut group = Map::new();
            if let Some(m) = &e.matcher {
                group.insert("matcher".into(), Value::String(m.clone()));
            }
            let mut handler = Map::new();
            handler.insert("type".into(), "command".into());
            handler.insert("command".into(), Value::String(e.command.clone()));
            if e.continue_on_failure {
                handler.insert("onFailure".into(), "continue".into());
            }
            if let Some(t) = &e.timeout {
                handler.insert("timeout".into(), Value::Number(t.clone()));
            }
            group.insert("hooks".into(), Value::Array(vec![Value::Object(handler)]));
            hooks[&e.event]
                .as_array_mut()
                .expect("array")
                .push(Value::Object(group));
        }
    }
    Ok(prune_emptied(next, &emptied, !emptied.is_empty()))
}

// ---- statusLine ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatusLineKind {
    None,
    Awm,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatusLineUpsert {
    Created,
    Updated,
    Unchanged,
    Custom,
}

/// Value of `--statusline [mode]`: bare flag or `on` installs (true), `none` removes (false).
pub fn parse_statusline_mode(value: Option<&str>) -> Result<bool, String> {
    let Some(value) = value else { return Ok(true) };
    match value.trim().to_lowercase().as_str() {
        "on" => Ok(true),
        "none" => Ok(false),
        _ => Err(format!(
            "Unknown --statusline value \"{value}\": use none to remove the AWM statusline, or no value to install it. Put the target directory before --statusline (awm init <dir> --statusline)."
        )),
    }
}

pub fn assert_statusline_script(plugin_dir: &Path) -> Result<(), String> {
    if plugin_dir.join(STATUSLINE_SCRIPT).exists() {
        Ok(())
    } else {
        Err(format!(
            "statusline script not found in {} (use --plugin-dir)",
            plugin_dir.display()
        ))
    }
}

pub fn build_statusline_command(plugin_dir: &Path, url: Option<&str>) -> String {
    format!(
        "node \"{}/{STATUSLINE_SCRIPT}\" {AWM_HOOK_MARKER}{}",
        to_posix(&plugin_dir.display().to_string()),
        awm_url_arg(url)
    )
}

pub fn inspect_statusline(settings: &Settings) -> StatusLineKind {
    let Some(sl) = settings.get("statusLine") else {
        return StatusLineKind::None;
    };
    let command = sl
        .get("command")
        .and_then(Value::as_str)
        .map(to_posix)
        .unwrap_or_default();
    if command.contains(&format!("/{STATUSLINE_SCRIPT}")) && MARKER_RE.is_match(&command) {
        StatusLineKind::Awm
    } else {
        StatusLineKind::Custom
    }
}

/// Writes `statusLine: { type: 'command', command, padding: 0 }`; a custom statusLine is never replaced.
pub fn upsert_awm_statusline(settings: &Settings, command: &str) -> (Settings, StatusLineUpsert) {
    let kind = inspect_statusline(settings);
    if kind == StatusLineKind::Custom {
        return (settings.clone(), StatusLineUpsert::Custom);
    }
    let mut next = settings.clone();
    next.insert(
        "statusLine".into(),
        json!({"type": "command", "command": command, "padding": 0}),
    );
    if kind == StatusLineKind::None {
        return (next, StatusLineUpsert::Created);
    }
    if same_json(
        &Value::Object(next.clone()),
        &Value::Object(settings.clone()),
    ) {
        (settings.clone(), StatusLineUpsert::Unchanged)
    } else {
        (next, StatusLineUpsert::Updated)
    }
}

pub fn remove_awm_statusline(settings: &Settings) -> Settings {
    if inspect_statusline(settings) != StatusLineKind::Awm {
        return settings.clone();
    }
    let mut next = settings.clone();
    next.shift_remove("statusLine");
    next
}

// ---- permissions of .claude/settings.json ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionsAction {
    Created,
    Updated,
    Unchanged,
    Skipped,
}

/// Adds the missing AWM rules to `permissions.allow` (None = no file). Errors on a shape Claude Code rejects.
pub fn upsert_awm_permissions(
    settings: Option<&Settings>,
    file: &str,
) -> Result<(Settings, PermissionsAction), String> {
    let mut base = settings.cloned().unwrap_or_default();
    if base.get("permissions").is_some_and(|p| !p.is_object()) {
        return Err(format!("{file}: \"permissions\" must be an object"));
    }
    let mut permissions = match base.get("permissions") {
        Some(Value::Object(p)) => p.clone(),
        _ => Map::new(),
    };
    if permissions.get("allow").is_some_and(|a| !a.is_array()) {
        return Err(format!("{file}: \"permissions.allow\" must be an array"));
    }
    let mut allow: Vec<Value> = permissions
        .get("allow")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let missing: Vec<&str> = AWM_PERMISSION_RULES
        .iter()
        .copied()
        .filter(|r| !allow.iter().any(|a| a.as_str() == Some(r)))
        .collect();
    if missing.is_empty() && settings.is_some() {
        return Ok((base, PermissionsAction::Unchanged));
    }
    allow.extend(missing.into_iter().map(Value::from));
    permissions.insert("allow".into(), Value::Array(allow));
    base.insert("permissions".into(), Value::Object(permissions));
    let action = if settings.is_none() {
        PermissionsAction::Created
    } else {
        PermissionsAction::Updated
    };
    Ok((base, action))
}

/// Removes the AWM rules from `permissions.allow`; an `allow` / `permissions` left empty goes too.
pub fn remove_awm_permissions(settings: &Settings) -> (Settings, bool) {
    let Some(Value::Object(permissions)) = settings.get("permissions") else {
        return (settings.clone(), false);
    };
    let Some(Value::Array(current)) = permissions.get("allow") else {
        return (settings.clone(), false);
    };
    let allow: Vec<Value> = current
        .iter()
        .filter(|r| {
            !r.as_str()
                .is_some_and(|s| AWM_PERMISSION_RULES.contains(&s))
        })
        .cloned()
        .collect();
    if allow.len() == current.len() {
        return (settings.clone(), false);
    }
    let mut next = settings.clone();
    let perms = next["permissions"].as_object_mut().expect("object");
    if allow.is_empty() {
        perms.shift_remove("allow");
    } else {
        perms.insert("allow".into(), Value::Array(allow));
    }
    if perms.is_empty() {
        next.shift_remove("permissions");
    }
    (next, true)
}

// ---- .claude/awm.json ----

/// The plugin's DEFAULT_SETTINGS (same keys, same order).
pub fn default_repo_settings() -> Value {
    json!({
        "autoClaim": false,
        "staleReminderMin": 10,
        "hooks": {"todoSync": true, "stopReminder": true, "commitReminder": true, "commitLinks": true, "notify": true},
        "defaults": {"template": null, "milestone": null},
    })
}

pub fn default_repo_settings_text() -> String {
    json_text(&default_repo_settings())
}

fn strip_bom(raw: &str) -> &str {
    raw.trim_start_matches('\u{feff}')
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RepoSettingsState {
    Absent,
    Valid,
    Invalid,
}

/// Classifies the content of .claude/awm.json (None = no file): the state and the message of `--check`.
pub fn inspect_repo_settings(raw: Option<&str>) -> (RepoSettingsState, String) {
    let Some(raw) = raw else {
        return (
            RepoSettingsState::Absent,
            "no repo settings (awm init creates .claude/awm.json)".into(),
        );
    };
    match serde_json::from_str::<Value>(strip_bom(raw)) {
        Err(e) => (RepoSettingsState::Invalid, format!("invalid JSON: {e}")),
        Ok(v) if !v.is_object() => (
            RepoSettingsState::Invalid,
            "invalid JSON: not an object".into(),
        ),
        Ok(_) => (RepoSettingsState::Valid, "repo settings present".into()),
    }
}

/// True when the file still holds exactly the defaults (values and key order).
pub fn is_default_repo_settings(raw: &str) -> bool {
    serde_json::from_str::<Value>(strip_bom(raw))
        .is_ok_and(|v| same_json(&v, &default_repo_settings()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obj(v: Value) -> Settings {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn hook_sets_parse_like_node() {
        assert_eq!(
            parse_hook_sets(None).unwrap(),
            HooksOption::Sets(vec!["stop".into()])
        );
        assert_eq!(parse_hook_sets(Some("none")).unwrap(), HooksOption::None);
        assert_eq!(
            parse_hook_sets(Some("Stop, pretool,stop")).unwrap(),
            HooksOption::Sets(vec!["stop".into(), "pretool".into()])
        );
        let e = parse_hook_sets(Some("bogus,stop")).unwrap_err();
        assert!(e.starts_with("Unknown hook set \"bogus\": use stop, pretool, all"));
        assert!(
            parse_hook_sets(Some(" , "))
                .unwrap_err()
                .contains("\" , \"")
        );
    }

    #[test]
    fn upsert_then_remove_hooks_round_trip_and_keep_foreign_entries() {
        let node = build_hook_command(Path::new("/p/plugin"), "stop-reminder.mjs", None);
        let client = build_client_command(Path::new("/p/plugin"), "stop-reminder.mjs", None);
        for (command, continue_on_failure) in [(node, false), (client, true)] {
            hooks_round_trip(command, continue_on_failure);
        }
    }

    fn hooks_round_trip(command: String, continue_on_failure: bool) {
        let entries = vec![HookEntry {
            event: "Stop".into(),
            matcher: None,
            command,
            timeout: Some(5.into()),
            continue_on_failure,
        }];
        let base = obj(
            json!({"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "echo hi"}]}]}, "env": {"A": "1"}}),
        );
        let once = upsert_awm_hooks(&base, &entries).unwrap();
        assert_eq!(installed_awm_scripts(&once), vec!["stop-reminder.mjs"]);
        assert_eq!(once["hooks"]["Stop"].as_array().unwrap().len(), 2);
        let twice = upsert_awm_hooks(&once, &entries).unwrap();
        assert!(same_json(
            &Value::Object(once.clone()),
            &Value::Object(twice)
        ));
        let back = remove_awm_hooks(&once);
        assert!(same_json(&Value::Object(back), &Value::Object(base)));
        // only AWM content: the hooks object goes entirely
        let only = upsert_awm_hooks(&Settings::new(), &entries).unwrap();
        assert!(remove_awm_hooks(&only).is_empty());
    }

    #[test]
    fn url_argument_is_quoted_only_when_needed() {
        assert_eq!(awm_url_arg(None), "");
        assert_eq!(
            awm_url_arg(Some("http://h:4000/mcp/")),
            " --awm-url=http://h:4000"
        );
        assert_eq!(
            awm_url_arg(Some("http://h:4000/a b\"c")),
            " \"--awm-url=http://h:4000/a b%22c\""
        );
    }

    #[test]
    fn permissions_are_added_once_and_removed_again() {
        let (next, action) = upsert_awm_permissions(None, "f").unwrap();
        assert_eq!(action, PermissionsAction::Created);
        assert_eq!(
            next["permissions"]["allow"],
            json!(["mcp__plugin_awm_awm__*", "mcp__awm__*"])
        );
        let (_, again) = upsert_awm_permissions(Some(&next), "f").unwrap();
        assert_eq!(again, PermissionsAction::Unchanged);
        let (gone, changed) = remove_awm_permissions(&next);
        assert!(changed && gone.is_empty());
        let bad = obj(json!({"permissions": []}));
        assert_eq!(
            upsert_awm_permissions(Some(&bad), ".claude/settings.json").unwrap_err(),
            ".claude/settings.json: \"permissions\" must be an object"
        );
    }

    #[test]
    fn statusline_custom_is_never_replaced() {
        let custom = obj(json!({"statusLine": {"type": "command", "command": "mine"}}));
        let (next, action) = upsert_awm_statusline(&custom, "x");
        assert_eq!(action, StatusLineUpsert::Custom);
        assert_eq!(next, custom);
        let cmd = build_statusline_command(Path::new("/p/plugin"), None);
        let (made, a) = upsert_awm_statusline(&Settings::new(), &cmd);
        assert_eq!(a, StatusLineUpsert::Created);
        assert_eq!(inspect_statusline(&made), StatusLineKind::Awm);
        assert_eq!(
            upsert_awm_statusline(&made, &cmd).1,
            StatusLineUpsert::Unchanged
        );
        assert!(remove_awm_statusline(&made).is_empty());
    }

    #[test]
    fn default_repo_settings_text_matches_the_plugin_defaults_order() {
        let text = default_repo_settings_text();
        assert!(text.starts_with("{\n  \"autoClaim\": false,\n  \"staleReminderMin\": 10,"));
        assert!(is_default_repo_settings(&text));
        assert!(!is_default_repo_settings("{}"));
        assert_eq!(inspect_repo_settings(None).0, RepoSettingsState::Absent);
        assert_eq!(
            inspect_repo_settings(Some("[]")).1,
            "invalid JSON: not an object"
        );
    }
}
