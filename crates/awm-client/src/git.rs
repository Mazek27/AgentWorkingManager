//! Git helpers of the skill commands (`plugin/scripts/lib/git.mjs`). Paths are repo-relative with `/`.

use serde_json::{Value, json};

use crate::cli::{CliError, usage};
use crate::gates::{GitError, git};
use crate::js;

/// The hash of the empty tree: the "base" of a repository's whole history.
pub const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

fn is_sha(s: &str) -> bool {
    (4..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The repository's top level, `None` outside a repository.
pub fn repo_root(cwd: &str) -> Option<String> {
    let out = git(&["rev-parse", "--show-toplevel"], cwd).ok()?;
    let top = js::trim(&out);
    (!top.is_empty()).then(|| top.to_owned())
}

/// What the caller knows already, to save git processes.
#[derive(Debug, Clone, Default)]
pub struct Known<'a> {
    /// The resolved top level.
    pub top: Option<&'a str>,
    /// The result of `has_head`.
    pub head: Option<bool>,
}

impl Known<'_> {
    /// Git runs from the top level, so that every path it prints is repo-relative.
    fn top(&self, cwd: &str) -> String {
        self.top
            .map(str::to_owned)
            .or_else(|| repo_root(cwd))
            .unwrap_or_else(|| cwd.to_owned())
    }

    fn head(&self, cwd: &str) -> bool {
        self.head.unwrap_or_else(|| has_head(cwd))
    }
}

fn split_z(out: &str) -> Vec<String> {
    out.split('\0')
        .filter(|p| !p.is_empty())
        .map(str::to_owned)
        .collect()
}

fn checked_base(base: &str) -> Result<&str, GitError> {
    if is_sha(base) {
        Ok(base)
    } else {
        Err(GitError("invalid base sha".to_owned()))
    }
}

/// True when HEAD resolves to a commit.
pub fn has_head(cwd: &str) -> bool {
    let args = ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"];
    git(&args, cwd).is_ok()
}

/// When the current assignee started: `createdAt` of its newest `task.claimed` activity row, else of its newest
/// `task.created` row, else `task.createdAt`.
pub fn claim_time(task: &Value, activity: &Value) -> Value {
    let agent = &task["assignedAgentId"];
    let newest = |kind: &str| {
        let rows = activity.as_array().filter(|_| js::truthy(agent))?;
        let mut best: Option<&str> = None;
        for row in rows {
            let Some(at) = row["createdAt"].as_str() else {
                continue;
            };
            if row["type"] == kind
                && row["agentId"] == *agent
                && best.is_none_or(|b| {
                    matches!((js::date_parse(at), js::date_parse(b)), (Some(at), Some(b)) if at > b)
                })
            {
                best = Some(at);
            }
        }
        best.map(Value::from)
    };
    newest("task.claimed")
        .or_else(|| newest("task.created"))
        .unwrap_or_else(|| task["createdAt"].clone())
}

/// The task's own commits, then its subtasks', de-duplicated.
pub fn linked_commits_of(task: &Value) -> Vec<Value> {
    let subtasks = task["subtasks"].as_array().into_iter().flatten();
    let mut out: Vec<Value> = Vec::new();
    for list in std::iter::once(&task["commits"]).chain(subtasks.map(|s| &s["commits"])) {
        for commit in list.as_array().into_iter().flatten() {
            if !out.contains(commit) {
                out.push(commit.clone());
            }
        }
    }
    out
}

fn shas(commits: &[Value]) -> impl Iterator<Item = &str> {
    commits
        .iter()
        .filter_map(Value::as_str)
        .filter(|c| is_sha(c))
}

fn is_ancestor(cwd: &str, ancestor: &str, descendant: &str) -> bool {
    git(&["merge-base", "--is-ancestor", ancestor, descendant], cwd).is_ok()
}

