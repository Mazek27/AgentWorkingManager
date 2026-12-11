//! Pure helpers for linked files and commits (`services/links.ts`, CONTRACT "Links") and `rootPathOf`.
//!
//! Everything but [`root_path_of`] is pure and `pub`, so other services (projects, tasks, subtasks) share it instead
//! of keeping private copies.

use crate::errors::AwmError;
use awm_db::repo::links as repo;
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::Links;

/// JS `String.prototype.trim`.
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// `p.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/')`.
fn slashes(p: &str) -> String {
    let mut out = String::new();
    for c in js_trim(p).chars() {
        let c = if c == '\\' { '/' } else { c };
        if !(c == '/' && out.ends_with('/')) {
            out.push(c);
        }
    }
    out
}

/// `p.length > 1 ? p.replace(/\/+$/, '') : p`.
fn strip_trailing(p: &str) -> String {
    if p.chars().count() > 1 {
        p.trim_end_matches('/').to_string()
    } else {
        p.to_string()
    }
}

fn is_windows_root(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

/// True for an absolute path: POSIX `/x`, a Windows drive path `C:\x` / `C:/x` or a UNC path `\\host\share`.
/// A drive path without a separator (`C:Users...`) or a relative path is not.
pub fn is_absolute_path(p: &str) -> bool {
    let s = js_trim(p).as_bytes();
    (s.len() >= 3 && s[0].is_ascii_alphabetic() && s[1] == b':' && (s[2] == b'/' || s[2] == b'\\'))
        || s.first().is_some_and(|c| *c == b'/' || *c == b'\\')
}

/// A root path compared by `same_path` / `is_under_root`: slashes unified, no trailing `/`, lowercase for a drive root.
fn root_key(p: &str) -> String {
    let s = strip_trailing(&slashes(p));
    if is_windows_root(&s) {
        s.to_lowercase()
    } else {
        s
    }
}

/// True when two root paths name the same directory (`\` vs `/`, trailing `/`, drive-letter case ignored).
pub fn same_path(a: &str, b: &str) -> bool {
    root_key(a) == root_key(b)
}

/// True when `p` is `root` itself or a path inside it (same comparison as [`same_path`]).
pub fn is_under_root(p: &str, root: &str) -> bool {
    let (r, s) = (root_key(root), root_key(p));
    !r.is_empty()
        && (s == r
            || s.starts_with(&if r.ends_with('/') {
                r.clone()
            } else {
                format!("{r}/")
            }))
}

/// Strips `.claude/worktrees/<name>/` (followed by at least one more character) from the start of `s`
/// (`WORKTREE` / `WORKTREE_CI`).
fn strip_worktree(s: &str, ci: bool) -> String {
    const PREFIX: &str = ".claude/worktrees/";
    let n = PREFIX.len();
    let hit = s.is_char_boundary(n)
        && s.len() >= n
        && if ci {
            s[..n].eq_ignore_ascii_case(PREFIX)
        } else {
            s.starts_with(PREFIX)
        };
    if hit {
        let rest = &s[n..];
        if let Some(slash) = rest.find('/')
            && slash > 0
            && let Some(next) = rest[slash + 1..].chars().next()
            && !matches!(next, '\n' | '\r' | '\u{2028}' | '\u{2029}')
        {
            return rest[slash + 1..].to_string();
        }
    }
    s.to_string()
}

/// `normalizeFile`: trim, `\` -> `/`, collapse `//`, strip leading `./` and a trailing `/`. A path under one of the
/// project `roots` (the longest matching root wins; case-insensitive for drive-letter roots) becomes relative to it,
/// and a path inside a worktree `<root>/.claude/worktrees/<name>/` relative to that worktree. Any other path is kept.
/// Returns "" for a path that normalises to nothing.
pub fn normalize_file(p: &str, roots: &[String]) -> String {
    let mut s = slashes(p);
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    if s == "." {
        s.clear();
    }
    let mut best: Option<(String, bool)> = None;
    for root_path in roots.iter().filter(|r| !r.is_empty()) {
        let root = strip_trailing(&slashes(root_path));
        let ci = is_windows_root(&root);
        let prefix = format!("{root}/");
        let head: String = s.chars().take(root.chars().count() + 1).collect();
        let hit = if ci {
            head.to_lowercase() == prefix.to_lowercase()
        } else {
            head == prefix
        };
        if root.chars().count() > 1
            && hit
            && best.as_ref().is_none_or(|(b, _)| prefix.len() > b.len())
        {
            best = Some((prefix, ci));
        }
    }
    if let Some((prefix, ci)) = best {
        let rest: String = s.chars().skip(prefix.chars().count()).collect();
        s = strip_worktree(&rest, ci);
    }
    strip_trailing(&s)
}

/// Lowercases a commit SHA (trimmed).
pub fn normalize_commit(sha: &str) -> String {
    js_trim(sha).to_lowercase()
}

/// `{ next, added }` of a merge.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Merge {
    pub next: Vec<String>,
    pub added: Vec<String>,
}

