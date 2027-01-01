//! Port of `worker/stream.ts`: reads the `claude -p --output-format stream-json --verbose` lines of a worker run
//! and turns them into phases, progress, wait markers and the final `result` (cost, turns). The shell-command
//! regexes are ported from `lib.mjs`, now `crates/awm-client/src/text.rs` (keep in sync with it and `stream.ts`).
//! The Rust `regex` crate has no lookahead / backreferences: `(?![\w-])` became `(?:[^\w-]|$)` and the quoted-text
//! regex is a small scanner (`blank_quoted`).

use awm_shared::model_c::WorkerPhase;
use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::LazyLock;

const GIT_OPTS: &str = r#"(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--?[A-Za-z][\w-]*(?:=\S+)?))*"#;
const GH_OPTS: &str = r#"(?:\s+(?:(?:-R|--repo)\s+(?:"[^"]*"|'[^']*'|\S+)|--repo=\S+))*"#;
const BOUNDARY: &str = r"(?:^|[\s;&|({`])";
const END: &str = r"(?:[^\w-]|$)";

static GIT_COMMIT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"{BOUNDARY}git{GIT_OPTS}\s+commit{END}")).expect("regex")
});
static GIT_PUSH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"{BOUNDARY}git{GIT_OPTS}\s+push{END}")).expect("regex"));
static GH_PR_CREATE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"{BOUNDARY}gh{GH_OPTS}\s+pr\s+create{END}")).expect("regex")
});
static GH_PR_MERGE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"{BOUNDARY}gh{GH_OPTS}\s+pr\s+merge{END}")).expect("regex")
});
static PR_URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"https?://[^\s"'<>]+/pull/\d+"#).expect("regex"));
static PUSH_FAILED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^fatal:|^error:").expect("regex"));
static UPDATE_SUBTASK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|__)update_subtask$").expect("regex"));
static WAIT_FOR_ANSWER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|__)wait_for_answer$").expect("regex"));
/// `awm-gate` run by the native client (`client/awm.sh` / `awm.ps1`) or by the Node script.
static AWM_GATE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"awm-gate\.mjs|[/\\]awm\.(?:sh|ps1)["']?\s+awm-gate(?:[^\w-]|$)"#).expect("regex")
});
/// A push that was refused: by the remote, by a git hook or for missing rights.
static PUSH_REFUSED_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\[(?:remote )?rejected\]|failed to push|permission to \S+ denied|authentication failed|could not read (?:username|from remote)")
        .expect("regex")
});
/// The plugin's gate denied the command.
static GATE_DENIED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"AWM gate \(|push gate").expect("regex"));
/// Matches a Claude usage / rate limit in a result text or stderr.
pub static USAGE_LIMIT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)usage limit|rate limit|hit your .{0,40}limit|\b429\b").expect("regex")
});

/// Length of a heredoc match at the start of `s` (`<<-?[ \t]*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n[ \t]*\3[ \t]*(?=\n|$)`)
/// and the length of its header (kept in the output).
fn heredoc(s: &str) -> Option<(usize, usize)> {
    let b = s.as_bytes();
    let mut i = 2;
    if b.get(i) == Some(&b'-') {
        i += 1;
    }
    while matches!(b.get(i), Some(b' ' | b'\t')) {
        i += 1;
    }
    let quote = match b.get(i) {
        Some(&q @ (b'\'' | b'"')) => {
            i += 1;
            Some(q)
        }
        _ => None,
    };
    let w0 = i;
    while matches!(b.get(i), Some(c) if c.is_ascii_alphanumeric() || *c == b'_') {
        i += 1;
    }
    if i == w0 {
        return None;
    }
    let word = &s[w0..i];
    if let Some(q) = quote {
        if b.get(i) != Some(&q) {
            return None;
        }
        i += 1;
    }
    let hdr_end = i + s[i..].find('\n')?;
    // The terminator is on a line after the first body line: its `\n` is at index > hdr_end.
    let mut j = hdr_end + 1;
    while let Some(off) = s[j..].find('\n') {
        let nl = j + off;
        let line_start = nl + 1;
        let rest = &s[line_start..];
        let line = rest.split('\n').next().unwrap_or("");
        if line
            .trim_start_matches([' ', '\t'])
            .trim_end_matches([' ', '\t'])
            == word
        {
            return Some((line_start + line.len(), hdr_end));
        }
        j = line_start;
    }
    None
}

