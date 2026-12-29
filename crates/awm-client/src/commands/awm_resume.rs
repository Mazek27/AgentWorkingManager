//! A digest of a task for picking it up again (`plugin/scripts/awm-resume.mjs`). Read only.

use std::collections::HashMap;
use std::process::ExitCode;

use regex_lite::Regex;
use serde_json::{Value, json};

use crate::api::{Request, api};
use crate::cli::{self, CliError, usage};
use crate::gates::git_within;
use crate::identity::{find_project, normalize_path, project_identity};
use crate::{env, git, js, resume};

const USAGE: &str = "usage: node awm-resume.mjs (--task <id> | --latest | --recover) [--json] [--cwd <dir>] [--awm-url <url>]";
const GIT_TIMEOUT_MS: u64 = 5000;

fn is_sha(s: &str) -> bool {
    (4..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `git show --stat` of one commit, `None` when git cannot show it.
fn show_commit(sha: &str, cwd: &str) -> Option<String> {
    if !is_sha(sha) {
        return None;
    }
    let format = "--format=%h %s (%an, %ar)";
    let args = [
        "show",
        "--no-color",
        "--no-show-signature",
        "--stat",
        format,
        sha,
        "--",
    ];
    let out = git_within(&args, cwd, GIT_TIMEOUT_MS).ok()?;
    Some(out.trim_end_matches(js::is_space).to_owned())
}

/// `(full sha, commit time)` of each of `shas`; `None` when git fails (an unknown sha).
fn commit_times(shas: &[&str], cwd: &str) -> Option<Vec<(String, f64)>> {
    let mut args = vec![
        "show",
        "-s",
        "--no-color",
        "--no-show-signature",
        "--format=%H%x09%ct",
    ];
    args.extend(shas);
    args.push("--");
    let out = git_within(&args, cwd, GIT_TIMEOUT_MS).ok()?;
    let line = Regex::new(r"(?m)^([0-9a-f]{40,64})\t([0-9]+)$").expect("a valid pattern");
    Some(
        line.captures_iter(&out)
            .filter_map(|m| Some((m[1].to_owned(), m[2].parse().ok()?)))
            .collect(),
    )
}

/// The linked commits newest first by commit time, then the ones this clone does not have, in their list order.
fn order_by_commit_time(shas: &[Value], cwd: &str) -> Vec<Value> {
    let valid: Vec<&str> = shas
        .iter()
        .filter_map(Value::as_str)
        .filter(|s| is_sha(s))
        .collect();
    // One call for all of them; if it fails, one per sha.
    let batch = (!valid.is_empty())
        .then(|| commit_times(&valid, cwd))
        .flatten();
    let mut times: HashMap<&str, f64> = HashMap::new();
    for sha in valid {
        let single;
        let printed = match &batch {
            Some(batch) => batch,
            None => {
                single = commit_times(&[sha], cwd).unwrap_or_default();
                &single
            }
        };
        let want = sha.to_lowercase();
        let found = printed
            .iter()
            .find(|(full, _)| *full == want)
            .or_else(|| printed.iter().find(|(full, _)| full.starts_with(&want)));
        if let Some((_, time)) = found {
            times.insert(sha, *time);
        }
    }
    let time = |v: &Value| v.as_str().and_then(|s| times.get(s).copied());
    let (mut known, unknown): (Vec<Value>, Vec<Value>) =
        shas.iter().cloned().partition(|v| time(v).is_some());
    known.sort_by(|a, b| {
        time(b)
            .partial_cmp(&time(a))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    known.extend(unknown);
    known
}

fn get(path: &str, timeout_ms: u64) -> Result<Value, crate::api::Error> {
    let request = Request {
        timeout_ms,
        ..Request::default()
    };
    api("GET", path, request)
}

/// The recovery report of the project at `cwd`; any failure (board, project, git) leaves the missing part out.
fn recovery_of(cwd: &str) -> Value {
    let tasks = || -> Option<Value> {
        let projects = get("/api/projects", 5000).ok()?;
        let project = find_project(&projects, &project_identity(cwd), cwd)?;
        let id = js::encode_uri_component(&js::string(&project["id"]));
        get(&format!("/api/projects/{id}/tasks"), 8000).ok()
    };
    let tasks = tasks().unwrap_or_default();
    let root = git::repo_root(cwd).unwrap_or_else(|| cwd.to_owned());
    resume::build_recovery(&tasks, &resume::inspect_worktrees(&root))
}

fn body(argv: &[String]) -> Result<Value, CliError> {
    let args = cli::parse_args(
        argv,
        &["task", "cwd", "awm-url"],
        &["latest", "json", "recover"],
    )?;
    if let Some(extra) = args.positional.first() {
        return Err(usage(format!("unexpected argument {extra}")));
    }
    let (task, latest) = (args.get("task"), args.has("latest"));
    if task.is_some() && latest {
        return Err(usage("use either --task or --latest, not both"));
    }
    if task.is_none() && !latest && !args.has("recover") {
        return Err(usage("--task <id>, --latest or --recover is required"));
    }
    if let Some(url) = args.get("awm-url") {
        env::set_awm_url(url);
    }
    let cwd = match args.get("cwd") {
        Some(dir) => dir.to_owned(),
        None => std::env::current_dir()
            .map_err(|e| CliError::Other(e.to_string()))?
            .to_string_lossy()
            .into_owned(),
    };
    if task.is_none() && !latest {
        let recovery = recovery_of(&cwd);
        if args.has("json") {
            return Ok(json!({ "recovery": recovery }));
        }
        let text = resume::render_recovery(&recovery);
        return Ok(if text.is_empty() {
            "## Recovery\nNothing to recover.".into()
        } else {
            text.into()
        });
    }

    let mut picked = Value::Null;
    let task_id = match task {
        Some(id) => id.to_owned(),
        None => {
            let name = project_identity(&cwd).name;
            picked = resume::latest_session_task(&env::state_dir(), &name)
                .ok_or_else(|| usage("no recent task for this project in the AWM session state"))?;
            js::string(&picked["taskId"])
        }
    };

    let task = cli::fetch_task(&task_id, cli::FETCH_TIMEOUT_MS)?;
    let recovery = recovery_of(&cwd);
    let root = git::repo_root(&cwd).unwrap_or_else(|| cwd.clone());
    // Only regular files that really live inside the repository: a symlink that leads out is not offered.
    let real = |p: &str| {
        let path = std::fs::canonicalize(p).ok()?;
        Some((normalize_path(&path.to_string_lossy()), path))
    };
    let real_root = real(&root).map(|(text, _)| text);
    let size = |rel: &str| {
        let root_text = real_root.as_deref()?;
        let (text, path) = real(&js::join(&[&root, rel]))?;
        if !text.strip_prefix(root_text)?.starts_with('/') {
            return None;
        }
        let stat = std::fs::metadata(path).ok()?;
        stat.is_file().then_some(stat.len())
    };
    let files = resume::pick_files_to_open(&task, size, None);

    let linked = git::linked_commits_of(&task);
    let commits: Vec<Value> = order_by_commit_time(&linked, &root)
        .into_iter()
        .take(resume::COMMITS)
        .map(|sha| {
            let text = sha.as_str().and_then(|s| show_commit(s, &root));
            json!({ "sha": sha, "text": text })
        })
        .collect();

    let picked = if picked.is_null() {
        picked
    } else {
        json!({ "updatedAt": picked["updatedAt"], "agentName": picked["agentName"] })
    };
    let next = resume::next_step(&task["subtasks"]);
    let digest = json!({
        "task": task,
        "picked": picked,
        "nextStep": next,
        "files": files,
        "commits": commits,
        "commitsTotal": linked.len(),
        "recovery": recovery,
    });
    if args.has("json") {
        return Ok(digest);
    }
    let head = resume::render_recovery(&digest["recovery"]);
    let text = resume::render_resume(&digest);
    Ok(if head.is_empty() {
        text.into()
    } else {
        format!("{head}\n\n{text}").into()
    })
}

pub fn run() -> ExitCode {
    cli::run_cli("awm-resume", USAGE, body)
}
