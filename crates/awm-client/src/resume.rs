//! `awm-resume` (`plugin/scripts/lib/resume.mjs`): which files to open, the next step, the newest task of the session
//! state, the Markdown digest and the recovery report. Pure but for `latest_session_task` and `inspect_worktrees`.

use serde_json::{Map, Value, json};

use crate::delegate::{interp, items};
use crate::gates::git_within;
use crate::quote::quote_block;
use crate::review::copy;
use crate::{env, js};

pub const FILES: usize = 15;
pub const FILES_LISTED: usize = 50;
/// Commits shown in the digest.
pub const COMMITS: usize = 10;
pub const COMMIT_LINES: usize = 40;
pub const TASK_NOTES: usize = 2000;
pub const NOTE_ENTRIES: usize = 10;
pub const NOTE_ENTRY: usize = 600;
pub const SUBTASK_NOTE: usize = 400;

/// Files bigger than this are not opened.
const MAX_FILE_BYTES: u64 = 256 * 1024;
const BINARY_EXT: [&str; 17] = [
    "png", "jpg", "jpeg", "gif", "ico", "webp", "pdf", "zip", "gz", "tgz", "woff", "woff2", "ttf",
    "exe", "dll", "db", "sqlite",
];
const LOCK_NAMES: [&str; 2] = ["pnpm-lock.yaml", "package-lock.json"];

/// A worktree counts as dirty from this many changed files, on any branch.
pub const DIRTY_THRESHOLD: i64 = 20;
/// At most this many worktrees are inspected.
pub const MAX_WORKTREES: usize = 8;

/// Board text put inside a line of the digest: no line break of any kind is left to start a new line.
fn one_line(v: &Value) -> String {
    js::flat(&js::string(v).replace('\u{85}', " "))
}

/// A path or a name as it is (spaces kept), without the characters that would start a new line.
fn no_breaks(v: &Value) -> String {
    let breaks = |c: char| c.is_control() || c == '\u{2028}' || c == '\u{2029}';
    js::string(v).replace(breaks, " ")
}

/// Stored text of several lines, as a quote under the list item that names it.
fn quoted_under(text: &str) -> String {
    format!("  {}", quote_block(text).replace('\n', "\n  "))
}

/// A string that is more than whitespace.
fn has_text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !js::trim(s).is_empty())
}

fn live_subtasks(task: &Value) -> impl Iterator<Item = &Value> {
    items(&task["subtasks"])
        .iter()
        .filter(|s| js::truthy(s) && !js::truthy(&s["deletedAt"]))
}

fn normalize_file(p: &str) -> String {
    let s = js::trim(p).replace('\\', "/");
    let mut rest = s.as_str();
    while let Some(r) = rest.strip_prefix("./") {
        rest = r;
    }
    rest.to_owned()
}

/// Absolute, leaving the repository, or with a `:` (drive letter, NTFS stream).
fn outside_repo(p: &str) -> bool {
    p.starts_with('/') || p.contains(':') || p.split('/').any(|s| s == "..")
}

fn skipped_by_name(p: &str) -> bool {
    let base = p[p.rfind('/').map_or(0, |i| i + 1)..].to_lowercase();
    if LOCK_NAMES.contains(&base.as_str()) || base.ends_with(".lock") {
        return true;
    }
    base.rfind('.')
        .is_some_and(|dot| dot > 0 && BINARY_EXT.contains(&&base[dot + 1..]))
}

/// `{open, rest}`: the files to read. `size` answers `None` for a path that is not a file of the repository.
pub fn pick_files_to_open(
    task: &Value,
    size: impl Fn(&str) -> Option<u64>,
    limit: Option<usize>,
) -> Value {
    let limit = limit.unwrap_or(FILES);
    let of = |doing: bool| {
        live_subtasks(task)
            .filter(move |s| (s["status"] == "in_progress") == doing)
            .flat_map(|s| items(&s["files"]))
    };
    let candidates = of(true)
        .chain(items(&task["summary"]["files"]))
        .chain(items(&task["files"]))
        .chain(of(false));
    let mut seen = std::collections::HashSet::new();
    let mut usable = Vec::new();
    for raw in candidates.filter_map(Value::as_str) {
        let p = normalize_file(raw);
        // `Src/A.ts` and `src/a.ts` are one file; the first spelling wins.
        if p.is_empty() || !seen.insert(p.to_lowercase()) {
            continue;
        }
        if outside_repo(&p) || skipped_by_name(&p) {
            continue;
        }
        if size(&p).is_some_and(|s| s <= MAX_FILE_BYTES) {
            usable.push(p);
        }
    }
    let open = usable.len().min(limit);
    let rest = usable.len().min(limit + FILES_LISTED);
    json!({ "open": &usable[..open], "rest": &usable[open..rest] })
}

