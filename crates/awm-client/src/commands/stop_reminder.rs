//! `stop-reminder.mjs` (Stop): heartbeat, the pause / stop control, and one block with the reasons not to stop yet:
//! the handoff, step and quiet-task reminders (only for the agent's own current task), follow-ups, a version drift,
//! unread direct messages and new answers.

use std::process::ExitCode;

use serde_json::{Map, Value, json};

use crate::agents::{
    Liveness, agent_liveness, headers_of, heartbeat_control, inbox, remember_control,
    undelivered_answers,
};
use crate::api::{Error, Request, api, is_unknown_agent};
use crate::env::{self, debug};
use crate::gates::{head_sha, is_dirty, open_review_subtasks, review_gate_state};
use crate::identity::git_rev_parse;
use crate::secrets::plain_agent_id;
use crate::settings::{inbox_digest_min, load_settings};
use crate::state::{load_state, load_subagent, prune_locks, save_state};
use crate::subagent::{inbox_advice, text_of};
use crate::text::{
    FINISHED_STATUSES, PROTOCOL_VERSION, inbox_summary, message_preview, meta_from_settled,
    template,
};
use crate::tool_trace::{clear_running, flush_all};
use crate::transcript::{TURN_MAX_BYTES, read_turn};
use crate::transcript_digest::{Digest, digest, file_list};
use crate::version::{installed_plugin_version, plugin_version, version_changes};
use crate::{hook, js};

/// Default; `.claude/awm.json` staleReminderMin overrides it.
const STALE_MS: f64 = 10.0 * 60.0 * 1000.0;
const REMIND_EVERY_MS: i64 = 30 * 60 * 1000;
/// Rows not written by the working agent; they must not reset the quiet timer.
const SERVER_ROWS: [&str; 2] = ["task.orphaned", "question.answered"];
const NUDGED_KEEP: usize = 50;

fn save(session_id: &str, patch: Value) {
    let Value::Object(patch) = patch else { return };
    if let Err(err) = save_state(session_id, patch) {
        debug(format_args!("stop-reminder: state not saved: {err}"));
    }
}

/// `now - Date.parse(v)`; an unparseable time is infinitely old.
fn age(v: &Value, now: i64) -> f64 {
    v.as_str()
        .and_then(js::date_parse)
        .map_or(f64::INFINITY, |t| (now - t) as f64)
}

/// A sentence about unread direct messages, once per newest one, or `''`.
fn inbox_reason(session_id: &str, state: &Map<String, Value>, cwd: &str) -> String {
    let Some(agent_id) = js::text(js::get(state, "agentId")) else {
        return String::new();
    };
    let summary = match inbox(agent_id) {
        Ok(answer) => inbox_summary(&answer),
        Err(err) => {
            if is_unknown_agent(&err) {
                save(
                    session_id,
                    json!({"agentId": null, "inboxNotifiedId": null}),
                );
            }
            return String::new();
        }
    };
    let Some(summary) = summary else {
        return String::new();
    };
    let latest = &summary["latestDirect"];
    let n = summary["unreadDirect"].as_i64().unwrap_or_default();
    if n <= 0 || !js::truthy(latest) || latest.get("id") == state.get("inboxNotifiedId") {
        return String::new();
    }
    save(session_id, json!({"inboxNotifiedId": latest["id"]}));
    let legacy = summary["legacy"] == true;
    let advice = inbox_advice(
        n,
        inbox_digest_min(cwd),
        js::get(state, "taskId").as_str().unwrap_or_default(),
        if legacy { "" } else { "direct" },
    );
    let what = if legacy {
        "unread message(s)"
    } else {
        "unread direct message(s)"
    };
    format!(
        "AWM: {n} {what} (latest from {}). {advice}, then stop.",
        message_preview(latest, 60)
    )
}

