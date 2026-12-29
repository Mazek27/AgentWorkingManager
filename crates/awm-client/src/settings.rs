//! Per-repo settings from `<cwd>/.claude/awm.json` (`settings.mjs` and `readRepoSettings`). A missing file means the
//! defaults, an invalid value falls back to its default with a warning, unknown keys are kept.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

use serde_json::{Map, Value};

use crate::env::{debug, read_text};
use crate::identity::valid_project_name;
use crate::js;
use crate::subagent::INBOX_DIGEST_DEFAULT_MIN;

/// The switches under `hooks` with their defaults. The first five are what `awm init` writes.
pub const HOOK_SWITCHES: [(&str, bool); 9] = [
    ("todoSync", true),
    ("stopReminder", true),
    ("commitReminder", true),
    ("commitLinks", true),
    ("notify", true),
    ("subagents", true),
    ("pauseGate", true),
    ("keyLinks", true),
    ("wake", false),
];
pub const DEFAULT_AUTO_CLAIM: bool = false;
pub const DEFAULT_STALE_REMINDER_MIN: i64 = 10;

const GOT_MAX: usize = 40;
const DOD_AUTO_CONFIRM_MAX: usize = 20;
const DOD_AUTO_CONFIRM_ITEM_MAX: usize = 50;

/// The object in `<cwd>/.claude/awm.json`, empty when missing or unreadable. `gate` is dropped unless "warn" /
/// "block", `dodAutoConfirm` is reduced to its valid strings. Not cached.
pub fn read_repo_settings(cwd: &str) -> Map<String, Value> {
    if cwd.is_empty() {
        return Map::new();
    }
    let text = read_text(&js::join(&[cwd, ".claude", "awm.json"])).unwrap_or_default();
    // A leading UTF-8 BOM (PowerShell 5.1 writes one) is not JSON.
    let Some(Value::Object(mut settings)) =
        js::parse(text.strip_prefix('\u{feff}').unwrap_or(&text))
    else {
        return Map::new();
    };
    if !matches!(js::get(&settings, "gate").as_str(), Some("warn" | "block")) {
        settings.shift_remove("gate");
    }
    match settings.get_mut("dodAutoConfirm") {
        Some(Value::Array(list)) => {
            *list = list
                .iter()
                .filter_map(|v| v.as_str().map(js::trim))
                .filter(|v| !v.is_empty() && js::len(v) <= DOD_AUTO_CONFIRM_ITEM_MAX)
                .take(DOD_AUTO_CONFIRM_MAX)
                .map(Value::from)
                .collect();
        }
        Some(_) => {
            settings.shift_remove("dodAutoConfirm");
        }
        None => {}
    }
    settings
}

/// Settings after validation, and one warning per invalid value.
pub struct Validated {
    pub settings: Map<String, Value>,
    pub warnings: Vec<String>,
}

