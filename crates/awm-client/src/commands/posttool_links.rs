//! `posttool-links.mjs` (PostToolUse / PostToolUseFailure on Bash / PowerShell): links the commit, the created PR and
//! the merged PR of a shell command to an AWM task. Best effort; an unreachable server: the writes are queued.

use std::process::{Command, ExitCode};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use regex_lite::Regex;
use serde_json::{Map, Value, json};

use crate::api::{Error, Request, api};
use crate::env::{self, debug};
use crate::git_command::{
    MergeTarget, commit_marker, commit_sha_from, gh_pr_merge_targets, is_gh_pr_create,
    is_gh_pr_merge, is_git_commit, pr_number_from, pr_url_from,
};
use crate::identity::{git_within, run_within};
use crate::outbox::{Outcome, send_or_queue};
use crate::settings::hook_enabled;
use crate::state::load_state;
use crate::subagent::{Actor, session_actor, text_of};
use crate::task_key::find_task_keys;
use crate::text::output_text;
use crate::{hook, js};

// Per-call / per-entry caps of AddLinksInput (LINK_LIMITS in @awm/shared; keep in sync).
const MAX_FILES: usize = 100;
const MAX_PATH: usize = 500;
const MAX_SUBJECT: usize = 300;
const MAX_AUTHOR: usize = 200;
const GIT_TIMEOUT: Duration = Duration::from_millis(3000);
// gh 3 s + links 3 s + note 3 s stay inside the hook's 15 s timeout (hooks.json).
const GH_TIMEOUT: Duration = Duration::from_millis(3000);
/// A further merge of the same command is recorded only when it still fits (see `GH_TIMEOUT`).
const MORE_MERGES_WITHIN: Duration = Duration::from_secs(5);
const LOOKUP_TIMEOUT_MS: u64 = 2000;
/// Candidates checked against the board when there is a current task to override.
const MAX_LOOKUPS: usize = 3;

struct Commit {
    sha: String,
    subject: String,
    author: String,
    committed_at: String,
    message: String,
    files: Vec<String>,
}

fn is_hex_sha(sha: &str) -> bool {
    sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The commit `sha`, `None` when git fails (not a repo, other repo, timeout).
fn git_commit(sha: &str, cwd: &str) -> Option<Commit> {
    let args = [
        "-c",
        "core.quotepath=off",
        "show",
        "--no-color",
        "--name-only",
        "--format=%H%x1f%s%x1f%an%x1f%aI%x1f%B%x1e",
        sha,
        "--",
    ];
    let Some(out) = git_within(cwd, &args, GIT_TIMEOUT) else {
        debug(format_args!("git show {sha} failed"));
        return None;
    };
    let mut parts = out.split('\x1e');
    let head = parts.next().unwrap_or_default();
    let rest = parts.next().unwrap_or_default();
    let mut fields = head.splitn(5, '\x1f');
    let mut field = || fields.next().unwrap_or_default();
    let full = js::trim(field()).to_owned();
    let (subject, author, committed_at, message) = (field(), field(), field(), field());
    if !is_hex_sha(&full) || full.bytes().any(|b| b.is_ascii_uppercase()) {
        return None;
    }
    let mut files: Vec<String> = Vec::new();
    for file in rest.split('\n').map(js::trim) {
        if files.len() == MAX_FILES {
            break;
        }
        if !file.is_empty() && js::len(file) <= MAX_PATH && !files.iter().any(|f| f == file) {
            files.push(file.to_owned());
        }
    }
    Some(Commit {
        sha: full,
        subject: js::trim(subject).to_owned(),
        author: js::trim(author).to_owned(),
        committed_at: js::trim(committed_at).to_owned(),
        message: message.to_owned(),
        files,
    })
}

/// The `commitMeta` entry of a commit (empty fields omitted); `None` with nothing beyond the SHA.
fn commit_meta(commit: Option<&Commit>) -> Option<Value> {
    let commit = commit?;
    let mut meta = Map::from_iter([("sha".to_owned(), commit.sha.clone().into())]);
    let fields = [
        ("subject", js::slice(&commit.subject, MAX_SUBJECT)),
        ("author", js::slice(&commit.author, MAX_AUTHOR)),
        ("committedAt", commit.committed_at.clone()),
    ];
    for (key, value) in fields {
        if !value.is_empty() {
            meta.insert(key.to_owned(), value.into());
        }
    }
    (meta.len() > 1).then(|| meta.into())
}

/// `gh pr view [<arg>] [--repo <repo>] --json <fields>`, `None` when gh fails. `AWM_GH_BIN` overrides the executable
/// (a `.mjs` / `.js` path runs with node; used by the tests).
fn gh_pr_view(arg: &str, repo: &str, cwd: &str, fields: &str) -> Option<Value> {
    // `owner/repo` or `host/owner/repo`, the only `--repo` values passed on to gh.
    static REPO: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[0-9A-Za-z_.-]+(/[0-9A-Za-z_.-]+){1,2}$").expect("regex"));
    static SCRIPT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\.[cm]?js$").expect("regex"));
    let mut bin = env::var("AWM_GH_BIN");
    if bin.is_empty() {
        bin = "gh".to_owned();
    }
    let mut command = if SCRIPT.is_match(&bin) {
        let mut node = Command::new("node");
        node.arg(&bin);
        node
    } else {
        Command::new(&bin)
    };
    command.args(["pr", "view"]);
    if !arg.is_empty() {
        command.arg(arg);
    }
    if REPO.is_match(repo) {
        command.arg(format!("--repo={repo}"));
    }
    command.args(["--json", fields]).current_dir(cwd);
    let pr = run_within(command, GH_TIMEOUT)
        .and_then(|out| js::parse(&out))
        .filter(|pr| pr.is_object() || pr.is_array());
    if pr.is_none() {
        debug("gh pr view failed");
    }
    pr
}

/// The current git branch of `cwd`, or `''`.
fn current_branch(cwd: &str) -> String {
    git_within(cwd, &["rev-parse", "--abbrev-ref", "HEAD"], GIT_TIMEOUT)
        .map(|o| js::trim(&o).to_owned())
        .unwrap_or_default()
}

/// The value of the first `long` / `short` flag in a `gh pr create` command (quoted or not).
fn gh_flag(command: &str, long: &str, short: &str) -> String {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        crate::git_command::re(
            r#"(?:^|\s)(--title|-t|--head|-H)(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))"#,
        )
    });
    RE.captures_iter(command)
        .find(|c| &c[1] == long || &c[1] == short)
        .and_then(|c| c.get(2).or_else(|| c.get(3)).or_else(|| c.get(4)))
        .map(|m| m.as_str().to_owned())
        .unwrap_or_default()
}

