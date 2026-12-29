//! Context lines shown to the model. The protocol texts are pinned by fingerprints: byte-identical with lib.mjs.
//! Arguments are `serde_json::Value` where lib.mjs takes board or state objects (`Null` = none).

use std::sync::LazyLock;

use regex_lite::Regex;
use serde_json::{Map, Value, json};

use crate::{env, js};

pub const OPEN_STATUSES: [&str; 3] = ["todo", "in_progress", "blocked"];
pub const FINISHED_STATUSES: [&str; 2] = ["done", "in_review"];
pub const PROTOCOL_VERSION: i64 = 61;
/// [`cli_line`] without an installation (machine-independent).
pub const CLI_TEMPLATE: &str = "sh \"${CLAUDE_PLUGIN_ROOT}/client/awm.sh\"";
pub const AGENT_STALE_AFTER_MS: i64 = 15 * 60 * 1000;
pub const NOTES_SHORT_MAX: usize = 1500;
pub const TEMPLATE_NAMES_MAX: usize = 10;
pub const GATE_STEP_LABELS: [(&str, &str); 3] = [
    ("push", "git push"),
    ("pr-create", "gh pr create"),
    ("pr-merge", "gh pr merge"),
];
const GATES_LINE_PATHS: usize = 5;
const GATES_LINE_COMMAND_MAX: usize = 120;
const ANSWERS_KEEP: usize = 50;

/// The ready command line of this installation, `<awm>` in skills and agents: `<cli_line()> awm-lock ...`.
pub fn cli_line() -> String {
    cli_for(&env::plugin_root(), &env::var("AWM_LAUNCHER"))
}

/// `awm.ps1` sets `AWM_LAUNCHER=ps1`: a machine without Git Bash has no `sh`.
fn cli_for(root: &str, launcher: &str) -> String {
    let (shell, file) = match launcher {
        "ps1" => (
            "powershell -NoProfile -ExecutionPolicy Bypass -File",
            "awm.ps1",
        ),
        _ => ("sh", "awm.sh"),
    };
    let path = js::join(&[root, "client", file]).replace('\\', "/");
    format!("{shell} \"{path}\"")
}

/// The definition of `<awm>` for the model.
pub fn cli_definition(cli: &str) -> String {
    format!("AWM command line (`<awm>` in skills and agents): {cli}")
}