/// The first in_progress subtask, else the first todo, else `Null`.
pub fn next_step(subtasks: &Value) -> Value {
    let find = |status: &str| {
        items(subtasks)
            .iter()
            .filter(|s| js::truthy(s) && !js::truthy(&s["deletedAt"]))
            .find(|s| s["status"] == status)
    };
    find("in_progress")
        .or_else(|| find("todo"))
        .cloned()
        .unwrap_or_default()
}

/// The newest session with a task of this project: `{taskId, taskTitle, updatedAt, agentName}`, else `None`.
pub fn latest_session_task(dir: &str, project_name: &str) -> Option<Value> {
    let mut names: Vec<_> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(|e| Some(e.ok()?.file_name()))
        .collect();
    // As readdirSync, which decides between equal times.
    names.sort();
    let wanted = project_name.to_lowercase();
    let mut best: Option<(i64, Value)> = None;
    for name in names {
        let name = name.to_string_lossy();
        if !name.ends_with(".json") {
            continue;
        }
        let Some(s) = env::read_text(&js::join(&[dir, &name])).and_then(|t| js::parse(&t)) else {
            continue;
        };
        if js::text(&s["taskId"]).is_none()
            || s["projectName"]
                .as_str()
                .is_none_or(|p| p.to_lowercase() != wanted)
        {
            continue;
        }
        let Some(ms) = s["updatedAt"].as_str().and_then(js::date_parse) else {
            continue;
        };
        if best.as_ref().is_some_and(|(b, _)| ms <= *b) {
            continue;
        }
        let text = |key: &str| s[key].as_str();
        best = Some((
            ms,
            json!({
                "taskId": s["taskId"],
                "taskTitle": text("taskTitle"),
                "updatedAt": s["updatedAt"],
                "agentName": text("agentName"),
            }),
        ));
    }
    best.map(|(_, v)| v)
}