/// The current task when it is in_progress, held by this agent and not waiting on a human. Forgets a deleted or
/// finished task (not in a subagent: the session's current task is the orchestrator's).
fn current_task(session_id: &str, state: &Map<String, Value>, in_subagent: bool) -> Option<Value> {
    let task_id = js::get(state, "taskId");
    if !js::truthy(task_id) {
        return None;
    }
    let path = format!(
        "/api/tasks/{}",
        js::encode_uri_component(&js::string(task_id))
    );
    let task = match api("GET", &path, Request::default()) {
        Ok(task) => task,
        Err(err) => {
            if err.status() == Some(404) && !in_subagent {
                save(session_id, json!({"taskId": null, "taskTitle": null}));
            }
            return None;
        }
    };
    if !js::truthy(&task) {
        return None;
    }
    let status = task["status"].as_str().unwrap_or_default();
    if FINISHED_STATUSES.contains(&status) {
        if !in_subagent {
            let mut finished = Map::new();
            for key in ["id", "title"] {
                if let Some(v) = task.get(key) {
                    finished.insert(key.to_owned(), v.clone());
                }
            }
            finished.insert("at".to_owned(), js::to_iso(js::now_ms()).into());
            save(
                session_id,
                json!({"taskId": null, "taskTitle": null, "lastRemindedAt": null, "lastFinishedTask": finished}),
            );
        }
        return None;
    }
    if status != "in_progress" {
        return None;
    }
    // Someone else's task.
    if let Some(agent) = js::text(js::get(state, "agentId"))
        && task["assignedAgentId"] != plain_agent_id(agent)
    {
        return None;
    }
    // Legitimately waiting on a human answer.
    if task["openQuestions"].as_f64().is_some_and(|n| n > 0.0) {
        return None;
    }
    Some(task)
}

/// `{taskTitle: task.title}` plus the marker key; a task without a title keeps the stored one.
fn remember(session_id: &str, key: &str, value: Value, task: &Value) {
    let mut patch = Map::from_iter([(key.to_owned(), value)]);
    if let Some(title) = task.get("title") {
        patch.insert("taskTitle".to_owned(), title.clone());
    }
    save(session_id, patch.into());
}

fn task_name(task: &Value) -> String {
    format!(
        "#{} '{}'",
        template(task.get("id")),
        template(task.get("title"))
    )
}

/// Asks for the handoff when every subtask is done but the task is still open (once per task).
fn handoff_reason(
    session_id: &str,
    state: &Map<String, Value>,
    task: &Value,
    turn: Option<&Turn>,
    cwd: &str,
) -> String {
    let counts = &task["subtaskCounts"];
    let total = counts["total"].as_f64().unwrap_or_default();
    if total <= 0.0 || counts["done"] != counts["total"] {
        return String::new();
    }
    if state.get("handoffRemindedTaskId") == task.get("id") {
        return String::new();
    }
    remember(
        session_id,
        "handoffRemindedTaskId",
        task["id"].clone(),
        task,
    );
    format!(
        "AWM: all {} subtasks of task {} are done but the task is still in_progress. If it is finished, call \
         update_task status \"done\" with summary {{changed, files, remaining}} (and dodConfirmed for the \
         Definition-of-Done items you verified; status \"in_review\" instead of \"done\" when the project requires \
         review); otherwise add_subtasks for the remaining work. Then stop.{}{}{}",
        template(counts.get("total")),
        task_name(task),
        test_evidence(state, &template(task.get("id"))),
        uncommitted(turn),
        review_hint(state, task, cwd)
    )
}

/// The review gate sentence when the cached gates require the second-model review and the recorded one is not ok.
fn review_hint(state: &Map<String, Value>, task: &Value, cwd: &str) -> String {
    let gates = js::get(state, "gates");
    if gates["enabled"] != true || gates["review"]["enabled"] != true {
        return String::new();
    }
    let (sha, dirty) = match head_sha(cwd).and_then(|sha| Ok((sha, is_dirty(cwd)?))) {
        Ok((sha, dirty)) => (Some(sha), dirty),
        Err(_) => (None, false),
    };
    let result = review_gate_state(
        &gates["review"],
        &task["gateCheck"]["review"],
        open_review_subtasks(task),
        sha.as_deref(),
        dirty,
    );
    let status = template(result.get("state"));
    if status == "ok" {
        return String::new();
    }
    if let Some(problem) = js::text(&result["problem"]) {
        return format!(" Do not finish the task: {problem} (state: {status}).");
    }
    let on = if js::truthy(&result["model"]) {
        format!(" on model {}", template(result.get("model")))
    } else {
        String::new()
    };
    format!(
        " The project's review gate is on: run /awm:awm-review{on} first (state: {status}), fix the review: subtasks, \
         then write the handoff."
    )
}

/// The digest of this turn's transcript lines.
struct Turn {
    digest: Digest,
    cwd: String,
}

