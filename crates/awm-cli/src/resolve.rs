//! Project and task-reference resolution of the CLI (`cli/resolve.ts`).

use crate::client::{Api, ApiRequest, CliContext, CliError};
use awm_shared::helpers::repo_url::same_repo_url;
use awm_shared::helpers::task_key::parse_task_key;
use awm_shared::model_a::TaskWithCounts;
use awm_shared::model_b::{ProjectWithCounts, TaskDetail};
use std::time::Duration;

/// Length of server-generated ids (`nanoid(12)`); a ref this long is looked up directly.
pub const FULL_ID_LENGTH: usize = 12;
/// Shortest accepted task id prefix.
pub const MIN_PREFIX_LENGTH: usize = 4;
const AMBIGUOUS_LIST_MAX: usize = 5;

/// Same rule as the plugin's `normalizePath`: `\` -> `/`, no trailing slash, lowercase on Windows (or a drive path).
pub fn normalize_path(p: &str, windows: bool) -> String {
    let s = p.replace('\\', "/");
    let s = s.trim_end_matches('/');
    let b = s.as_bytes();
    let drive = b.first().is_some_and(u8::is_ascii_alphabetic) && b.get(1) == Some(&b':');
    if drive || windows {
        s.to_lowercase()
    } else {
        s.to_string()
    }
}

/// Whether `root` is `dir` or one of its ancestors (both normalised).
fn is_ancestor_or_self(root: &str, dir: &str) -> bool {
    let prefix = if root.ends_with('/') {
        root.to_string()
    } else {
        format!("{root}/")
    };
    !root.is_empty() && (dir == root || dir.starts_with(&prefix))
}

/// `projectRoots`: `rootPath` first, then `rootPaths`; blank and duplicate entries dropped.
fn project_roots(p: &ProjectWithCounts) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for r in p
        .project
        .root_path
        .iter()
        .chain(p.project.root_paths.iter())
    {
        let t = r.trim();
        if !t.is_empty() && !out.iter().any(|o| o == t) {
            out.push(t.to_string());
        }
    }
    out
}

fn wanted_project(ctx: &CliContext, opt: Option<&str>) -> String {
    opt.or_else(|| ctx.env.get("AWM_PROJECT").map(String::as_str))
        .unwrap_or("")
        .trim()
        .to_string()
}

/// Pure part of [`resolve_project`] (`None` when nothing matches). `origin_url` is cwd's origin remote (optional); it is
/// matched against `repoUrl` after the root-path match and before the folder name.
pub fn pick_project<'a>(
    projects: &'a [ProjectWithCounts],
    ctx: &CliContext,
    origin_url: Option<&str>,
    opt: Option<&str>,
) -> Option<&'a ProjectWithCounts> {
    let wanted = wanted_project(ctx, opt);
    if !wanted.is_empty() {
        let lower = wanted.to_lowercase();
        return projects
            .iter()
            .find(|p| p.project.id == wanted)
            .or_else(|| {
                projects
                    .iter()
                    .find(|p| p.project.name.to_lowercase() == lower)
            });
    }
    let windows = cfg!(windows);
    let cwd_s = ctx.cwd.to_string_lossy();
    let cwd = normalize_path(&cwd_s, windows);
    let mut best: Option<&ProjectWithCounts> = None;
    let mut best_len = 0usize;
    for p in projects {
        for r in project_roots(p) {
            let root = normalize_path(&r, windows);
            if is_ancestor_or_self(&root, &cwd) && (best.is_none() || root.len() > best_len) {
                best = Some(p);
                best_len = root.len();
            }
        }
    }
    if best.is_some() {
        return best;
    }
    if let Some(origin) = origin_url.filter(|o| !o.is_empty())
        && let Some(p) = projects
            .iter()
            .find(|p| same_repo_url(p.project.repo_url.as_deref(), Some(origin)))
    {
        return Some(p);
    }
    let folder = cwd_s
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .to_lowercase();
    if folder.is_empty() {
        return None;
    }
    projects
        .iter()
        .find(|p| p.project.name.to_lowercase() == folder)
}

/// `git remote get-url origin` in `cwd`; "" on any failure (no git, not a repo, no origin).
pub async fn git_origin_url(cwd: &std::path::Path) -> String {
    let run = tokio::process::Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(["remote", "get-url", "origin"])
        .kill_on_drop(true)
        .output();
    match tokio::time::timeout(Duration::from_millis(1500), run).await {
        Ok(Ok(o)) if o.status.success() => String::from_utf8_lossy(&o.stdout).trim().to_string(),
        _ => String::new(),
    }
}