/// A task named by a PR.
struct Candidate {
    reference: String,
    matched_in: &'static str,
    is_key: bool,
}

/// A token that may be a task id (12 characters, not a plain word); the board confirms it.
fn is_task_id(s: &str) -> bool {
    s.len() == 12
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && (s.bytes().skip(1).any(|b| b.is_ascii_uppercase())
            || s.bytes().any(|b| b.is_ascii_digit() || b == b'_'))
}

/// A second branch of the same task is `<taskId>-2`.
fn without_suffix(part: &str) -> &str {
    let bytes = part.as_bytes();
    let numbered = (14..=15).contains(&bytes.len())
        && bytes[..12]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
        && bytes[12] == b'-'
        && bytes[13..].iter().all(u8::is_ascii_digit);
    if numbered { &part[..12] } else { part }
}

/// Task keys and ids named by a PR's head branch, then by its title.
fn ref_candidates(branch: &str, title: &str) -> Vec<Candidate> {
    let mut out = Vec::new();
    let branch_parts: Vec<&str> = branch.split(['/', ':']).collect();
    let title_parts: Vec<&str> = title
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
        .collect();
    for (text, matched_in, parts) in [
        (branch, "branch", branch_parts),
        (title, "title", title_parts),
    ] {
        for reference in find_task_keys(text) {
            out.push(Candidate {
                reference,
                matched_in,
                is_key: true,
            });
        }
        for part in parts {
            let reference = without_suffix(part);
            if is_task_id(reference) {
                out.push(Candidate {
                    reference: reference.to_owned(),
                    matched_in,
                    is_key: false,
                });
            }
        }
    }
    out
}

/// The board's task for an id or key, `None` when unknown or the server is unreachable.
fn find_task(reference: &str) -> Option<Value> {
    let path = format!("/api/tasks/{}", js::encode_uri_component(reference));
    let request = Request {
        timeout_ms: LOOKUP_TIMEOUT_MS,
        ..Request::default()
    };
    api("GET", &path, request)
        .map_err(|err| debug(format_args!("task lookup {reference} failed: {err}")))
        .ok()
        .filter(js::truthy)
}