fn uncommitted(turn: Option<&Turn>) -> String {
    match turn {
        Some(t) if !t.digest.uncommitted_edits.is_empty() => format!(
            " Uncommitted edits this turn ({}): commit them or list them in remaining.",
            file_list(&t.digest.uncommitted_edits, &t.cwd)
        ),
        _ => String::new(),
    }
}

/// The task's in_progress subtask.
fn current_step(task: &Value) -> Option<&Value> {
    task["subtasks"]
        .as_array()?
        .iter()
        .find(|s| s["status"] == "in_progress")
}

/// The turn edited files but no subtask is in_progress and no TodoWrite ran (once per task).
fn no_step_reason(
    session_id: &str,
    state: &Map<String, Value>,
    task: &Value,
    turn: Option<&Turn>,
) -> String {
    let Some(turn) = turn.filter(|t| !t.digest.edits.is_empty() && t.digest.todo_writes == 0)
    else {
        return String::new();
    };
    if !task["subtasks"].is_array()
        || current_step(task).is_some()
        || state.get("noStepRemindedTaskId") == task.get("id")
    {
        return String::new();
    }
    remember(session_id, "noStepRemindedTaskId", task["id"].clone(), task);
    format!(
        "AWM: you edited files this turn ({}) on task {} but none of its subtasks is in_progress. Set the step you \
         are working on to in_progress with update_subtask (or add_subtasks if it is missing), then stop.",
        file_list(&turn.digest.edits, &turn.cwd),
        task_name(task)
    )
}

