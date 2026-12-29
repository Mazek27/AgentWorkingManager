//! Path patterns and reservations (`lib/path-patterns.mjs`, `lib/path-reservations.mjs`).

use serde_json::{Value, json};

use crate::api::{Request, api};
use crate::env::{safe_name, state_dir};
use crate::identity::git;
use crate::state::{read_json, write_atomic};
use crate::{js, text};

pub const MAX_RESERVATION_ENTRIES: usize = 15;
pub const RESERVATION_CACHE_MS: i64 = 60 * 1000;

/// `/` separators, no leading `./`, no empty or `.` segments.
pub fn normalize_path_pattern(raw: &str) -> String {
    js::trim(raw)
        .replace('\\', "/")
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect::<Vec<_>>()
        .join("/")
}

pub fn is_glob_pattern(pattern: &str) -> bool {
    pattern.contains(['*', '?'])
}

fn segments(path: &str) -> Vec<&str> {
    path.split('/').filter(|s| !s.is_empty()).collect()
}

/// `*` and `?` within one segment, per UTF-16 unit as the regex of the original.
fn segment_matches(pattern: &str, segment: &str) -> bool {
    let p: Vec<u16> = pattern.encode_utf16().collect();
    let s: Vec<u16> = segment.encode_utf16().collect();
    let (mut i, mut j) = (0, 0);
    // The last `*` seen and how far it reaches.
    let mut star: Option<(usize, usize)> = None;
    while i < s.len() {
        if p.get(j) == Some(&u16::from(b'*')) {
            star = Some((j, i));
            j += 1;
        } else if p.get(j).is_some_and(|&c| c == u16::from(b'?') || c == s[i]) {
            i += 1;
            j += 1;
        } else if let Some((at, taken)) = star {
            star = Some((at, taken + 1));
            (i, j) = (taken + 1, at + 1);
        } else {
            return false;
        }
    }
    p[j..].iter().all(|&c| c == u16::from(b'*'))
}

/// Whether `path` falls under `pattern` (glob chars in `path` are taken literally).
pub fn path_matches_pattern(path: &str, pattern: &str) -> bool {
    let path = normalize_path_pattern(path);
    let path = segments(&path);
    let norm = normalize_path_pattern(pattern);
    let mut pat = segments(&norm);
    if !is_glob_pattern(&norm) {
        pat.push("**");
    }
    // row[i] = the pattern segments after the current one match path[i..].
    let mut row = vec![false; path.len() + 1];
    row[path.len()] = true;
    for seg in pat.iter().rev() {
        let mut next = vec![false; path.len() + 1];
        for i in (0..=path.len()).rev() {
            next[i] = if *seg == "**" {
                row[i] || (i < path.len() && next[i + 1])
            } else {
                path.get(i).is_some_and(|p| {
                    let same = if is_glob_pattern(seg) {
                        segment_matches(seg, p)
                    } else {
                        seg == p
                    };
                    same && row[i + 1]
                })
            };
        }
        row = next;
    }
    row[0]
}

/// Reservations of tasks other than `own_task_id`.
pub fn other_reservations<'a>(list: &'a [Value], own_task_id: &str) -> Vec<&'a Value> {
    list.iter()
        .filter(|r| own_task_id.is_empty() || r["taskId"] != own_task_id)
        .collect()
}

/// `Reserved paths of other open tasks ...`, or `''`.
pub fn reservations_line(list: &[Value], own_task_id: &str, max: usize) -> String {
    let others = other_reservations(list, own_task_id);
    if others.is_empty() {
        return String::new();
    }
    let mut groups: Vec<(String, Vec<String>)> = Vec::new();
    for r in others.iter().take(max) {
        let key = r.get("taskKey").filter(|k| js::truthy(k));
        let key = text::template(key.or_else(|| r.get("taskId")));
        let pattern = match &r["pattern"] {
            Value::Null => String::new(),
            p => text::template(Some(p)),
        };
        match groups.iter_mut().find(|g| g.0 == key) {
            Some(group) => group.1.push(pattern),
            None => groups.push((key, vec![pattern])),
        }
    }
    let shown: Vec<String> = groups
        .iter()
        .map(|(key, patterns)| format!("{key} {}", patterns.join(", ")))
        .collect();
    let more = if others.len() > max {
        format!(" (+{} more)", others.len() - max)
    } else {
        String::new()
    };
    format!(
        "Reserved paths of other open tasks (advisory; coordinate before editing them): {}{more}",
        shown.join("; ")
    )
}