/// Appends normalised, not yet present paths (exact, case-sensitive match) in order.
pub fn merge_files(existing: &[String], incoming: &[String], roots: &[String]) -> Merge {
    let mut m = Merge {
        next: existing.to_vec(),
        added: Vec::new(),
    };
    for raw in incoming {
        let f = normalize_file(raw, roots);
        if f.is_empty() || m.next.contains(&f) {
            continue;
        }
        m.next.push(f.clone());
        m.added.push(f);
    }
    m
}

/// Appends lowercased SHAs with the prefix rule: an incoming SHA that is a prefix of a linked one is skipped; a linked
/// SHA that is a prefix of the incoming one is replaced in place by the longer one (reported in `added`).
pub fn merge_commits(existing: &[String], incoming: &[String]) -> Merge {
    let mut m = Merge {
        next: existing.to_vec(),
        added: Vec::new(),
    };
    for raw in incoming {
        let c = normalize_commit(raw);
        if c.is_empty() || m.next.iter().any(|e| e.starts_with(&c)) {
            continue;
        }
        match m.next.iter().position(|e| c.starts_with(e.as_str())) {
            Some(i) => {
                let old = std::mem::replace(&mut m.next[i], c.clone());
                if let Some(at) = m.added.iter().position(|a| *a == old) {
                    m.added.remove(at);
                }
            }
            None => m.next.push(c.clone()),
        }
        m.added.push(c);
    }
    m
}

/// Normalises a pull request URL: trim, drop the query and the hash, strip trailing `/`.
pub fn normalize_pr_url(u: &str) -> String {
    let mut u = js_trim(u);
    // `.replace(/#.*$/, '')` then `.replace(/\?.*$/, '')`; `.` stops at a line terminator, so a newline ends the cut.
    for mark in ['#', '?'] {
        if let Some(i) = u.find(mark) {
            let tail = &u[i..];
            // the regex needs `$` (end of input, no /m): a line terminator after the mark blocks the match there
            if !tail.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
                u = &u[..i];
            }
        }
    }
    u.trim_end_matches('/').to_string()
}

/// Appends normalised, not yet present PR URLs (exact match after normalising) in order.
pub fn merge_prs(existing: &[String], incoming: &[String]) -> Merge {
    let mut m = Merge {
        next: existing.to_vec(),
        added: Vec::new(),
    };
    for raw in incoming {
        let u = normalize_pr_url(raw);
        if u.is_empty() || m.next.contains(&u) {
            continue;
        }
        m.next.push(u.clone());
        m.added.push(u);
    }
    m
}

/// Normalised, de-duplicated lists (the value a replace writes); a `None` list stays `None`.
pub fn normalize_links(
    files: Option<&[String]>,
    commits: Option<&[String]>,
    roots: &[String],
) -> (Option<Vec<String>>, Option<Vec<String>>) {
    (
        files.map(|f| merge_files(&[], f, roots).next),
        commits.map(|c| merge_commits(&[], c).next),
    )
}

fn minus(a: &[String], b: &[String]) -> Vec<String> {
    a.iter().filter(|x| !b.contains(x)).cloned().collect()
}

/// Set difference both ways, for replace semantics: `(added, removed)`.
pub fn diff_links(prev: &Links, next: &Links) -> (Links, Links) {
    (
        Links {
            files: minus(&next.files, &prev.files),
            commits: minus(&next.commits, &prev.commits),
        },
        Links {
            files: minus(&prev.files, &next.files),
            commits: minus(&prev.commits, &next.commits),
        },
    )
}

pub fn is_empty_links(l: &Links) -> bool {
    l.files.is_empty() && l.commits.is_empty()
}

/// `projectRoots`: `rootPath` first, then `rootPaths`, trimmed, non-empty, unique.
pub fn project_roots(root_path: Option<&str>, root_paths: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for r in root_path
        .into_iter()
        .chain(root_paths.iter().map(String::as_str))
    {
        let t = js_trim(r);
        if !t.is_empty() && !out.iter().any(|o| o == t) {
            out.push(t.to_string());
        }
    }
    out
}

/// The project's checkout roots (`rootPath` first, then `rootPaths`; empty when unknown), used to relativise linked
/// paths.
pub async fn root_path_of(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> Result<Vec<String>, AwmError> {
    let Some((root, roots)) = repo::project_roots(conn, project_id).await? else {
        return Ok(Vec::new());
    };
    let roots: Vec<String> = serde_json::from_str(&roots).unwrap_or_default();
    Ok(project_roots(root.as_deref(), &roots))
}

/// Strips a trailing `/` and `.git` from a repository URL.
pub fn normalize_repo_url(url: &str) -> String {
    let s = js_trim(url).trim_end_matches('/');
    let s = if s.len() >= 4
        && s.is_char_boundary(s.len() - 4)
        && s[s.len() - 4..].eq_ignore_ascii_case(".git")
    {
        &s[..s.len() - 4]
    } else {
        s
    };
    s.trim_end_matches('/').to_string()
}

#[cfg(test)]
mod tests;