/// "task #id" for an id, "task AWM-12" for a key.
fn task_label(reference: &str) -> String {
    static KEY: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]{0,8}$").expect("regex"));
    if KEY.is_match(reference) {
        format!("task {reference}")
    } else {
        format!("task #{reference}")
    }
}

/// The task of a PR.
#[derive(Default)]
struct PrTask {
    task_id: String,
    pr_source: Option<Value>,
    /// Set when the branch or title overrides the current task.
    why: String,
}

impl PrTask {
    fn of(task_id: &str) -> Self {
        PrTask {
            task_id: task_id.to_owned(),
            ..PrTask::default()
        }
    }
}

fn pr_source(key: &str, matched_in: &str) -> Value {
    json!({"source": "plugin", "matchedKey": key, "matchedIn": matched_in})
}

/// Task reference of a `[AWM-12]` / `[awm:<id>]` marker; a source only for a key marker.
fn marker_ref(text: &str) -> PrTask {
    let reference = commit_marker(text);
    let mut marker = PrTask::of(&reference);
    if !reference.is_empty() && !text.contains(&format!("[awm:{reference}]")) {
        marker.pr_source = Some(pr_source(&reference.to_uppercase(), "marker"));
    }
    marker
}

/// The command's marker, else a task named by the branch or title, else the current task. A candidate overrides the
/// current task only when the board knows it (`fix/utf-8` is no task).
fn pr_task(marker: PrTask, actor: &Actor, candidates: &[Candidate]) -> PrTask {
    if !marker.task_id.is_empty() {
        return marker;
    }
    let current = actor.task_id.as_deref().unwrap_or_default();
    let matched = |c: &Candidate, task: Option<&Value>| {
        let key = if c.is_key {
            c.reference.clone()
        } else {
            task.and_then(|t| js::text(&t["key"]))
                .unwrap_or_default()
                .to_owned()
        };
        let place = if c.matched_in == "branch" {
            "branch name"
        } else {
            "title"
        };
        let why = if current.is_empty() {
            String::new()
        } else {
            format!(
                " {} is in the PR's {place}, so it is not linked to your current {}.",
                c.reference,
                task_label(current)
            )
        };
        PrTask {
            task_id: c.reference.clone(),
            pr_source: (!key.is_empty()).then(|| pr_source(&key, c.matched_in)),
            why,
        }
    };
    if current.is_empty() {
        for c in candidates {
            // A key is sent unverified: an unknown one answers 404, and an unreachable server queues it.
            if c.is_key {
                return matched(c, None);
            }
            if let Some(task) = find_task(&c.reference) {
                return matched(c, Some(&task));
            }
        }
        return PrTask::default();
    }
    if candidates.iter().any(|c| c.reference == current) {
        return PrTask::of(current);
    }
    let checked = &candidates[..candidates.len().min(MAX_LOOKUPS)];
    let tasks: Vec<Option<Value>> = std::thread::scope(|scope| {
        let lookups: Vec<_> = checked
            .iter()
            .map(|c| scope.spawn(|| find_task(&c.reference)))
            .collect();
        lookups
            .into_iter()
            .map(|l| l.join().unwrap_or_default())
            .collect()
    });
    if tasks
        .iter()
        .flatten()
        .any(|t| t["id"] == current || t["key"] == current)
    {
        return PrTask::of(current);
    }
    match checked.iter().zip(&tasks).find(|(_, t)| t.is_some()) {
        Some((c, task)) => matched(c, task.as_ref()),
        None => PrTask::of(current),
    }
}

fn failed_command(input: &Value) -> bool {
    input["hook_event_name"] == "PostToolUseFailure"
}

/// stdout (PostToolUse), or the `error` text of a failed command.
fn main_output(input: &Value) -> String {
    if failed_command(input) {
        return text_of(input, "error").to_owned();
    }
    output_text(&input["tool_response"])
}