/// A resumed task's earlier work: the parent of the oldest linked commit in HEAD's history, when that parent is an
/// older ancestor of `claim_sha`.
fn linked_base_before(cwd: &str, claim_sha: &str, linked: &[Value]) -> Option<String> {
    let commits: Vec<String> = shas(linked).map(|c| format!("{c}^{{commit}}")).collect();
    if commits.is_empty() {
        return None;
    }
    let mut args = vec!["rev-list", "--no-walk", "--ignore-missing", "--parents"];
    args.extend(commits.iter().map(String::as_str));
    // Newest first, one `<sha> <parent>...` line per commit.
    let out = git(&args, cwd).ok()?;
    for line in out.lines().rev() {
        let mut parts = line.split_whitespace();
        let Some(commit) = parts.next() else {
            continue;
        };
        let parent = parts.next();
        if parent == Some(claim_sha) {
            return None; // nothing earlier
        }
        if !is_ancestor(cwd, commit, "HEAD") {
            continue; // another branch, or rebased away
        }
        return parent
            .filter(|p| is_ancestor(cwd, p, claim_sha))
            .map(str::to_owned);
    }
    None
}

/// The commit that the work is measured from.
#[derive(Debug, Clone, PartialEq)]
pub struct Base {
    pub r#ref: String,
    pub sha: String,
    /// `arg`, `claim`, `linked` or `root`.
    pub source: &'static str,
}