/// `${v}` of a template literal for a property that may be missing (`None` = undefined).
pub(crate) fn template(v: Option<&Value>) -> String {
    match v {
        None => "undefined".to_owned(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|x| match x {
                Value::Null => String::new(),
                x => template(Some(x)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
        Some(v) => js::stringify(v),
    }
}

fn truthy_at(v: &Value, key: &str) -> bool {
    v.get(key).is_some_and(js::truthy)
}

/// `v && typeof v === 'object' ? v : null`.
fn object(v: Option<&Value>) -> Option<&Value> {
    v.filter(|v| v.is_object() || v.is_array())
}

fn strings(v: &Value) -> impl Iterator<Item = &str> {
    v.as_array().into_iter().flatten().filter_map(Value::as_str)
}

/// The first `max` of `names`, joined, with `, …` when there are more.
fn shown(names: &[String], max: usize) -> String {
    let more = if names.len() > max { ", …" } else { "" };
    format!("{}{more}", names[..names.len().min(max)].join(", "))
}

pub fn is_stale(agent: &Value, now: i64) -> bool {
    if truthy_at(agent, "staleAt") {
        return true;
    }
    match agent["lastSeenAt"].as_str().and_then(js::date_parse) {
        Some(t) => now - t > AGENT_STALE_AFTER_MS,
        None => true,
    }
}

/// `(text, truncated)`.
pub fn shorten_notes(text: &str, max: usize) -> (String, bool) {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= max {
        return (text.to_owned(), false);
    }
    let nl = units[..max.max(1).min(units.len())]
        .iter()
        .rposition(|&u| u == u16::from(b'\n'));
    let cut = nl.filter(|&n| n * 3 >= max * 2).unwrap_or(max);
    let head = js::slice(text, cut);
    (head.trim_end_matches(js::is_space).to_owned(), true)
}

pub fn templates_line(templates: &Value, max: usize) -> String {
    let names: Vec<String> = templates
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| t.as_str().or_else(|| t.get("name")?.as_str()))
        .filter(|n| !n.is_empty())
        .map(str::to_owned)
        .collect();
    if names.is_empty() {
        return String::new();
    }
    format!(
        "Templates: {} — create_task template: \"<name>\" appends their steps.",
        shown(&names, max)
    )
}

pub fn labels_line(labels: &Value, max: usize) -> String {
    let names: Vec<String> = strings(labels)
        .filter(|n| !n.is_empty())
        .map(str::to_owned)
        .collect();
    if names.is_empty() {
        return String::new();
    }
    format!(
        "Labels: {} — create_task labels: [\"<name>\"] tags a task.",
        shown(&names, max)
    )
}

pub fn fields_line(fields: &Value, max: usize) -> String {
    let live: Vec<String> = fields
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|f| {
            let name = js::text(f.get("name")?)?;
            if truthy_at(f, "archivedAt") {
                return None;
            }
            let required = truthy_at(f, "required").then_some("required");
            let tags: Vec<&str> = [f.get("type").and_then(js::text), required]
                .into_iter()
                .flatten()
                .collect();
            Some(if tags.is_empty() {
                name.to_owned()
            } else {
                format!("{name} ({})", tags.join(", "))
            })
        })
        .collect();
    if live.is_empty() {
        return String::new();
    }
    format!(
        "Fields: {} — create_task fields: {{\"<name>\": value}}.",
        shown(&live, max)
    )
}

pub fn priority_rank(priority: &Value) -> usize {
    ["p0", "p1", "p2", "p3"]
        .iter()
        .position(|p| priority.as_str() == Some(p))
        .unwrap_or(2)
}

pub fn review_gate_line(project: &Value) -> String {
    if project["reviewRequired"] != Value::Bool(true) {
        return String::new();
    }
    "Review gate: this project requires human review. Finish tasks with update_task status \"in_review\" (never \"done\"); a human approves them or sends them back to in_progress with a note and a direct message to you.".to_owned()
}

/// `cli` is [`cli_line`] ([`CLI_TEMPLATE`] by default).
pub fn gates_line(gates: &Value, task_id: &str, agent_id: &str, cli: &str) -> String {
    if gates["enabled"] != Value::Bool(true) {
        return String::new();
    }
    let steps: Vec<&str> = strings(&gates["steps"])
        .filter_map(|s| GATE_STEP_LABELS.iter().find(|(k, _)| *k == s).map(|l| l.1))
        .collect();
    if steps.is_empty() {
        return String::new();
    }
    let count = |v: &Value| v.as_f64().filter(|f| *f >= 1.0).map(|f| f.floor() as i64);
    let command = |v: &Value| {
        let c = js::flat(v.as_str()?);
        (!c.is_empty()).then(|| js::clip(&c, GATES_LINE_COMMAND_MAX))
    };
    let mut parts = Vec::new();
    if let Some(n) = count(&gates["maxLines"]) {
        parts.push(format!("max {n} lines"));
    }
    if let Some(n) = count(&gates["maxFiles"]) {
        parts.push(format!("max {n} files"));
    }
    let paths: Vec<String> = strings(&gates["protectedPaths"])
        .filter(|g| !js::trim(g).is_empty())
        .map(str::to_owned)
        .collect();
    if !paths.is_empty() {
        parts.push(format!("protected {}", shown(&paths, GATES_LINE_PATHS)));
    }
    if gates["requireTestChange"] == Value::Bool(true) {
        parts.push("tests required".to_owned());
    }
    let build = command(&gates["buildCommand"]);
    let test = command(&gates["testCommand"]);
    if let Some(c) = &build {
        parts.push(format!("build `{c}`"));
    }
    if let Some(c) = &test {
        parts.push(format!("tests `{c}`"));
    }
    let review = &gates["review"];
    if review["enabled"] == Value::Bool(true) {
        let mut inner = vec![review["focus"].as_str().unwrap_or("any")];
        inner.extend(strings(&review["steps"]));
        parts.push(format!("review ({})", inner.join(", ")));
    }
    let mode = if gates["mode"] == "block" {
        "block"
    } else {
        "warn"
    };
    let checks = if parts.is_empty() {
        "no gate configured".to_owned()
    } else {
        parts.join(", ")
    };
    let timeout = count(&gates["commandTimeoutSec"]).unwrap_or(600);
    let bash = if build.is_some() || test.is_some() {
        format!(" (Bash timeout >= {timeout} s)")
    } else {
        String::new()
    };
    let task = if task_id.is_empty() {
        "<taskId>"
    } else {
        task_id
    };
    let agent = if agent_id.is_empty() {
        "<agentId>"
    } else {
        agent_id
    };
    format!(
        "Gates ({mode}) before {}: {checks}. Run {cli} awm-gate --task {task} --agent {agent}{bash} before pushing.",
        steps.join(", ")
    )
}

pub fn in_review_line(tasks: &Value, max: usize) -> String {
    let ids: Vec<String> = tasks
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| t["status"] == "in_review")
        .map(|t| format!("#{}", template(t.get("id"))))
        .collect();
    if ids.is_empty() {
        return String::new();
    }
    format!(
        "In review (waiting for the human, not claimable): {}",
        shown(&ids, max)
    )
}