/// stdout, then stderr (gh prints its status lines to stderr); `error` on failure.
fn all_output(input: &Value) -> String {
    if failed_command(input) {
        return main_output(input);
    }
    let response = &input["tool_response"];
    let stderr = response["stderr"].as_str().unwrap_or_default();
    [output_text(response), stderr.to_owned()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// The context line for a queued write. `behind`: the server answers, the write waits behind earlier queued ones.
fn queued_text(what: &str, behind: bool) -> String {
    if behind {
        format!("AWM: {what} queued behind earlier writes.")
    } else {
        format!("AWM: server unreachable; {what} queued and will be sent when the board is back.")
    }
}

/// One hook invocation.
struct Hook<'a> {
    input: &'a Value,
    command: &'a str,
    actor: Actor,
    cwd: String,
}

impl Hook<'_> {
    fn send(&self, path: &str, body: Value) -> Result<Outcome, Error> {
        send_or_queue(
            "POST",
            path,
            body,
            self.actor.agent_id.as_deref().unwrap_or_default(),
            text_of(self.input, "session_id"),
        )
    }

    /// Links the commit of a `git commit`; the context line or `''`.
    fn link_commit(&self) -> Result<String, Error> {
        let short = commit_sha_from(&main_output(self.input));
        if short.is_empty() {
            return Ok(String::new()); // nothing committed (or -q / failed)
        }
        let commit = git_commit(&short, &self.cwd);
        let current = self.actor.task_id.as_deref().unwrap_or_default();
        let mut task_id = commit_marker(commit.as_ref().map_or("", |c| c.message.as_str()));
        if task_id.is_empty() {
            task_id = commit_marker(self.command);
        }
        if task_id.is_empty() {
            task_id = current.to_owned();
        }
        // Without a marker and a session task: the first task key of the branch.
        if task_id.is_empty() && hook_enabled(&self.cwd, "keyLinks") {
            task_id = find_task_keys(&current_branch(&self.cwd))
                .into_iter()
                .next()
                .unwrap_or_default();
        }
        if task_id.is_empty() {
            return Ok(String::new());
        }
        // The subagent's subtask only when the commit goes to its task.
        let subtask = self
            .actor
            .subtask_id
            .as_deref()
            .filter(|s| !s.is_empty() && task_id == current);

        let sha = commit.as_ref().map_or(short.as_str(), |c| &c.sha);
        let files: &[String] = commit.as_ref().map_or(&[], |c| &c.files);
        let path = format!("/api/tasks/{}/links", js::encode_uri_component(&task_id));
        let body = |files: &[String], meta: Option<&Value>| {
            let mut body = Map::new();
            if let Some(subtask) = subtask {
                body.insert("subtaskId".to_owned(), subtask.into());
            }
            body.insert("commits".to_owned(), json!([sha]));
            if !files.is_empty() {
                body.insert("files".to_owned(), json!(files));
            }
            if let Some(meta) = meta {
                body.insert("commitMeta".to_owned(), json!([meta]));
            }
            Value::Object(body)
        };
        let meta = commit_meta(commit.as_ref());
        let mut linked_files = files.len();
        let sent = match self.send(&path, body(files, meta.as_ref())) {
            // A file path or metadata the server rejects must not lose the commit link: retry with the SHA only.
            Err(err) if err.status() == Some(400) && (!files.is_empty() || meta.is_some()) => {
                linked_files = 0;
                self.send(&path, body(&[], None))?
            }
            sent => sent?,
        };
        let short = js::slice(sha, 7);
        if let Outcome::Queued(reason) = sent {
            return Ok(queued_text(
                &format!("commit {short} link"),
                reason == "behind",
            ));
        }
        let files = if linked_files > 0 {
            format!(" and {linked_files} file(s)")
        } else {
            String::new()
        };
        let of = subtask.map_or(String::new(), |s| format!("subtask #{s} of "));
        Ok(format!(
            "AWM: linked commit {short}{files} to {of}{} (no add_links needed for it).",
            task_label(&task_id)
        ))
    }

    /// Links the PR printed by `gh pr create` to the task (task-level).
    fn link_created_pr(&self) -> Result<String, Error> {
        let mut url = pr_url_from(&main_output(self.input));
        if url.is_empty() {
            url = pr_url_from(&all_output(self.input));
        }
        if url.is_empty() {
            return Ok(String::new());
        }
        let marker = marker_ref(self.command);
        let mut candidates = Vec::new();
        if marker.task_id.is_empty() && hook_enabled(&self.cwd, "keyLinks") {
            // gh knows the real head branch and title; without it, the flags and the cwd.
            let view = gh_pr_view(&url, "", &self.cwd, "headRefName,title").unwrap_or_default();
            let mut head = js::text(&view["headRefName"])
                .unwrap_or_default()
                .to_owned();
            if head.is_empty() {
                head = gh_flag(self.command, "--head", "-H");
            }
            if head.is_empty() {
                head = current_branch(&self.cwd);
            }
            let title = match js::text(&view["title"]) {
                Some(title) => title.to_owned(),
                None => gh_flag(self.command, "--title", "-t"),
            };
            candidates = ref_candidates(&head, &title);
        }
        let task = pr_task(marker, &self.actor, &candidates);
        if task.task_id.is_empty() {
            return Ok(String::new());
        }
        let n = pr_number_from(&url);
        let mut body = json!({ "prs": [url] });
        if let Some(source) = task.pr_source {
            body["prSource"] = source;
        }
        let path = format!(
            "/api/tasks/{}/links",
            js::encode_uri_component(&task.task_id)
        );
        if let Outcome::Queued(reason) = self.send(&path, body)? {
            let queued = queued_text(&format!("PR #{n} link"), reason == "behind");
            return Ok(format!("{queued}{}", task.why));
        }
        Ok(format!(
            "AWM: linked PR #{n} to {}.{}",
            task_label(&task.task_id),
            task.why
        ))
    }

    /// Every `gh pr merge` of the command; one failed merge must not hide the others.
    fn record_merged_prs(&self) -> Result<String, Error> {
        let started = Instant::now();
        let mut targets = gh_pr_merge_targets(self.command);
        targets.dedup();
        let single = targets.len() == 1;
        let mut lines = Vec::new();
        for (i, target) in targets.iter().enumerate().filter(|(_, t)| !t.auto) {
            if i > 0 && started.elapsed() > MORE_MERGES_WITHIN {
                debug("posttool-links: no time left for the other merges");
                break;
            }
            match self.record_merged_pr(target, single) {
                Ok(line) if !line.is_empty() => lines.push(line),
                Ok(_) => {}
                Err(err) => debug(format_args!("posttool-links recordMergedPr failed: {err}")),
            }
        }
        Ok(lines.join("\n"))
    }

    /// After a `gh pr merge` (not `--auto`): only a PR `gh pr view` calls MERGED is linked and noted; when gh fails, a
    /// merge line in the output of a `single` merge still gives the note.
    fn record_merged_pr(&self, target: &MergeTarget, single: bool) -> Result<String, Error> {
        let marker = marker_ref(self.command);
        let key_links = hook_enabled(&self.cwd, "keyLinks");
        let has_current = self.actor.task_id.as_deref().is_some_and(|t| !t.is_empty());
        if marker.task_id.is_empty() && !has_current && !key_links {
            return Ok(String::new());
        }
        static MERGED: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"(?i)merged pull request").expect("regex"));
        let output = all_output(self.input);
        let output_number = if single && MERGED.is_match(&output) {
            pr_number_from(&output)
        } else {
            String::new()
        };
        // No argument: the number from the output, else the current branch's PR.
        let arg = if target.arg.is_empty() {
            &output_number
        } else {
            &target.arg
        };
        let fields = "number,url,state,mergeCommit,headRefName,title";
        let view = gh_pr_view(arg, &target.repo, &self.cwd, fields);
        let merged = match &view {
            Some(view) => view["state"] == "MERGED",
            None => !output_number.is_empty(),
        };
        if !merged {
            return Ok(String::new());
        }
        let view = view.unwrap_or_default();

        let mut candidates = Vec::new();
        if marker.task_id.is_empty() && key_links {
            // The current branch says something about this PR only without its head from gh, and not for a named PR.
            let local = if target.arg.is_empty() || !has_current {
                current_branch(&self.cwd)
            } else {
                String::new()
            };
            let head = js::text(&view["headRefName"]).unwrap_or(&local);
            candidates = ref_candidates(head, view["title"].as_str().unwrap_or_default());
        }
        let task = pr_task(marker, &self.actor, &candidates);
        if task.task_id.is_empty() {
            return Ok(String::new());
        }

        let n =
            js::integer(&view["number"]).map_or_else(|| output_number.clone(), |n| n.to_string());
        let mut url = view["url"].as_str().map(pr_url_from).unwrap_or_default();
        if url.is_empty() {
            url = pr_url_from(&target.arg);
        }
        let oid = view["mergeCommit"]["oid"].as_str().unwrap_or_default();
        let sha = if is_hex_sha(oid) {
            oid.to_ascii_lowercase()
        } else {
            String::new()
        };
        let label = if n.is_empty() {
            "PR".to_owned()
        } else {
            format!("PR #{n}")
        };
        let label_on = task_label(&task.task_id);
        let why = &task.why;

        let base = format!("/api/tasks/{}", js::encode_uri_component(&task.task_id));
        let meta = if sha.is_empty() {
            None
        } else {
            commit_meta(git_commit(&sha, &self.cwd).as_ref())
        };
        let mut links = Map::new();
        if !url.is_empty() {
            links.insert("prs".to_owned(), json!([url]));
        }
        if !sha.is_empty() {
            links.insert("commits".to_owned(), json!([sha]));
        }
        if let Some(meta) = meta.filter(|m| m["sha"] == sha.as_str()) {
            links.insert("commitMeta".to_owned(), json!([meta]));
        }
        if !url.is_empty()
            && let Some(source) = &task.pr_source
        {
            links.insert("prSource".to_owned(), source.clone());
        }
        // Reasons of the queued writes: all 'behind' -> "queued behind earlier writes".
        let mut queued: Vec<&str> = Vec::new();
        let mut linked = Value::Null;
        if !url.is_empty() || !sha.is_empty() {
            match self.send(&format!("{base}/links"), links.into()) {
                Ok(Outcome::Sent(result)) => linked = result,
                Ok(Outcome::Queued(reason)) => queued.push(reason),
                // A rejected link (409 cap, 400 on an older server) must not lose the merge note.
                Err(err) if err.status().is_some() => {
                    debug(format_args!("posttool-links: merge links rejected: {err}"));
                }
                Err(err) => return Err(err),
            }
        }
        // Already noted (a re-run on a merged PR): the links are idempotent, the note is not.
        let noted = format!("Merged {label}");
        let has_note = linked["noteEntries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|e| e["body"].as_str())
            .any(|body| body == noted || body.starts_with(&format!("{noted} (")));
        if !n.is_empty() && has_note {
            return Ok(format!(
                "AWM: {label} was already recorded as merged on {label_on}.{why}"
            ));
        }
        let short = js::slice(&sha, 7);
        let note = if sha.is_empty() {
            noted
        } else {
            format!("{noted} ({short})")
        };
        if let Outcome::Queued(reason) =
            self.send(&format!("{base}/notes"), json!({ "text": note }))?
        {
            queued.push(reason);
        }
        if !queued.is_empty() {
            let behind = queued.iter().all(|r| *r == "behind");
            let text = queued_text(&format!("the merge of {label}"), behind);
            return Ok(format!("{text}{why}"));
        }
        Ok(if sha.is_empty() {
            format!("AWM: noted the merge of {label} on {label_on}.{why}")
        } else {
            format!("AWM: linked merged {label} and its merge commit {short} to {label_on}.{why}")
        })
    }
}