fn handoff_section(summary: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    if !js::truthy(summary) {
        return lines;
    }
    let list = |v: &[Value]| {
        v.iter()
            .map(|f| {
                if f.is_null() {
                    String::new()
                } else {
                    one_line(f)
                }
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    for key in ["changed", "remaining"] {
        if js::truthy(&summary[key]) {
            lines.push(format!("- {key}:"));
            lines.push(quoted_under(&js::string(&summary[key])));
        }
    }
    let files = items(&summary["files"]);
    if !files.is_empty() {
        lines.push(format!("- files: {}", list(files)));
    }
    if lines.is_empty() {
        return lines;
    }
    let by: Vec<Value> = ["agentName", "createdAt"]
        .iter()
        .map(|k| summary[*k].clone())
        .filter(js::truthy)
        .collect();
    let by = list(&by);
    if !by.is_empty() {
        lines.push(format!("- written by: {by}"));
    }
    lines.insert(0, "## Handoff".to_owned());
    lines
}

fn subtasks_section(task: &Value) -> Vec<String> {
    let subtasks: Vec<&Value> = live_subtasks(task).collect();
    if subtasks.is_empty() {
        return Vec::new();
    }
    let done = subtasks.iter().filter(|s| s["status"] == "done").count();
    let mut lines = vec![format!("## Subtasks ({done}/{})", subtasks.len())];
    for s in subtasks {
        let mark = match s["status"].as_str() {
            Some("done") => "x",
            Some("in_progress") => "~",
            Some("blocked") => "!",
            _ => " ",
        };
        let note = has_text(&s["notes"]).map_or_else(String::new, |_| {
            format!(" — {}", js::clip(&one_line(&s["notes"]), SUBTASK_NOTE))
        });
        lines.push(format!(
            "- [{mark}] {} #{}{note}",
            one_line(&s["title"]),
            interp(s, "id")
        ));
    }
    let next = next_step(&task["subtasks"]);
    if !next.is_null() {
        lines.push(format!(
            "Next step: '{}' #{}",
            one_line(&next["title"]),
            interp(&next, "id")
        ));
    }
    lines
}

fn notes_section(task: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    if let Some(notes) = has_text(&task["notes"]) {
        lines.push(quote_block(&js::clip(js::trim(notes), TASK_NOTES)));
    }
    let entries = items(&task["noteEntries"]);
    if !entries.is_empty() {
        let shown = &entries[entries.len().saturating_sub(NOTE_ENTRIES)..];
        if !lines.is_empty() {
            lines.push(String::new());
        }
        let total = js::integer(&task["noteEntriesTotal"]).unwrap_or(entries.len() as i64);
        lines.push(format!(
            "Note entries (newest {} of {total}, oldest first):",
            shown.len()
        ));
        let or = |v: &Value, other: &str| {
            if v.is_null() {
                other.to_owned()
            } else {
                one_line(v)
            }
        };
        for e in shown {
            let body = e["body"].as_str().unwrap_or_default();
            let body = quoted_under(&js::clip(js::trim(body), NOTE_ENTRY));
            let scope = if js::truthy(&e["subtaskId"]) {
                format!(" on subtask #{}", js::string(&e["subtaskId"]))
            } else {
                String::new()
            };
            lines.push(format!(
                "- {}{scope} ({}):\n{body}",
                or(&e["agentName"], "human"),
                or(&e["createdAt"], "?")
            ));
        }
    }
    if !lines.is_empty() {
        lines.insert(0, "## Notes".to_owned());
    }
    lines
}

fn questions_section(task: &Value) -> Vec<String> {
    let short = |v: &Value| {
        let text = if v.is_null() {
            String::new()
        } else {
            one_line(v)
        };
        js::clip(&text, NOTE_ENTRY)
    };
    let mut lines: Vec<String> = items(&task["questions"])
        .iter()
        .filter_map(|q| match q["status"].as_str()? {
            "answered" => Some(format!(
                "- answered: {} → {}",
                short(&q["question"]),
                short(&q["answer"])
            )),
            "open" => Some(format!("- open: {}", short(&q["question"]))),
            _ => None,
        })
        .collect();
    if !lines.is_empty() {
        lines.insert(0, "## Questions".to_owned());
    }
    lines
}

fn commits_section(d: &Value) -> Vec<String> {
    let commits = items(&d["commits"]);
    let total = js::integer(&d["commitsTotal"]).unwrap_or(commits.len() as i64);
    if total == 0 && commits.is_empty() {
        return Vec::new();
    }
    let mut lines = vec![format!("## Commits ({total})")];
    if (commits.len() as i64) < total {
        lines.push(format!("Showing the newest {} of {total}.", commits.len()));
    }
    for c in commits {
        let Some(text) = c["text"].as_str() else {
            lines.push(format!(
                "- {} (not in this clone)",
                js::slice(&interp(c, "sha"), 12)
            ));
            continue;
        };
        let mut all = text
            .trim_end_matches(js::is_space)
            .split('\n')
            .map(|l| l.strip_suffix('\r').unwrap_or(l));
        let mut shown: Vec<&str> = all.by_ref().take(COMMIT_LINES).collect();
        if all.next().is_some() {
            shown.push("…");
        }
        // Subjects, author names and paths are what others wrote.
        lines.push(quote_block(&shown.join("\n")));
    }
    lines
}

/// The digest `{task, files: {open, rest}, commits: [{sha, text}], commitsTotal, picked}` as Markdown.
pub fn render_resume(d: &Value) -> String {
    let task = &d["task"];
    let agent = &task["assignedAgent"];
    let holder = if js::truthy(agent) {
        let stale = js::truthy(&agent["staleAt"]) || js::truthy(&task["orphaned"]);
        let state = if stale { "stale" } else { "live" };
        format!("{} ({state})", one_line(&agent["name"]))
    } else {
        "unassigned".to_owned()
    };
    let mut out = vec![format!(
        "# Resume #{} '{}' [{}]",
        interp(task, "id"),
        one_line(&task["title"]),
        interp(task, "status")
    )];
    let picked = &d["picked"];
    if js::truthy(picked) {
        let name = &picked["agentName"];
        let name = if name.is_null() {
            "unknown".to_owned()
        } else {
            one_line(name)
        };
        out.push(format!(
            "Picked from session state (last updated {}; agent {name}): confirm with the user.",
            interp(picked, "updatedAt")
        ));
    }
    out.push(format!("Holder: {holder}"));
    out.extend(handoff_section(&task["summary"]));
    out.extend(subtasks_section(task));
    out.extend(notes_section(task));
    out.extend(questions_section(task));
    for (key, title) in [("open", "Files to open"), ("rest", "Other linked files")] {
        let files = items(&d["files"][key]);
        if !files.is_empty() {
            out.push(format!("## {title} ({})", files.len()));
            out.extend(files.iter().map(|f| format!("- {}", no_breaks(f))));
        }
    }
    out.extend(commits_section(d));
    out.join("\n")
}

// ---- Recovery: orphaned tasks and worktrees with uncommitted work ----

/// `git worktree list --porcelain` -> `[{path, branch}]`, without bare and prunable entries.
pub fn parse_worktrees(porcelain: &str) -> Vec<Value> {
    let text = porcelain.replace("\r\n", "\n");
    text.split("\n\n")
        .filter_map(|block| {
            let (mut path, mut branch, mut skip) = (None, None, false);
            for line in block.split('\n') {
                if let Some(p) = line.strip_prefix("worktree ") {
                    path = Some(p);
                } else if let Some(b) = line.strip_prefix("branch ") {
                    branch = Some(b.strip_prefix("refs/heads/").unwrap_or(b));
                } else if line == "bare" || line.starts_with("prunable") {
                    skip = true;
                }
            }
            let path = path.filter(|p| !p.is_empty() && !skip)?;
            Some(json!({ "path": path, "branch": branch }))
        })
        .collect()
}

/// The project's orphaned tasks: `[{id, title, agentName}]`.
pub fn orphaned_tasks(tasks: &Value) -> Vec<Value> {
    items(tasks)
        .iter()
        .filter(|t| t["orphaned"] == true && t["status"] == "in_progress")
        .map(|t| {
            let mut row = Map::new();
            copy(&mut row, "id", t, "id");
            let title = &t["title"];
            let title = if title.is_null() {
                String::new()
            } else {
                one_line(title)
            };
            row.insert("title".into(), title.into());
            row.insert("agentName".into(), t["assignedAgent"]["name"].clone());
            row.into()
        })
        .collect()
}

/// Worktrees with many changed files, or with some while no in_progress task is named by the branch.
pub fn dirty_worktrees(worktrees: &[Value], tasks: &Value) -> Vec<Value> {
    let active: Vec<&Value> = items(tasks)
        .iter()
        .filter(|t| t["status"] == "in_progress" && js::truthy(&t["id"]))
        .collect();
    worktrees
        .iter()
        .filter(|w| match js::integer(&w["dirty"]) {
            Some(n) if n >= DIRTY_THRESHOLD => true,
            Some(n) if n > 0 => !js::text(&w["branch"])
                .is_some_and(|b| active.iter().any(|t| b.contains(&js::string(&t["id"])))),
            _ => false,
        })
        .cloned()
        .collect()
}

/// Worktrees of the repository at `cwd` with their changed-file counts; `dirty: null` when git fails there.
pub fn inspect_worktrees(cwd: &str) -> Vec<Value> {
    const TIMEOUT_MS: u64 = 4000;
    let Ok(list) = git_within(&["worktree", "list", "--porcelain"], cwd, TIMEOUT_MS) else {
        return Vec::new();
    };
    let mut worktrees = parse_worktrees(&list);
    worktrees.truncate(MAX_WORKTREES);
    for w in &mut worktrees {
        let path = w["path"].as_str().unwrap_or_default();
        let dirty = git_within(&["status", "--porcelain"], path, TIMEOUT_MS)
            .ok()
            .map(|out| out.lines().filter(|l| !l.is_empty()).count());
        w["dirty"] = dirty.into();
    }
    worktrees
}

/// `{orphaned, worktrees}`.
pub fn build_recovery(tasks: &Value, worktrees: &[Value]) -> Value {
    json!({ "orphaned": orphaned_tasks(tasks), "worktrees": dirty_worktrees(worktrees, tasks) })
}

/// `## Recovery` Markdown; `''` when there is nothing to recover.
pub fn render_recovery(rec: &Value) -> String {
    let (orphaned, worktrees) = (items(&rec["orphaned"]), items(&rec["worktrees"]));
    if orphaned.is_empty() && worktrees.is_empty() {
        return String::new();
    }
    let mut out = vec!["## Recovery".to_owned()];
    for t in orphaned {
        let who = if js::truthy(&t["agentName"]) {
            format!(" (stale agent {})", one_line(&t["agentName"]))
        } else {
            String::new()
        };
        let id = interp(t, "id");
        out.push(format!(
            "- orphaned task #{id} '{}'{who}: claim_task #{id} to re-claim (or release_task with a note)",
            interp(t, "title")
        ));
    }
    for w in worktrees {
        let branch = if w["branch"].is_null() {
            "detached".to_owned()
        } else {
            no_breaks(&w["branch"])
        };
        out.push(format!(
            "- worktree {} [{branch}]: {} uncommitted file(s): commit the work (WIP commit on its branch) before anything else, then link it",
            no_breaks(&w["path"]),
            interp(w, "dirty")
        ));
    }
    out.join("\n")
}