/// First reservation of another task that covers `rel_path`.
pub fn find_conflict<'a>(
    rel_path: &str,
    list: &'a [Value],
    own_task_id: &str,
) -> Option<&'a Value> {
    other_reservations(list, own_task_id)
        .into_iter()
        .find(|r| path_matches_pattern(rel_path, &text::template(r.get("pattern"))))
}

fn git_toplevel(root: &str) -> Option<String> {
    let out = git(root, &["rev-parse", "--show-toplevel"])?;
    Some(js::trim(&out).to_owned()).filter(|top| !top.is_empty())
}

fn is_absolute(path: &str) -> bool {
    if cfg!(windows) {
        let b = path.as_bytes();
        let drive = matches!(b, [d, b':', b'/' | b'\\', ..] if d.is_ascii_alphabetic());
        drive || path.starts_with(['/', '\\'])
    } else {
        path.starts_with('/')
    }
}

/// `path.relative(from, to)`, with `/` separators.
pub(crate) fn relative(from: &str, to: &str) -> String {
    let cwd = std::env::current_dir().unwrap_or_default();
    let resolve = |p: &str| {
        let full = if is_absolute(p) {
            js::join(&[p])
        } else {
            js::join(&[&cwd.to_string_lossy(), p])
        };
        full.replace('\\', "/")
    };
    let (from, to) = (resolve(from), resolve(to));
    let (from, to) = (segments(&from), segments(&to));
    let same = from
        .iter()
        .zip(&to)
        .take_while(|(a, b)| {
            if cfg!(windows) {
                a.to_lowercase() == b.to_lowercase()
            } else {
                a == b
            }
        })
        .count();
    let mut out = vec![".."; from.len() - same];
    out.extend(&to[same..]);
    out.join("/")
}

/// `file` relative to the git toplevel of `cwd` (else `cwd`), `/`-separated; `None` when it lies outside.
pub fn repo_relative_path(file: &str, cwd: &str) -> Option<String> {
    if file.is_empty() {
        return None;
    }
    let mut root = cwd.to_owned();
    if root.is_empty() {
        root = std::env::current_dir().ok()?.to_string_lossy().into_owned();
    }
    let root = git_toplevel(&root).unwrap_or(root);
    let rel = if is_absolute(file) {
        relative(&root, file)
    } else {
        file.to_owned()
    };
    let norm = rel.replace('\\', "/");
    let drive = matches!(norm.as_bytes(), [d, b':', ..] if d.is_ascii_alphabetic());
    let outside = norm.is_empty() || norm == ".." || norm.starts_with("../");
    (!outside && !is_absolute(&norm) && !drive).then_some(norm)
}

/// The project's reservations of open tasks; empty on any failure (an older server has no such route).
pub fn fetch_reservations(project_id: &str) -> Vec<Value> {
    if project_id.is_empty() {
        return Vec::new();
    }
    let path = format!(
        "/api/projects/{}/paths",
        js::encode_uri_component(project_id)
    );
    match api("GET", &path, Request::default()) {
        Ok(Value::Array(list)) => list
            .into_iter()
            .filter(|r| r["pattern"].is_string())
            .collect(),
        _ => Vec::new(),
    }
}

/// The reservations from the session's cache while it is younger than `RESERVATION_CACHE_MS`, else fetched and cached.
pub fn cached_reservations(session_id: &str, project_id: &str, now: i64) -> Vec<Value> {
    if project_id.is_empty() {
        return Vec::new();
    }
    let file = js::join(&[
        &state_dir(),
        &format!("{}.paths.json", safe_name(session_id)),
    ]);
    if !session_id.is_empty()
        && let Some(mut cache) = read_json(&file)
        && cache["projectId"] == project_id
        && cache["at"]
            .as_f64()
            .is_some_and(|at| now as f64 - at < RESERVATION_CACHE_MS as f64)
        && let Some(Value::Array(items)) = cache.get_mut("items").map(Value::take)
    {
        return items;
    }
    let items = fetch_reservations(project_id);
    if !session_id.is_empty() {
        let cache = json!({ "at": now, "projectId": project_id, "items": items });
        // The cache is optional.
        let _ = write_atomic(&file, &js::stringify(&cache), 0o700);
    }
    items
}