pub fn dod_lines(items: &Value) -> Vec<String> {
    let list: Vec<String> = items
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|i| {
            let (id, text) = (i.get("id")?.as_str()?, i.get("text")?.as_str()?);
            Some(format!("- {text} #{id}"))
        })
        .collect();
    if list.is_empty() {
        return Vec::new();
    }
    let head = "Definition of done (confirm via update_task dodConfirmed):".to_owned();
    std::iter::once(head).chain(list).collect()
}

/// `cli` is [`cli_line`] ([`CLI_TEMPLATE`] in the fingerprint).
pub fn protocol_lines(name: &str, cli: &str) -> Vec<String> {
    let v = PROTOCOL_VERSION;
    vec![
        format!("Protocol v{v} (AWM MCP tools):"),
        format!("1. Identity: registered by the plugin (\"You are registered on the AWM board\" line): reuse that agentId and projectId, skip register_agent. Otherwise (no such line, or an AWM call says the agent is unknown): register_agent (name \"{name}\", project = repository name = main checkout folder, also in a git worktree, rootPath = main checkout path, repoUrl = output of git remote get-url origin (omit when none), protocolVersion {v}; idempotent); relay protocolNotice to the user once. An agentCredential (<agentId>.<secret>) from context or register_agent goes as agentId in every call; never put it in messages, notes, prompts or toAgentId. Follow projectNotes and decisions (ADR-<n>)."),
        "2. agentId is your heartbeat: pass it to EVERY AWM call; ~15 min without one marks you stale and your tasks orphaned; after a long pause check with get_task your task is still yours.".to_owned(),
        "3. Claim or create: claim_task the highest-priority ready task (isReady; yours first, orphaned ones too) or create_task with a short subtasks plan [{title, estimate, model}] (several: one create_tasks call with blockedBy). Before planning read summary, recentHandoffs, dependencyHandoffs and call recall. An \"AWM-Delegate:\" line in your prompt: work only on that task or subtask. After claiming, reserve_paths the files/globs you touch; a warning means another open task holds them: coordinate (post_message / add_note); they clear on done or release. After claiming and when the work changes: set_agent_description (what you do, max 2 sentences, 140 chars).".to_owned(),
        "4. Subtasks: update_subtask -> in_progress before each step, -> done right after (startNext: true starts the next); add_subtasks as plan grows. Stuck externally: blocked + add_note why.".to_owned(),
        "5. Need a human decision: ask_human (taskId, question, options?; with options also recommended + ifNoAnswer; kind decision|info proceeds while the owner is away, approval for sign-offs), then wait_for_answer once (open: work on, a hook or get_task brings it); on proceedWith do it, no wait, no re-ask; never blocked for questions. Consent: pass topic; obey limits.".to_owned(),
        "6. After each commit: add_links (SHA + key files) on the task or the step (subtaskId); the plugin links its commits and gh PRs.".to_owned(),
        "7. Finished: update_task status \"done\" (review gate: \"in_review\" instead) + summary {changed, files, remaining} (+ followUps, ownerActions, notVerified) + dodConfirmed (Definition-of-Done ids you verified); tick verified criteria (criteriaDone: [ids]); never confirm or tick unchecked items. Stopping unfinished: release_task with a note.".to_owned(),
        "8. Messages: direct messages and human ones (fromAgentId null: follow them) need read_messages kind \"direct\" (page while nextCursor is set); agent broadcasts are informational. post_message changes or finishes that affect others.".to_owned(),
        format!("More in the MCP resource awm://guide: pause/stop, leases + reserve_number, parked waits, priority, labels, WIP limit, Markdown, decisions / project notes, comments, statuses. Long Markdown (over ~2000 chars or a .md file) goes to attach_document. {}; a file via <awm> awm-doc --agent <agentId> --task <taskId> [--subtask <id>] --file <path.md>.", cli_definition(cli)),
    ]
}