/// Picks the project for this command: `--project` / `AWM_PROJECT` (id, or name case-insensitive), else the project with
/// a root that is the longest ancestor of (or equal to) cwd, else the one whose `repoUrl` is cwd's origin remote (only
/// asked when no root matched), else the one named like cwd's folder. Never creates a project.
pub async fn resolve_project(
    ctx: &CliContext,
    api: &Api,
    opt: Option<&str>,
) -> Result<ProjectWithCounts, CliError> {
    let projects: Vec<ProjectWithCounts> = api.call(ApiRequest::get("/api/projects")).await?;
    let wanted = wanted_project(ctx, opt);
    let mut found = pick_project(&projects, ctx, None, opt);
    if found.is_none() && wanted.is_empty() && projects.iter().any(|p| p.project.repo_url.is_some())
    {
        let origin = git_origin_url(&ctx.cwd).await;
        if !origin.is_empty() {
            found = pick_project(&projects, ctx, Some(&origin), opt);
        }
    }
    if let Some(p) = found {
        return Ok(p.clone());
    }
    let known = if projects.is_empty() {
        "(none)".to_string()
    } else {
        projects
            .iter()
            .map(|p| p.project.name.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    };
    if !wanted.is_empty() {
        return Err(CliError::new(format!(
            "Unknown AWM project \"{wanted}\". Known: {known}"
        )));
    }
    Err(CliError::new(format!(
        "No AWM project for {}; pass --project <name>. Known: {known}",
        ctx.cwd.display()
    )))
}

/// What a task reference resolves to: the full detail (key or full id) or a list item (prefix match).
pub enum ResolvedTask {
    Detail(Box<TaskDetail>),
    Item(Box<TaskWithCounts>),
}

impl ResolvedTask {
    pub fn id(&self) -> &str {
        match self {
            Self::Detail(d) => &d.task.id,
            Self::Item(t) => &t.id,
        }
    }
}

/// Picks the single task whose id starts with `id` (pure part of [`resolve_task`]).
pub fn match_prefix(
    tasks: Vec<TaskWithCounts>,
    id: &str,
    project_name: &str,
) -> Result<TaskWithCounts, CliError> {
    let mut hits: Vec<TaskWithCounts> =
        tasks.into_iter().filter(|t| t.id.starts_with(id)).collect();
    match hits.len() {
        1 => Ok(hits.remove(0)),
        0 => Err(CliError::new(format!(
            "Task not found: no task id in project {project_name} starts with \"{id}\""
        ))),
        n => {
            let listed: Vec<&str> = hits
                .iter()
                .take(AMBIGUOUS_LIST_MAX)
                .map(|t| t.id.as_str())
                .collect();
            let more = if n > AMBIGUOUS_LIST_MAX {
                format!(" (+{} more)", n - AMBIGUOUS_LIST_MAX)
            } else {
                String::new()
            };
            Err(CliError::new(format!(
                "Ambiguous id \"{id}\": {}{more}",
                listed.join(", ")
            )))
        }
    }
}

/// Resolves a task reference: a task key (`AWM-12`, any case) or a full id is fetched directly (any project); a shorter
/// one is a prefix (at least `MIN_PREFIX_LENGTH` chars) matched over the project's tasks, archived ones included.
pub async fn resolve_task(
    ctx: &CliContext,
    api: &Api,
    reference: &str,
    project: Option<&str>,
) -> Result<ResolvedTask, CliError> {
    let id = reference.trim();
    if id.chars().count() >= FULL_ID_LENGTH || parse_task_key(id).is_some() {
        let path = format!("/api/tasks/{}", urlencode(id));
        return Ok(ResolvedTask::Detail(Box::new(
            api.call(ApiRequest::get(path)).await?,
        )));
    }
    if id.chars().count() < MIN_PREFIX_LENGTH {
        return Err(CliError::new(format!(
            "Task id \"{id}\" is too short: need at least {MIN_PREFIX_LENGTH} characters"
        )));
    }
    let p = resolve_project(ctx, api, project).await?;
    let tasks: Vec<TaskWithCounts> = api
        .call(ApiRequest::get(format!(
            "/api/projects/{}/tasks?includeArchived=true",
            p.project.id
        )))
        .await?;
    Ok(ResolvedTask::Item(Box::new(match_prefix(
        tasks,
        id,
        &p.project.name,
    )?)))
}

/// `encodeURIComponent`.
pub fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_normalise_like_the_plugin() {
        assert_eq!(normalize_path("C:\\Work\\Repo\\", false), "c:/work/repo");
        assert_eq!(normalize_path("/Home/X/", false), "/Home/X");
        assert_eq!(normalize_path("/Home/X", true), "/home/x");
        assert!(is_ancestor_or_self("/a/b", "/a/b/c"));
        assert!(is_ancestor_or_self("/a/b", "/a/b"));
        assert!(!is_ancestor_or_self("/a/b", "/a/bc"));
        assert!(!is_ancestor_or_self("", "/a"));
    }

    #[test]
    fn uri_component_encoding() {
        assert_eq!(urlencode("AWM-12"), "AWM-12");
        assert_eq!(urlencode("a b/c"), "a%20b%2Fc");
    }
}