impl Base {
    pub fn to_json(&self) -> Value {
        json!({ "ref": self.r#ref, "sha": self.sha, "source": self.source })
    }
}

/// In order: `--base`; the last first-parent commit at or before `since` (the claim), or, for a resumed task, the
/// parent of its oldest linked commit; the parent of the first linked commit that exists; the empty tree.
pub fn resolve_base(
    cwd: &str,
    arg_base: Option<&str>,
    since: Option<&str>,
    linked: &[Value],
    head: Option<bool>,
) -> Result<Base, CliError> {
    let verify = |rev: String| {
        let out = git(&["rev-parse", "--verify", "--quiet", &rev], cwd).ok()?;
        let sha = js::trim(&out);
        (!sha.is_empty()).then(|| sha.to_owned())
    };
    let at = |sha: String, source| Base {
        r#ref: sha.clone(),
        sha,
        source,
    };
    if let Some(base) = arg_base.filter(|b| !b.is_empty()) {
        let sha = (!base.starts_with('-'))
            .then(|| verify(format!("{base}^{{commit}}")))
            .flatten()
            .ok_or_else(|| usage(format!("--base {base} is not a commit in this repository")))?;
        return Ok(Base {
            r#ref: base.to_owned(),
            sha,
            source: "arg",
        });
    }

    let known = Known { top: None, head };
    if let Some(since) = since.and_then(js::date_parse)
        && known.head(cwd)
    {
        let iso = js::to_iso(since - since.rem_euclid(1000)).replace(".000Z", "Z");
        let before = format!("--before={iso}");
        let args = ["rev-list", "-1", "--first-parent", &before, "HEAD"];
        if let Ok(out) = git(&args, cwd) {
            let sha = js::trim(&out);
            if !sha.is_empty() {
                return Ok(match linked_base_before(cwd, sha, linked) {
                    Some(earlier) => at(earlier, "linked"),
                    None => at(sha.to_owned(), "claim"),
                });
            }
        }
    }

    for commit in shas(linked) {
        if git(&["cat-file", "-e", &format!("{commit}^{{commit}}")], cwd).is_err() {
            continue; // not in this clone
        }
        if let Some(parent) = verify(format!("{commit}^")) {
            return Ok(at(parent, "linked"));
        }
        break; // a root commit: the whole history is the work
    }
    Ok(Base {
        r#ref: "root".to_owned(),
        sha: EMPTY_TREE.to_owned(),
        source: "root",
    })
}

/// `git diff --numstat -z --no-renames` output as `[{path, insertions, deletions, binary}]` (`-\t-` = binary, 0/0).
pub fn parse_numstat_z(out: &str) -> Vec<Value> {
    let count = |s: &str| -> Option<Option<u64>> {
        if s == "-" {
            return Some(None);
        }
        (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse().ok())
            .flatten()
            .map(Some)
    };
    out.split('\0')
        .filter_map(|chunk| {
            let mut parts = chunk.splitn(3, '\t');
            let (ins, del) = (count(parts.next()?)?, count(parts.next()?)?);
            let path = parts.next().filter(|p| !p.is_empty())?;
            Some(json!({
                "path": path,
                "insertions": ins.unwrap_or(0),
                "deletions": del.unwrap_or(0),
                "binary": ins.is_none() && del.is_none(),
            }))
        })
        .collect()
}

fn untracked_files(top: &str) -> Result<Vec<String>, GitError> {
    let args = ["ls-files", "--others", "--exclude-standard", "-z"];
    Ok(split_z(&git(&args, top)?))
}

/// The working tree against `base` (committed, staged and unstaged) plus untracked files, as
/// `{files, untracked, insertions, deletions}`; untracked files are not in the sums.
pub fn diff_files(cwd: &str, base: &str, known: &Known) -> Result<Value, GitError> {
    let top = known.top(cwd);
    let files = parse_numstat_z(&git(
        &[
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--numstat",
            "-z",
            "--no-renames",
            checked_base(base)?,
            "--",
        ],
        &top,
    )?);
    let untracked = untracked_files(&top)?;
    let sum = |key: &str| files.iter().filter_map(|f| f[key].as_u64()).sum::<u64>();
    let (insertions, deletions) = (sum("insertions"), sum("deletions"));
    Ok(json!({
        "files": files,
        "untracked": untracked,
        "insertions": insertions,
        "deletions": deletions,
    }))
}

/// Files with changes not yet committed (staged, unstaged, untracked), sorted. `untracked`: the list `diff_files`
/// already returned.
pub fn uncommitted_files(
    cwd: &str,
    known: &Known,
    untracked: Option<&[String]>,
) -> Result<Vec<String>, GitError> {
    let top = known.top(cwd);
    let against = if known.head(&top) { "HEAD" } else { EMPTY_TREE };
    let mut files = split_z(&git(
        &[
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--name-only",
            "-z",
            against,
            "--",
        ],
        &top,
    )?);
    match untracked {
        Some(list) => files.extend_from_slice(list),
        None => files.extend(untracked_files(&top)?),
    }
    // As Array.prototype.sort: by UTF-16 units.
    files.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    files.dedup();
    Ok(files)
}

/// Commits in `base..HEAD` (all of HEAD for EMPTY_TREE), newest first, at most `max`: `[{sha, subject}]`.
pub fn commits_since(
    cwd: &str,
    base: &str,
    max: usize,
    known: &Known,
) -> Result<Vec<Value>, GitError> {
    let top = known.top(cwd);
    checked_base(base)?;
    if !known.head(&top) {
        return Ok(Vec::new());
    }
    if base == EMPTY_TREE {
        return log_commits(&top, max, &["HEAD"]);
    }
    log_commits(&top, max, &[&format!("{base}..HEAD")])
}

fn log_commits(top: &str, max: usize, revs: &[&str]) -> Result<Vec<Value>, GitError> {
    let max = format!("--max-count={max}");
    let mut args = vec![
        "log",
        "--no-color",
        "--no-show-signature",
        &max,
        "--format=%H%x1f%s%x1e",
    ];
    args.extend(revs);
    Ok(git(&args, top)?
        .split('\x1e')
        .map(|rec| rec.trim_start_matches(js::is_space))
        .filter(|rec| !rec.is_empty())
        .map(|rec| {
            let (sha, subject) = rec.split_once('\x1f').unwrap_or((rec, ""));
            json!({ "sha": sha, "subject": js::trim(subject) })
        })
        .collect())
}

/// Commits on HEAD that no remote-tracking branch contains, newest first; `None` without a HEAD or a remote.
pub fn unpushed_commits(
    cwd: &str,
    max: usize,
    known: &Known,
) -> Result<Option<Vec<Value>>, GitError> {
    let top = known.top(cwd);
    if !known.head(&top) || js::trim(&git(&["remote"], &top)?).is_empty() {
        return Ok(None);
    }
    log_commits(&top, max, &["HEAD", "--not", "--remotes"]).map(Some)
}