pub fn protocol_mismatch_line(server: i64, plugin: i64) -> String {
    if server == plugin {
        String::new()
    } else if server > plugin {
        format!(
            "AWM server speaks protocol {server}, this plugin {plugin}: update the plugin (/plugin → awm → update, then /reload-plugins). Follow the MCP server instructions where they differ."
        )
    } else {
        format!(
            "AWM server is older than the plugin (protocol {server} < {plugin}): redeploy the board on its host (scripts/deploy.mjs, docs/DEPLOY.md of the AWM repo). Where the server's guide says `node <dir>/awm-x.mjs`, run `<awm> awm-x`."
        )
    }
}

/// `{paused, pauseReason, pausedBy, stopRequested, stopReason}`, or `None` when the agent works normally.
pub fn normalize_control(src: &Value) -> Option<Value> {
    let paused = src["paused"] == Value::Bool(true) || truthy_at(src, "pausedAt");
    let stop = src["stopRequested"] == Value::Bool(true) || truthy_at(src, "stopRequestedAt");
    if !paused && !stop {
        return None;
    }
    let str_or_null = |key: &str| src.get(key).and_then(js::text);
    Some(json!({
        "paused": paused,
        "pauseReason": str_or_null("pauseReason"),
        "pausedBy": str_or_null("pausedBy"),
        "stopRequested": stop,
        "stopReason": str_or_null("stopReason"),
    }))
}

fn with_reason(control: &Value, key: &str) -> String {
    match control.get(key).filter(|r| js::truthy(r)) {
        Some(r) => format!(" ({})", template(Some(r))),
        None => String::new(),
    }
}

fn paused_by(control: &Value) -> String {
    match control.get("pausedBy").filter(|r| js::truthy(r)) {
        Some(by) => format!(" by {}", template(Some(by))),
        None => String::new(),
    }
}

pub fn control_line(control: &Value) -> String {
    if !js::truthy(control) {
        return String::new();
    }
    if truthy_at(control, "stopRequested") {
        return format!(
            "AWM: finish and hand back requested{}. Record your state (update_subtask / add_note), hand the task back with release_task and a note and close this turn; start nothing new.",
            with_reason(control, "stopReason")
        );
    }
    format!(
        "AWM: PAUSED{}{}. Do not start or continue work until a human resumes you: only AWM tools work (add_note, release_task); tell the user you are paused.",
        paused_by(control),
        with_reason(control, "pauseReason")
    )
}

pub fn control_deny_reason(control: &Value) -> String {
    if truthy_at(control, "stopRequested") {
        return format!(
            "AWM: a human asked you to finish and hand back{}. Record your state with add_note / update_subtask, hand the task back with release_task and a note and close this turn. Only AWM tools are available now.",
            with_reason(control, "stopReason")
        );
    }
    format!(
        "AWM: you were paused{}{}. Hold further work; AWM tools are still available (add_note, release_task). Tell the user and wait for a human to resume you.",
        paused_by(control),
        with_reason(control, "pauseReason")
    )
}

pub fn is_awm_tool(name: &str) -> bool {
    static RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^mcp__(plugin_awm_)?awm__").expect("regex"));
    RE.is_match(name)
}

pub fn message_preview(m: &Value, max: usize) -> String {
    let who = match m.get("fromName").filter(|v| js::truthy(v)) {
        Some(name) => template(Some(name)),
        None => "human".to_owned(),
    };
    let text = m.get("text").filter(|v| js::truthy(v));
    let flat = js::flat(&text.map(|t| template(Some(t))).unwrap_or_default());
    format!("{who}: \"{}\"", js::clip(&flat, max))
}

