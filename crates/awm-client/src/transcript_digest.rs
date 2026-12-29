//! Turn digest for the Stop hook (`hooks/scripts/lib/transcript-digest.mjs`: digest, fileList): what happened in the
//! transcript lines since the last Stop. Unparseable lines and unknown shapes are ignored.

use std::sync::LazyLock;

use regex_lite::Regex;
use serde_json::Value;

use crate::git_command::is_git_commit;
use crate::js;

const EDIT_TOOLS: [&str; 4] = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const TODO_TOOLS: [&str; 3] = ["TodoWrite", "TaskCreate", "TaskUpdate"];

#[derive(Debug, Default)]
pub struct Digest {
    pub tool_calls: u64,
    /// Files edited, unique, in order.
    pub edits: Vec<String>,
    pub bash_commits: u64,
    /// AWM MCP tool names (bare).
    pub awm_calls: Vec<String>,
    pub todo_writes: u64,
    /// Files edited after the last commit.
    pub uncommitted_edits: Vec<String>,
    /// The first timestamp.
    pub since: Option<String>,
}

fn add(list: &mut Vec<String>, value: &str) {
    if !list.iter().any(|v| v == value) {
        list.push(value.to_owned());
    }
}

/// The digest of the main-session assistant lines (sidechain lines skipped).
pub fn digest(lines: &[String]) -> Digest {
    static AWM_TOOL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^mcp__(?:plugin_awm_)?awm__(.+)$").expect("regex"));
    let mut d = Digest::default();
    for line in lines {
        if !line.contains("tool_use") {
            continue;
        }
        let Some(entry) = js::parse(line) else {
            continue;
        };
        if entry["type"] != "assistant" || entry["isSidechain"] == true {
            continue;
        }
        for block in entry["message"]["content"].as_array().into_iter().flatten() {
            let Some(name) = block["name"]
                .as_str()
                .filter(|_| block["type"] == "tool_use")
            else {
                continue;
            };
            if d.since.is_none() {
                d.since = entry["timestamp"].as_str().map(str::to_owned);
            }
            d.tool_calls += 1;
            let input: &Value = &block["input"];
            if let Some(awm) = AWM_TOOL.captures(name) {
                add(&mut d.awm_calls, &awm[1]);
            } else if TODO_TOOLS.contains(&name) {
                d.todo_writes += 1;
            } else if EDIT_TOOLS.contains(&name) {
                let path = &input["file_path"];
                let path = if js::truthy(path) {
                    path
                } else {
                    &input["notebook_path"]
                };
                if let Some(file) = js::text(path) {
                    add(&mut d.edits, file);
                    add(&mut d.uncommitted_edits, file);
                }
            } else if name == "Bash" && input["command"].as_str().is_some_and(is_git_commit) {
                d.bash_commits += 1;
                d.uncommitted_edits.clear();
            }
        }
    }
    d
}

/// `a.ts, b.ts (+2 more)`: up to 5 files, relative to `cwd` when under it.
pub fn file_list(files: &[String], cwd: &str) -> String {
    const MAX: usize = 5;
    let root = cwd.replace('\\', "/");
    let root = root.trim_end_matches('/');
    let shown: Vec<String> = files
        .iter()
        .take(MAX)
        .map(|f| {
            let path = f.replace('\\', "/");
            match path.strip_prefix(root).and_then(|p| p.strip_prefix('/')) {
                Some(relative) if !root.is_empty() => relative.to_owned(),
                _ => path,
            }
        })
        .collect();
    let more = match files.len().checked_sub(MAX) {
        Some(n) if n > 0 => format!(" (+{n} more)"),
        _ => String::new(),
    };
    shown.join(", ") + &more
}