/// `Test evidence: ...` from test-result's dodEvidence.
fn test_evidence(state: &Map<String, Value>, task_id: &str) -> String {
    let evidence = &js::get(state, "dodEvidence")[task_id];
    let ids: Vec<String> = evidence["itemIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(js::text)
        .map(|id| format!("#{id}"))
        .collect();
    if ids.is_empty() {
        return String::new();
    }
    format!(
        " Test evidence: {} at {}; confirm {} in dodConfirmed.",
        template(evidence.get("summary")),
        template(evidence.get("at")),
        ids.join(", ")
    )
}

/// The quiet in_progress task (never with `stale_ms` 0).
fn stale_reason(
    session_id: &str,
    state: &Map<String, Value>,
    task: &Value,
    stale_ms: f64,
    turn: Option<&Turn>,
) -> String {
    if stale_ms <= 0.0 {
        return String::new();
    }
    // With a digest: only after real work (edits or commits) in a turn that made no AWM call.
    if let Some(Turn { digest: d, .. }) = turn
        && ((d.edits.is_empty() && d.bash_commits == 0) || !d.awm_calls.is_empty())
    {
        return String::new();
    }
    let now = js::now_ms();
    let row = task["activity"].as_array().and_then(|rows| {
        rows.iter().find(|a| {
            js::truthy(a) && !a["type"].as_str().is_some_and(|t| SERVER_ROWS.contains(&t))
        })
    });
    let last = row
        .map(|a| &a["createdAt"])
        .filter(|at| js::truthy(at))
        .unwrap_or(&task["updatedAt"]);
    let quiet_ms = age(last, now);
    if quiet_ms < stale_ms || age(js::get(state, "lastRemindedAt"), now) < REMIND_EVERY_MS as f64 {
        return String::new();
    }
    remember(session_id, "lastRemindedAt", js::to_iso(now).into(), task);
    let minutes = if quiet_ms.is_finite() {
        (quiet_ms / 60000.0).floor().to_string()
    } else {
        "?".to_owned()
    };
    let mut work = String::new();
    if let Some(t) = turn {
        if !t.digest.edits.is_empty() {
            work += &format!(" This turn edited {}.", file_list(&t.digest.edits, &t.cwd));
        }
        if t.digest.bash_commits > 0 {
            work += &format!(" This turn made {} commit(s).", t.digest.bash_commits);
        }
        if let Some(step) = current_step(task) {
            work += &format!(" Current step: '{}'.", template(step.get("title")));
        }
    }
    format!(
        "AWM: task {} is in_progress with no update for {minutes} min.{work} Call update_subtask / add_note with \
         current progress (and update_task status done + summary {{changed, files, remaining}} if finished; status \
         in_review instead of done when the project requires review), then stop.",
        task_name(task)
    )
}

/// The awm-update sentence when a task was finished and the versions drifted, once per distinct drift.
fn version_reason(session_id: &str, state: &Map<String, Value>, cwd: &str) -> String {
    if !js::truthy(js::get(state, "versionCheckDue")) {
        return String::new();
    }
    save(session_id, json!({"versionCheckDue": null}));
    let answer = api("GET", "/api/meta", Request::default());
    let meta = meta_from_settled(answer.as_ref().map_err(Error::status));
    let changes = version_changes(
        &plugin_version(&env::plugin_root()),
        &installed_plugin_version(cwd),
        &meta.unwrap_or_default(),
        js::get(state, "versionBaseline"),
        PROTOCOL_VERSION,
    );
    if changes.is_empty() {
        return String::new();
    }
    let key = changes.join("; ");
    if js::get(state, "versionNotifiedKey") == key.as_str() {
        return String::new();
    }
    save(session_id, json!({"versionNotifiedKey": key}));
    format!(
        "AWM: versions changed ({key}). Run the awm-update skill (/awm:awm-update): tell the user what changed and \
         what to do, and refresh how you use AWM. Then stop."
    )
}

/// The handoff request first, else the no-step reminder, else the quiet-task reminder.
fn task_reason(
    session_id: &str,
    state: &Map<String, Value>,
    stale_ms: f64,
    in_subagent: bool,
    turn: Option<&Turn>,
    cwd: &str,
) -> String {
    let Some(task) = current_task(session_id, state, in_subagent) else {
        return String::new();
    };
    let mut reason = handoff_reason(session_id, state, &task, turn, cwd);
    if reason.is_empty() {
        reason = no_step_reason(session_id, state, &task, turn);
    }
    if reason.is_empty() {
        reason = stale_reason(session_id, state, &task, stale_ms, turn);
    }
    reason
}

/// The work tree's top level for `cwd`, else `cwd`, without trailing separators.
fn work_tree_root(cwd: &str) -> String {
    let out = git_rev_parse(cwd);
    let top = out
        .split('\n')
        .map(js::trim)
        .filter(|l| !l.is_empty())
        .nth(1)
        .unwrap_or(cwd);
    top.replace('\\', "/").trim_end_matches('/').to_owned()
}

/// Only the files inside the work tree: relative paths count as inside.
fn repo_files(files: &mut Vec<String>, root: &str) {
    if root.is_empty() {
        return;
    }
    files.retain(|f| {
        let path = f.replace('\\', "/");
        let bytes = path.as_bytes();
        let drive = bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && &bytes[1..3] == b":/";
        if !path.starts_with('/') && !drive {
            return true;
        }
        path.strip_prefix(root)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    });
}

/// The digest of the main-session transcript lines since the last Stop; `None` in a subagent, without a transcript or
/// on a read error.
fn turn_digest(
    session_id: &str,
    state: &Map<String, Value>,
    input: &Value,
    cwd: &str,
) -> Option<Turn> {
    let path = input["transcript_path"]
        .as_str()
        .filter(|p| !p.is_empty())?;
    if js::truthy(&input["agent_id"]) {
        return None;
    }
    let same_file = js::get(state, "transcriptPath") == path;
    let offset = if same_file {
        js::get(state, "transcriptOffset").clone()
    } else {
        0.into()
    };
    let (lines, offset) = read_turn(path, &offset, TURN_MAX_BYTES)?;
    save_state(
        session_id,
        Map::from_iter([
            ("transcriptPath".to_owned(), path.into()),
            ("transcriptOffset".to_owned(), offset.into()),
        ]),
    )
    .ok()?;
    let mut d = digest(&lines);
    if !d.edits.is_empty() || !d.uncommitted_edits.is_empty() {
        let root = work_tree_root(cwd);
        repo_files(&mut d.edits, &root);
        repo_files(&mut d.uncommitted_edits, &root);
    }
    Some(Turn {
        digest: d,
        cwd: cwd.to_owned(),
    })
}

/// True when the server answers, judged by the heartbeat or else `GET /api/health`.
fn server_reachable(live: Liveness) -> bool {
    match live {
        Liveness::NoAgent => match api("GET", "/api/health", Request::default()) {
            Ok(_) => true,
            Err(err) => err.status().is_some(),
        },
        live => live != Liveness::Unreachable,
    }
}

/// Asks to file the open follow-ups of finished tasks as board tasks, once per task.
fn follow_up_reason(session_id: &str, state: &Map<String, Value>, live: Liveness) -> String {
    let empty = Map::new();
    let due = js::get(state, "followUpsDue").as_object().unwrap_or(&empty);
    let nudged = js::get(state, "followUpsNudged")
        .as_array()
        .cloned()
        .unwrap_or_default();
    let ids: Vec<&String> = due
        .keys()
        .filter(|id| !nudged.iter().any(|n| n == id.as_str()))
        .collect();
    if ids.is_empty() || !server_reachable(live) {
        return String::new();
    }
    let mut keep = nudged;
    keep.extend(ids.iter().map(|id| Value::from(id.as_str())));
    keep.drain(..keep.len().saturating_sub(NUDGED_KEEP));
    save(
        session_id,
        json!({"followUpsDue": null, "followUpsNudged": keep}),
    );
    let name = |id: &String| {
        let title = &due[id]["title"];
        let title = if js::truthy(title) {
            js::string(title)
        } else {
            String::new()
        };
        format!("#{id} '{}'", js::clip(&title, 80))
    };
    let follow_ups = |id: &String| {
        let v = &due[id]["followUps"];
        js::truthy(v).then(|| v.clone())
    };
    let titles: Vec<String> = ids
        .iter()
        .filter_map(|id| follow_ups(id))
        .flat_map(|v| match v {
            Value::Array(all) => all,
            one => vec![one],
        })
        .map(|t| format!("'{}'", js::clip(&js::string(&t), 80)))
        .collect();
    // Typed handoffs name their follow-ups; old-style ones only have the free-text `remaining`.
    let listed = if titles.is_empty() {
        String::new()
    } else {
        format!(" Follow-ups: {}.", titles.join(", "))
    };
    let source = if ids.iter().all(|id| follow_ups(id).is_some()) {
        "followUps"
    } else {
        "remaining"
    };
    let refs: Vec<String> = ids.iter().map(|id| format!("#{id}")).collect();
    let refs = refs.join(" / ");
    let which = if let [only] = ids[..] {
        format!(
            "Task {} was finished with open follow-ups in its handoff ({source}).",
            name(only)
        )
    } else {
        let names: Vec<String> = ids.iter().map(|id| name(id)).collect();
        format!(
            "Tasks {} were finished with open follow-ups in their handoffs ({source}).",
            names.join(", ")
        )
    };
    format!(
        "AWM: {which}{listed} Before stopping, put the ones that need work on the AWM board with ONE create_tasks \
         call: pass your agentId and assign: false (your project; unassigned and claimable), give each a short \
         description that references {refs}, a few subtasks, and blockedBy keys where order matters; skip items that \
         already have a task (list_tasks; max 25 compact items per page, limit + cursor = nextCursor) or need no \
         work, and tell the user which tasks you created (ids). Then stop."
    )
}

/// A human asked the agent to stop: releases its open tasks with a note and acknowledges with the released ids.
fn wind_down(state: &Map<String, Value>, control: &Value) -> Result<Vec<Value>, Error> {
    let agent_id = js::get(state, "agentId").as_str().unwrap_or_default();
    let encoded = js::encode_uri_component(agent_id);
    let request = |body: Option<Value>| Request {
        body,
        headers: headers_of(agent_id, ""),
        ..Request::default()
    };
    let mut project = js::get(state, "projectId").clone();
    if !js::truthy(&project) {
        let agent = api("GET", &format!("/api/agents/{encoded}"), request(None))?;
        project = agent["projectId"].clone();
    }
    let open = api(
        "GET",
        &format!(
            "/api/projects/{}/tasks?agent={encoded}&status=todo,in_progress,blocked",
            js::encode_uri_component(&js::string(&project))
        ),
        request(None),
    )?;
    let reason = if js::truthy(&control["stopReason"]) {
        format!(": {}", template(control.get("stopReason")))
    } else {
        String::new()
    };
    let note =
        format!("Stopped by a human on the board{reason}. Released by the AWM plugin's Stop hook.");
    let mut released = Vec::new();
    for task in open.as_array().into_iter().flatten() {
        let id = template(task.get("id"));
        let path = format!("/api/tasks/{}/release", js::encode_uri_component(&id));
        match api("POST", &path, request(Some(json!({ "note": note })))) {
            Ok(_) => released.push(task["id"].clone()),
            Err(err) => debug(format_args!("release {id} failed: {err}")),
        }
    }
    api(
        "POST",
        &format!("/api/agents/{encoded}/stop-ack"),
        request(Some(json!({ "releasedTaskIds": released }))),
    )?;
    Ok(released)
}

/// The state the task reminders read: in a subagent the task of its AWM-Delegate line, never the session's.
fn task_state(session_id: &str, state: &Map<String, Value>, input: &Value) -> Map<String, Value> {
    let mut next = state.clone();
    if !js::truthy(&input["agent_id"]) {
        return next;
    }
    let sub = load_subagent(session_id, text_of(input, "agent_id"))
        .filter(|sub| js::truthy(js::get(sub, "taskId")));
    let Some(sub) = sub else {
        next.insert("taskId".to_owned(), Value::Null);
        return next;
    };
    next.insert("taskId".to_owned(), sub["taskId"].clone());
    if js::truthy(js::get(&sub, "title")) {
        next.insert("taskTitle".to_owned(), sub["title"].clone());
    }
    let agent = js::text(js::get(&sub, "agentId")).map(str::to_owned);
    next.insert("agentId".to_owned(), agent.into());
    next
}

pub fn run() -> ExitCode {
    hook::run("stop-reminder", |input| {
        let session_id = text_of(input, "session_id");
        let state = load_state(session_id);
        let agent_id = js::get(&state, "agentId").as_str().unwrap_or_default();
        let in_subagent = js::truthy(&input["agent_id"]);
        let tracing = !session_id.is_empty() && js::get(&state, "toolTrace") == &Value::Bool(true);
        // The turn ended: send the calls still buffered and end the running ones, next to the heartbeat that keeps the
        // agent live.
        let live = std::thread::scope(|scope| {
            if tracing {
                scope.spawn(|| flush_all(session_id));
                // A subagent's Stop event does not end the main agent's calls.
                if !agent_id.is_empty() && !in_subagent {
                    scope.spawn(|| clear_running(session_id, agent_id));
                }
            }
            agent_liveness(agent_id)
        });
        let control = if agent_id.is_empty() {
            None
        } else {
            heartbeat_control(agent_id)
        };
        if let Some(control) = &control
            && !session_id.is_empty()
        {
            remember_control(session_id, agent_id, control.as_ref(), js::now_ms())?;
        }
        if let Some(Some(control)) = &control {
            if control["stopRequested"] == true && !in_subagent {
                let released = wind_down(&state, control)?;
                if state.get("taskId").is_some_and(|id| released.contains(id)) {
                    save(
                        session_id,
                        json!({"taskId": null, "taskTitle": null, "lastRemindedAt": null}),
                    );
                }
                let after = (control["paused"] == true).then(|| {
                    let mut control = control.clone();
                    control["stopRequested"] = false.into();
                    control["stopReason"] = Value::Null;
                    control
                });
                remember_control(session_id, agent_id, after.as_ref(), js::now_ms())?;
                return Ok(()); // never block a stop
            }
            if control["paused"] == true {
                return Ok(()); // no reminders, the agent may idle
            }
        }
        // Already continuing because of a Stop hook: never loop.
        if input["stop_hook_active"] == true || session_id.is_empty() {
            return Ok(());
        }
        prune_locks(js::now_ms());
        let cwd = super::cwd_of(input);
        let settings = load_settings(&cwd);
        // Switched off in .claude/awm.json (the heartbeat above still ran).
        if !js::truthy(&js::get(&settings.settings, "hooks")["stopReminder"]) {
            return Ok(());
        }
        let stale_ms = js::get(&settings.settings, "staleReminderMin")
            .as_f64()
            .map_or(STALE_MS, |min| min * 60000.0);

        let turn = turn_digest(session_id, &state, input, &cwd);
        let mut reasons = vec![
            task_reason(
                session_id,
                &task_state(session_id, &state, input),
                stale_ms,
                in_subagent,
                turn.as_ref(),
                &cwd,
            ),
            follow_up_reason(session_id, &state, live),
        ];
        // A worker run is unattended: no /awm:awm-update nudge.
        if env::var("AWM_WORKER_RUN").is_empty() {
            reasons.push(version_reason(session_id, &state, &cwd));
        }
        reasons.push(inbox_reason(session_id, &state, &cwd));
        if !in_subagent {
            reasons.push(undelivered_answers(session_id, &state)?);
        }
        reasons.retain(|r| !r.is_empty());
        if !reasons.is_empty() {
            hook::emit(&json!({"decision": "block", "reason": reasons.join(" ")}));
        }
        Ok(())
    })
}