pub fn is_direct_message(m: &Value) -> bool {
    js::truthy(m) && (truthy_at(m, "toAgentId") || m.get("fromAgentId").is_none_or(Value::is_null))
}

/// The inbox answer split by kind, or `None` for no answer.
pub fn inbox_summary(inbox: &Value) -> Option<Value> {
    object(Some(inbox))?;
    let count = |v: &Value| v.as_f64().filter(|f| *f > 0.0).map_or(0, |f| f as u64);
    let unread = count(&inbox["unread"]);
    let latest = object(inbox.get("latest"));
    let (direct_count, direct, broadcast, legacy) = if inbox["unreadDirect"].is_number() {
        (
            count(&inbox["unreadDirect"]).min(unread),
            object(inbox.get("latestDirect")),
            object(inbox.get("latestBroadcast")),
            false,
        )
    } else if latest.is_none_or(is_direct_message) {
        (unread, latest, None, true)
    } else {
        (0, None, latest, true)
    };
    Some(json!({
        "unread": unread,
        "unreadDirect": direct_count,
        "unreadBroadcast": unread - direct_count,
        "latestDirect": direct,
        "latestBroadcast": broadcast,
        "legacy": legacy,
    }))
}

/// `summary` as from [`inbox_summary`].
pub fn broadcast_digest(summary: &Value) -> String {
    let unread = summary["unreadBroadcast"].as_f64().unwrap_or(0.0);
    let latest = &summary["latestBroadcast"];
    if unread <= 0.0 || !js::truthy(latest) {
        return String::new();
    }
    let n = template(summary.get("unreadBroadcast"));
    let more = if unread > 1.0 {
        let rest = js::stringify(&json!(unread - 1.0));
        format!(" (+{rest} more)")
    } else {
        String::new()
    };
    format!(
        "{n} broadcast(s), informational: {}{more}",
        message_preview(latest, 80)
    )
}

/// The `answersDelivered` list of `state` with `ids` added.
pub fn delivered_answers(state: &Value, ids: &[Value]) -> Vec<Value> {
    let old = state["answersDelivered"].as_array().into_iter().flatten();
    let mut out: Vec<Value> = Vec::new();
    for id in old.chain(ids) {
        if !out.contains(id) {
            out.push(id.clone());
        }
    }
    out.split_off(out.len().saturating_sub(ANSWERS_KEEP))
}

pub fn clip_text(t: &Value, max: usize) -> String {
    let t = if t.is_null() {
        String::new()
    } else {
        template(Some(t))
    };
    js::clip(&js::flat(&t), max)
}

/// `meta` of `GET /api/meta`; `Err` holds the status of an HTTP error, `None` for any other failure.
pub fn meta_from_settled(settled: Result<&Value, Option<u16>>) -> Option<Value> {
    let v = match settled {
        Ok(v) => v,
        Err(Some(404)) => return Some(json!({"serverVersion": "", "protocolVersion": 0})),
        Err(_) => return None,
    };
    let protocol = v.get("protocolVersion")?;
    if protocol.as_f64()?.fract() != 0.0 {
        return None;
    }
    let mut out = Map::new();
    let server = v["serverVersion"].as_str().unwrap_or_default();
    out.insert("serverVersion".into(), server.into());
    out.insert("protocolVersion".into(), protocol.clone());
    if let Some(latest) = v["latestPluginVersion"].as_str() {
        out.insert("latestPluginVersion".into(), latest.into());
    }
    Some(Value::Object(out))
}

/// Text output of a tool call (`Null` also stands for undefined).
pub fn output_text(resp: &Value) -> String {
    match resp {
        Value::String(s) => return s.clone(),
        Value::Null => return "\"\"".to_owned(),
        _ => {}
    }
    let parts: Vec<&str> = ["stdout", "output", "result"]
        .iter()
        .filter_map(|k| resp.get(k)?.as_str())
        .collect();
    if parts.is_empty() {
        js::stringify(resp)
    } else {
        parts.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_line_per_launcher() {
        assert_eq!(cli_for("C:\\p", ""), "sh \"C:/p/client/awm.sh\"");
        assert_eq!(
            cli_for("C:\\p", "ps1"),
            "powershell -NoProfile -ExecutionPolicy Bypass -File \"C:/p/client/awm.ps1\""
        );
    }
}