/// The command with quoted strings and heredoc bodies removed, so quoted text never matches.
pub fn blank_quoted(command: &str) -> String {
    let mut out = String::new();
    let mut i = 0;
    while i < command.len() {
        let s = &command[i..];
        let b = s.as_bytes();
        let hit: Option<(usize, String)> = if s.starts_with("<<") {
            heredoc(s).map(|(len, hdr)| (len, s[..hdr].to_string()))
        } else if let Some(r) = s.strip_prefix("@'") {
            r.find("'@").map(|p| (p + 4, "\"\"".to_string()))
        } else if let Some(r) = s.strip_prefix("@\"") {
            r.find("\"@").map(|p| (p + 4, "\"\"".to_string()))
        } else if b[0] == b'"' {
            dq_len(s).map(|len| (len, "\"\"".to_string()))
        } else if b[0] == b'\'' {
            s[1..].find('\'').map(|p| (p + 2, "\"\"".to_string()))
        } else {
            None
        };
        match hit {
            Some((len, rep)) => {
                out.push_str(&rep);
                i += len;
            }
            None => {
                let ch = s.chars().next().expect("non-empty");
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    out
}

/// Length of `"(?:\\.|[^"\\])*"` at the start of `s` (`.` does not match a newline).
fn dq_len(s: &str) -> Option<usize> {
    let mut it = s.char_indices().skip(1);
    while let Some((i, c)) = it.next() {
        match c {
            '"' => return Some(i + 1),
            '\\' => match it.next() {
                Some((_, '\n')) | None => return None,
                _ => {}
            },
            _ => {}
        }
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gate {
    None,
    Push,
    PrCreate,
    PrMerge,
}

/// Which gated step a shell command runs; quoted text never matches. Same as the plugin's `gateCommand`.
pub fn gate_command(command: &str) -> Gate {
    let text = blank_quoted(command);
    if GH_PR_MERGE_RE.is_match(&text) {
        Gate::PrMerge
    } else if GH_PR_CREATE_RE.is_match(&text) {
        Gate::PrCreate
    } else if GIT_PUSH_RE.is_match(&text) {
        Gate::Push
    } else {
        Gate::None
    }
}

pub fn is_git_commit(command: &str) -> bool {
    GIT_COMMIT_RE.is_match(command)
}

/// The stream-json `result` event (last line of a run).
#[derive(Debug, Clone, PartialEq)]
pub struct StreamResult {
    pub is_error: bool,
    pub subtype: Option<String>,
    pub text: String,
    /// HTTP status of the API error that ended the session.
    pub api_error_status: Option<i64>,
    pub cost_usd: Option<f64>,
    pub turns: Option<f64>,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum StreamEvent {
    Phase {
        phase: WorkerPhase,
        pr_url: Option<String>,
    },
    Progress {
        why: String,
    },
    GatesRejected {
        excerpt: String,
    },
    /// The session blocks in `wait_for_answer` (true) / got its answer or timed out (false).
    Wait {
        waiting: bool,
    },
    Result(StreamResult),
}

#[derive(Clone, Copy)]
enum Pending {
    Push,
    PrCreate,
    Gate,
    Commit,
    Wait,
}

const MAX_EXCERPT: usize = 500;

fn excerpt(text: &str) -> String {
    let t = text.trim();
    if t.chars().count() > MAX_EXCERPT {
        format!("{}…", t.chars().take(MAX_EXCERPT).collect::<String>())
    } else {
        t.to_string()
    }
}

/// Text of a `tool_result` content (a string or `[{type:'text', text}]`).
fn result_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(|c| c.get("text").and_then(Value::as_str))
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn phase(phase: WorkerPhase) -> StreamEvent {
    StreamEvent::Phase {
        phase,
        pr_url: None,
    }
}

/// Stateful parser of one Claude session's stream. Feed it every stdout line; lines that are not JSON are ignored.
#[derive(Default)]
pub struct StreamTracker {
    pending: HashMap<String, Pending>,
    pub pr_url: Option<String>,
    pub result: Option<StreamResult>,
    /// The usage limit in force: `resetsAt` (epoch seconds, 0 = not given) of the last `rate_limit_event`, when that
    /// one was `rejected`.
    pub limit_reset: Option<i64>,
    /// Tool calls seen (for the finish note when no result event came).
    pub tool_calls: u32,
}

impl StreamTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn feed(&mut self, line: &str) -> Vec<StreamEvent> {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            return vec![];
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            return vec![];
        };
        let mut events = vec![];
        let content = msg.pointer("/message/content").and_then(Value::as_array);
        match (msg.get("type").and_then(Value::as_str), content) {
            (Some("assistant"), Some(blocks)) => {
                for b in blocks
                    .iter()
                    .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_use"))
                {
                    self.on_tool_use(b, &mut events);
                }
            }
            (Some("user"), Some(blocks)) => {
                for b in blocks
                    .iter()
                    .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_result"))
                {
                    self.on_tool_result(b, &mut events);
                }
            }
            (Some("result"), _) => {
                let s = |k: &str| msg.get(k).and_then(Value::as_str).map(str::to_string);
                let n = |k: &str| msg.get(k).and_then(Value::as_f64).filter(|v| v.is_finite());
                let r = StreamResult {
                    is_error: msg.get("is_error") == Some(&Value::Bool(true)),
                    subtype: s("subtype"),
                    text: s("result").unwrap_or_default(),
                    api_error_status: msg.get("api_error_status").and_then(Value::as_i64),
                    cost_usd: n("total_cost_usd"),
                    turns: n("num_turns"),
                    session_id: s("session_id"),
                };
                self.result = Some(r.clone());
                events.push(StreamEvent::Result(r));
            }
            (Some("rate_limit_event"), _) => {
                let info = msg.get("rate_limit_info");
                let get = |k: &str| info.and_then(|i| i.get(k));
                self.limit_reset = (get("status").and_then(Value::as_str) == Some("rejected"))
                    .then(|| get("resetsAt").and_then(Value::as_i64).unwrap_or(0));
            }
            _ => {}
        }
        events
    }

    fn on_tool_use(&mut self, block: &Value, events: &mut Vec<StreamEvent>) {
        self.tool_calls += 1;
        let id = block.get("id").and_then(Value::as_str).unwrap_or("");
        let name = block.get("name").and_then(Value::as_str).unwrap_or("");
        let input = block.get("input");
        if UPDATE_SUBTASK_RE.is_match(name)
            && let Some(status) = input.and_then(|i| i.get("status")).and_then(Value::as_str)
        {
            events.push(StreamEvent::Progress {
                why: format!("subtask {status}"),
            });
            return;
        }
        let mut track = |p: Pending| {
            if !id.is_empty() {
                self.pending.insert(id.to_string(), p);
            }
        };
        if WAIT_FOR_ANSWER_RE.is_match(name) {
            events.push(StreamEvent::Wait { waiting: true });
            track(Pending::Wait);
            return;
        }
        if name != "Bash" {
            return;
        }
        let Some(command) = input.and_then(|i| i.get("command")).and_then(Value::as_str) else {
            return;
        };
        if is_git_commit(command) {
            events.push(StreamEvent::Progress {
                why: "git commit".into(),
            });
            track(Pending::Commit);
        }
        match gate_command(command) {
            Gate::Push => {
                events.push(phase(WorkerPhase::Gates));
                track(Pending::Push);
            }
            Gate::PrCreate => track(Pending::PrCreate),
            _ if AWM_GATE_RE.is_match(command) => {
                events.push(phase(WorkerPhase::Gates));
                track(Pending::Gate);
            }
            _ => {}
        }
    }

    fn on_tool_result(&mut self, block: &Value, events: &mut Vec<StreamEvent>) {
        let id = block
            .get("tool_use_id")
            .and_then(Value::as_str)
            .unwrap_or("");
        let Some(kind) = self.pending.remove(id) else {
            return;
        };
        let text = result_text(block.get("content"));
        let failed = block.get("is_error") == Some(&Value::Bool(true));
        match kind {
            Pending::Wait => events.push(StreamEvent::Wait { waiting: false }),
            Pending::Push => {
                // The command may chain other steps (`git commit ... && git push`): their failure is no refusal.
                if PUSH_REFUSED_RE.is_match(&text) || (failed && GATE_DENIED_RE.is_match(&text)) {
                    events.push(StreamEvent::GatesRejected {
                        excerpt: excerpt(&text),
                    });
                } else if !failed && !PUSH_FAILED_RE.is_match(&text) {
                    events.push(phase(WorkerPhase::Push));
                }
            }
            Pending::PrCreate if !failed => {
                if let Some(m) = PR_URL_RE.find(&text) {
                    let url = m.as_str().to_string();
                    self.pr_url = Some(url.clone());
                    events.push(StreamEvent::Phase {
                        phase: WorkerPhase::Pr,
                        pr_url: Some(url),
                    });
                }
            }
            _ => {}
        }
    }
}

/// Days since 1970-01-01 of a civil date (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468
}

/// Epoch seconds of `YYYY-MM-DDTHH:MM[:SS[.fff]][Z|+HH[:]MM]` (no zone = UTC, like a `Date` of a UTC machine).
fn parse_iso(s: &str) -> Option<i64> {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$")
            .expect("regex")
    });
    let c = RE.captures(s)?;
    let g = |i: usize| {
        c.get(i)
            .map_or(0, |m| m.as_str().parse::<i64>().unwrap_or(0))
    };
    let (mo, d, h, mi) = (g(2), g(3), g(4), g(5));
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 {
        return None;
    }
    let mut t = days_from_civil(g(1), mo, d) * 86400 + h * 3600 + mi * 60 + g(6);
    if let Some(z) = c.get(7).map(|m| m.as_str()).filter(|z| *z != "Z") {
        let digits: String = z[1..].chars().filter(char::is_ascii_digit).collect();
        let off = digits[..2].parse::<i64>().ok()? * 3600 + digits[2..].parse::<i64>().ok()? * 60;
        t -= if z.starts_with('-') { -off } else { off };
    }
    Some(t)
}

/// When a usage limit resets, as epoch seconds: `...usage limit reached|<epoch seconds>` or an ISO time after
/// "reset(s) at". `None` when none is found or it is not after `now_secs`.
pub fn parse_usage_reset(text: &str, now_secs: i64) -> Option<i64> {
    static EPOCH: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\|(\d{10})(?:[^\w]|$)").expect("regex"));
    static ISO: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)resets?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)")
            .expect("regex")
    });
    if let Some(c) = EPOCH.captures(text)
        && let Ok(at) = c[1].parse::<i64>()
        && at > now_secs
    {
        return Some(at);
    }
    ISO.captures(text)
        .and_then(|c| parse_iso(&c[1]))
        .filter(|at| *at > now_secs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tool(id: &str, name: &str, input: Value) -> String {
        json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":id,"name":name,"input":input}]}}).to_string()
    }
    fn bash(id: &str, cmd: &str) -> String {
        tool(id, "Bash", json!({ "command": cmd }))
    }
    fn result(id: &str, content: Value, is_error: bool) -> String {
        json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":id,"content":content,"is_error":is_error}]}}).to_string()
    }

    #[test]
    fn gate_command_classifies() {
        assert_eq!(gate_command("git push -u origin awm/x"), Gate::Push);
        assert_eq!(gate_command("cd w && git -C . push"), Gate::Push);
        assert_eq!(
            gate_command("gh pr create --base main --title t"),
            Gate::PrCreate
        );
        assert_eq!(gate_command("gh -R o/r pr merge 12"), Gate::PrMerge);
        assert_eq!(gate_command("git status"), Gate::None);
        assert_eq!(gate_command("echo \"git push\""), Gate::None);
        assert_eq!(gate_command("git commit -m 'then git push'"), Gate::None);
        assert_eq!(blank_quoted("cat <<EOF\ngit push\nEOF"), "cat <<EOF");
        assert_eq!(
            gate_command("cat <<'EOF'\ngit push\nEOF\ngit push"),
            Gate::Push
        );
        assert!(is_git_commit("git add -A && git commit -m x"));
        assert!(!is_git_commit("git commit-tree abc"));
    }

    #[test]
    fn push_and_pr() {
        let mut t = StreamTracker::new();
        assert_eq!(
            t.feed(&bash("1", "git push -u origin awm/x")),
            vec![phase(WorkerPhase::Gates)]
        );
        assert_eq!(
            t.feed(&result(
                "1",
                json!("To origin\n * [new branch] awm/x -> awm/x"),
                false
            )),
            vec![phase(WorkerPhase::Push)]
        );
        assert!(
            t.feed(&bash(
                "2",
                "gh pr create --base main --title \"T [awm:abc]\""
            ))
            .is_empty()
        );
        let url = "https://github.com/o/r/pull/42";
        assert_eq!(
            t.feed(&result(
                "2",
                json!([{"type":"text","text":"https://github.com/o/r/pull/42\n"}]),
                false
            )),
            vec![StreamEvent::Phase {
                phase: WorkerPhase::Pr,
                pr_url: Some(url.into())
            }]
        );
        assert_eq!(t.pr_url.as_deref(), Some(url));
    }

    #[test]
    fn rejected_push_and_gate_script() {
        let mut t = StreamTracker::new();
        t.feed(&bash("1", "git push"));
        assert_eq!(
            t.feed(&result("1", json!("AWM push gate: tests failed"), true)),
            vec![StreamEvent::GatesRejected {
                excerpt: "AWM push gate: tests failed".into()
            }]
        );
        t.feed(&bash("2", "git push"));
        assert!(matches!(
            t.feed(&result(
                "2",
                json!(" ! [rejected] main -> main (fetch first)"),
                false
            ))[0],
            StreamEvent::GatesRejected { .. }
        ));
        for command in [
            "node /p/scripts/awm-gate.mjs run",
            r#"sh "/p/client/awm.sh" awm-gate --step pr-merge"#,
            r#"powershell -NoProfile -File "C:\p\client\awm.ps1" awm-gate --step pr-merge"#,
        ] {
            assert_eq!(
                t.feed(&bash("3", command)),
                vec![phase(WorkerPhase::Gates)],
                "{command}"
            );
        }
        for command in ["grep awm-gate file", r#"sh "/p/client/awm.sh" awm-test"#] {
            assert!(t.feed(&bash("4", command)).is_empty(), "{command}");
        }
    }

    #[test]
    fn only_a_gate_or_push_refusal_is_a_rejected_push() {
        let push = "git commit -am x && git push -u origin awm/x";
        let feed = |text: &str, is_error: bool| {
            let mut t = StreamTracker::new();
            t.feed(&bash("1", push));
            t.feed(&result("1", json!(text), is_error))
        };
        for text in [
            "Exit code 128\nAuthor identity unknown\n\nfatal: unable to auto-detect email address",
            "Exit code 1\nnothing to commit, working tree clean",
        ] {
            assert!(feed(text, true).is_empty(), "{text}");
        }
        // `git push | tail` hides the exit code
        assert!(feed("fatal: unable to access 'https://x/'", false).is_empty());
        for text in [
            "AWM gate (push) for task #T 'x': 1 open question(s) to the human.",
            "Exit code 1\nhook failed\nerror: failed to push some refs to 'origin'",
            "Exit code 128\nremote: Permission to o/r.git denied to u.",
        ] {
            assert!(
                matches!(feed(text, true)[..], [StreamEvent::GatesRejected { .. }]),
                "{text}"
            );
        }
        // a commit subject that names the gate
        assert_eq!(
            feed("[awm/x abc] fix the push gate\nTo origin", false),
            vec![phase(WorkerPhase::Push)]
        );
    }

    #[test]
    fn progress_and_wait() {
        let mut t = StreamTracker::new();
        let p = |why: &str| vec![StreamEvent::Progress { why: why.into() }];
        assert_eq!(
            t.feed(&tool(
                "1",
                "mcp__plugin_awm_awm__update_subtask",
                json!({"subtaskId":"s","status":"done"})
            )),
            p("subtask done")
        );
        assert!(
            t.feed(&tool("2", "mcp__awm__update_subtask", json!({"title":"x"})))
                .is_empty()
        );
        assert_eq!(t.feed(&bash("3", "git commit -m \"x\"")), p("git commit"));
        assert!(
            t.feed(&tool("4", "Read", json!({"file_path":"/x"})))
                .is_empty()
        );
        assert_eq!(t.tool_calls, 4);
        assert_eq!(
            t.feed(&tool(
                "5",
                "mcp__plugin_awm_awm__wait_for_answer",
                json!({"questionId":"q"})
            )),
            vec![StreamEvent::Wait { waiting: true }]
        );
        assert_eq!(
            t.feed(&result("5", json!("{}"), false)),
            vec![StreamEvent::Wait { waiting: false }]
        );
    }

    #[test]
    fn result_event_and_garbage() {
        let mut t = StreamTracker::new();
        assert!(t.feed("not json").is_empty());
        assert!(t.feed("{broken").is_empty());
        let ev = t.feed(
            &json!({"type":"result","subtype":"success","is_error":false,"result":"done","total_cost_usd":1.25,"num_turns":7,"session_id":"s1"})
                .to_string(),
        );
        let r = StreamResult {
            is_error: false,
            subtype: Some("success".into()),
            text: "done".into(),
            api_error_status: None,
            cost_usd: Some(1.25),
            turns: Some(7.0),
            session_id: Some("s1".into()),
        };
        assert_eq!(ev, vec![StreamEvent::Result(r.clone())]);
        assert_eq!(t.result, Some(r));
    }

    #[test]
    fn fake_claude_fixture_emits_result_event() {
        // Guards the fixture the Node tests drive; the parser tests above use the same event shapes.
        let src = include_str!("../../../fixtures/fake-claude.mjs");
        assert!(
            src.contains("total_cost_usd"),
            "fixture still emits a result event"
        );
    }

    #[test]
    fn usage_limit() {
        let now = 1767225600; // 2026-01-01T00:00:00Z
        assert!(USAGE_LIMIT_RE.is_match("Claude AI usage limit reached|1767232800"));
        assert!(USAGE_LIMIT_RE.is_match("API Error: 429 rate limited"));
        assert!(!USAGE_LIMIT_RE.is_match("all good"));
        assert_eq!(
            parse_usage_reset("usage limit reached|1767232800", now),
            Some(1767232800)
        );
        assert_eq!(
            parse_usage_reset("limit resets at 2026-01-01T05:00:00Z", now),
            Some(now + 5 * 3600)
        );
        assert_eq!(
            parse_usage_reset("usage limit reached|1600000000", now),
            None
        );
        assert_eq!(parse_usage_reset("usage limit reached", now), None);
    }
}