/// Validates raw settings: `project`, `autoClaim`, `staleReminderMin`, `hooks` and `defaults` are always set in the
/// result.
pub fn validate_settings(raw: &Value) -> Validated {
    let src = raw.as_object().cloned().unwrap_or_default();
    let mut warnings = Vec::new();
    let mut warn = |key: &str, rule: &str, v: &Value| {
        let got = js::clip(&js::stringify(v), GOT_MAX);
        warnings.push(format!("{key} must be {rule} (got {got})"));
    };

    let mut project = Value::Null;
    if let Some(v) = src.get("project").filter(|v| !v.is_null()) {
        match valid_project_name(v) {
            Some(name) => project = name.into(),
            None => warn("project", "a string of 1..100 chars", v),
        }
    }
    let mut auto_claim = DEFAULT_AUTO_CLAIM;
    match src.get("autoClaim") {
        Some(Value::Bool(b)) => auto_claim = *b,
        Some(v) => warn("autoClaim", "a boolean", v),
        None => {}
    }
    let mut stale_reminder_min = DEFAULT_STALE_REMINDER_MIN;
    if let Some(v) = src.get("staleReminderMin") {
        match js::integer(v) {
            Some(n @ 0..=1440) => stale_reminder_min = n,
            _ => warn("staleReminderMin", "an integer 0..1440", v),
        }
    }
    if let Some(v) = src.get("gateCommands").filter(|v| !v.is_boolean()) {
        warn("gateCommands", "a boolean", v);
    }

    let mut hooks = Map::new();
    match src.get("hooks") {
        Some(Value::Object(o)) => hooks = o.clone(),
        Some(v) => warn("hooks", "an object", v),
        None => {}
    }
    for (name, default) in HOOK_SWITCHES {
        match hooks.get(name) {
            Some(Value::Bool(_)) => continue,
            Some(v) => warn(&format!("hooks.{name}"), "a boolean", v),
            None => {}
        }
        hooks.insert(name.to_owned(), default.into());
    }

    let mut defaults = Map::new();
    match src.get("defaults") {
        Some(Value::Object(o)) => defaults = o.clone(),
        Some(v) => warn("defaults", "an object", v),
        None => {}
    }
    for key in ["template", "milestone"] {
        let mut name = Value::Null;
        if let Some(v) = defaults.get(key).filter(|v| !v.is_null()) {
            match v.as_str().map(js::trim) {
                Some(s) if (1..=80).contains(&js::len(s)) => name = s.into(),
                _ => warn(
                    &format!("defaults.{key}"),
                    "a string of 1..80 chars or null",
                    v,
                ),
            }
        }
        defaults.insert(key.to_owned(), name);
    }

    let mut settings = src;
    settings.insert("project".to_owned(), project);
    settings.insert("autoClaim".to_owned(), auto_claim.into());
    settings.insert("staleReminderMin".to_owned(), stale_reminder_min.into());
    settings.insert("hooks".to_owned(), hooks.into());
    settings.insert("defaults".to_owned(), defaults.into());
    Validated { settings, warnings }
}

/// The validated settings of the repository at `cwd`, cached per cwd for the life of the process.
pub fn load_settings(cwd: &str) -> Arc<Validated> {
    static CACHE: LazyLock<Mutex<HashMap<String, Arc<Validated>>>> = LazyLock::new(Mutex::default);
    let mut cache = CACHE.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(entry) = cache.get(cwd) {
        return entry.clone();
    }
    let entry = Arc::new(validate_settings(&Value::Object(read_repo_settings(cwd))));
    for w in &entry.warnings {
        debug(format_args!("awm.json: {w}"));
    }
    cache.insert(cwd.to_owned(), entry.clone());
    entry
}

/// Unread messages above which the hooks suggest the digest subagent (`inboxDigestMin`, 0 = never).
pub fn inbox_digest_min(cwd: &str) -> i64 {
    js::integer(js::get(&load_settings(cwd).settings, "inboxDigestMin"))
        .filter(|n| (0..=10_000).contains(n))
        .unwrap_or(INBOX_DIGEST_DEFAULT_MIN)
}

/// False only when the settings switch the hook `name` off.
pub fn hook_enabled(cwd: &str, name: &str) -> bool {
    js::get(&load_settings(cwd).settings, "hooks")[name] != false
}

/// The task session-start claims: among open ready tasks that are free, orphaned or the agent's own, the first of
/// its own, else the first.
pub fn pick_auto_claim_task<'a>(tasks: &'a Value, agent_id: &str) -> Option<&'a Value> {
    let mine = |t: &Value| !agent_id.is_empty() && t["assignedAgentId"] == *agent_id;
    let eligible: Vec<&Value> = tasks
        .as_array()?
        .iter()
        .filter(|t| {
            matches!(t["status"].as_str(), Some("in_progress" | "todo"))
                && t["isReady"] != false
                && (!js::truthy(&t["assignedAgentId"]) || mine(t) || t["orphaned"] == true)
        })
        .collect();
    eligible
        .iter()
        .find(|t| mine(t))
        .or(eligible.first())
        .copied()
}

/// The session-start line announcing an auto-claimed task.
pub fn auto_claim_line(task: &Value) -> String {
    format!(
        "AWM auto-claimed task #{} '{}' for you (autoClaim in .claude/awm.json): read its handoff and notes with \
         get_task, set its first open subtask in_progress and continue; release_task if the user wants other work.",
        js::string(&task["id"]),
        js::string(&task["title"])
    )
}