pub fn run() -> ExitCode {
    hook::run("posttool-links", |input| {
        let cwd = super::cwd_of(input);
        // Repo setting hooks.commitLinks: false turns off the whole hook.
        if !hook_enabled(&cwd, "commitLinks") {
            return Ok(());
        }
        let session_id = text_of(input, "session_id");
        let Some(command) = input["tool_input"]["command"].as_str() else {
            return Ok(());
        };
        if session_id.is_empty() {
            return Ok(());
        }
        // A failed command: only what may have happened before the failure.
        type Step = fn(&Hook<'_>) -> Result<String, Error>;
        let steps: Vec<(&str, Step)> = [
            (
                is_git_commit(command),
                "linkCommit",
                (|h| h.link_commit()) as Step,
            ),
            (
                !failed_command(input) && is_gh_pr_create(command),
                "linkCreatedPr",
                |h| h.link_created_pr(),
            ),
            (is_gh_pr_merge(command), "recordMergedPr", |h| {
                h.record_merged_prs()
            }),
        ]
        .into_iter()
        .filter(|(wanted, ..)| *wanted)
        .map(|(_, name, step)| (name, step))
        .collect();
        if steps.is_empty() {
            return Ok(());
        }
        let hook = Hook {
            input,
            command,
            actor: session_actor(input, &load_state(session_id)),
            cwd,
        };
        let mut lines = Vec::new();
        for (name, step) in steps {
            // One failed step (404 task, 400) must not hide the others.
            match step(&hook) {
                Ok(line) if !line.is_empty() => lines.push(line),
                Ok(_) => {}
                Err(err) => debug(format_args!("posttool-links {name} failed: {err}")),
            }
        }
        if lines.is_empty() {
            return Ok(());
        }
        let event = if failed_command(input) {
            "PostToolUseFailure"
        } else {
            "PostToolUse"
        };
        hook::emit(&json!({"hookSpecificOutput": {
            "hookEventName": event,
            "additionalContext": lines.join("\n"),
        }}));
        Ok(())
    })
}
