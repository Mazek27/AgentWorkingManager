//! `test-parsers.mjs`: which test runner a shell command runs, and the counts in a runner's output. Pure, no I/O.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex_lite::{Captures, Regex};
use serde_json::Value;

use crate::git_command::blank_quoted;
use crate::js;

/// The members of JavaScript's `\s`, for a character class (regex-lite's `\s` is ASCII only).
const SPACES: &str = "\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

/// A pattern of the JavaScript source: `\s` and `\S` get JavaScript's meaning.
fn re(pattern: &str) -> Regex {
    let p = pattern
        .replace(r"[^\s", &format!("[^{SPACES}"))
        .replace(r"[\s", &format!("[{SPACES}"))
        .replace(r"\s", &format!("[{SPACES}]"))
        .replace(r"\S", &format!("[^{SPACES}]"));
    Regex::new(&p).expect("a valid pattern")
}

macro_rules! regex {
    ($pattern:expr) => {{
        static RE: LazyLock<Regex> = LazyLock::new(|| re($pattern));
        &*RE
    }};
}

/// Same command boundaries as the git / gh matchers, plus `/` (node_modules/.bin/vitest).
const BOUNDARY: &str = ";&|({`/";

static RUNNERS: LazyLock<[(&str, Regex); 5]> = LazyLock::new(|| {
    let runner = |word: &str| {
        re(&format!(
            r"(?:^|[\s;&|({{`/])(?:{word})(?:[^A-Za-z0-9_.-]|$)"
        ))
    };
    [
        ("vitest", runner("vitest")),
        ("jest", runner("jest")),
        ("pytest", runner(r"pytest|py\.test")),
        ("go", runner(r"go\s+test")),
        ("cargo", runner(r"cargo(?:\s+\+\S+)?\s+test")),
    ]
});

fn word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `test`, `test:x`, but not `testing` or `test-x`.
fn starts_with_word(token: &str, word: &str, joins: &str) -> bool {
    token
        .strip_prefix(word)
        .is_some_and(|rest| !rest.starts_with(|c| word_char(c) || joins.contains(c)))
}

/// `-r`, `--filter`, `--workspace=x`.
fn is_option(token: &str) -> bool {
    let Some(name) = token.strip_prefix('-') else {
        return false;
    };
    let name = name.strip_prefix('-').unwrap_or(name);
    let (name, value) = match name.split_once('=') {
        Some((name, value)) => (name, Some(value)),
        None => (name, None),
    };
    !name.is_empty()
        && name.chars().all(|c| word_char(c) || c == '-')
        && value.is_none_or(|v| !v.is_empty())
}

/// `pnpm|npm|yarn [options] [run [options]] test[:x]`. The JavaScript regex needs a lookahead, so: the tokens after
/// the package manager run through the same states.
fn is_npm_test(text: &str) -> bool {
    ["pnpm", "npm", "yarn"].iter().any(|pm| {
        text.match_indices(pm).any(|(at, _)| {
            let before = text[..at].chars().next_back();
            let rest = &text[at + pm.len()..];
            before.is_none_or(|c| js::is_space(c) || BOUNDARY.contains(c))
                && rest.starts_with(js::is_space)
                && runs_test(rest)
        })
    })
}

fn runs_test(rest: &str) -> bool {
    // [expects an option, `run` or `test`; may be the value of an option], before and after `run`.
    let mut before = [true, false];
    let mut after = [false, false];
    for token in rest.split(js::is_space).filter(|t| !t.is_empty()) {
        if (before[0] || after[0]) && starts_with_word(token, "test", "-") {
            return true;
        }
        let value = !token.starts_with([';', '&', '|', '-'])
            && !starts_with_word(token, "run", ":-")
            && !starts_with_word(token, "test", ":-");
        let option = is_option(token);
        let next_after = [
            (after[0] && option)
                || (after[1] && value)
                || (before[0] && token == "run")
                || (before[0] && token == "run-script"),
            after[0] && option,
        ];
        before = [
            (before[0] && option) || (before[1] && value),
            before[0] && option,
        ];
        after = next_after;
        if !(before[0] || before[1] || after[0] || after[1]) {
            return false;
        }
    }
    false
}

/// The test runner a shell command runs: `vitest` | `jest` | `pytest` | `go` | `cargo` | `npm-script`, or `""`.
/// Quoted text and heredoc bodies never match.
pub fn detect_runner(command: &str) -> &'static str {
    if command.is_empty() {
        return "";
    }
    let text = blank_quoted(command);
    for (name, re) in RUNNERS.iter() {
        if re.is_match(&text) {
            return name;
        }
    }
    if is_npm_test(&text) { "npm-script" } else { "" }
}

/// The text without ANSI escapes and with `\r\n` / lone `\r` turned into `\n`.
pub fn strip_ansi(text: &str) -> String {
    // CSI (colours, cursor) and OSC (hyperlinks, titles) escape sequences.
    static ANSI: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
            .expect("a valid pattern")
    });
    ANSI.replace_all(text, "")
        .replace("\r\n", "\n")
        .replace('\r', "\n")
}

/// The text the parsers read: JavaScript's `^`, `$` and `.` also end a line at U+2028 / U+2029.
fn lines_of(text: &str) -> String {
    strip_ansi(text).replace(['\u{2028}', '\u{2029}'], "\n")
}

/// The counts of a run. `unit` is `tests` or `packages`.
#[derive(Debug, Clone, PartialEq)]
pub struct TestRun {
    pub runner: String,
    pub passed: u64,
    pub failed: u64,
    pub skipped: u64,
    pub duration_sec: Option<f64>,
    pub failures: Vec<String>,
    pub unit: &'static str,
}

impl TestRun {
    fn new(runner: &str, unit: &'static str) -> TestRun {
        TestRun {
            runner: runner.to_owned(),
            passed: 0,
            failed: 0,
            skipped: 0,
            duration_sec: None,
            failures: Vec::new(),
            unit,
        }
    }

    /// Wall time of parallel runs (`pnpm -r`: one summary per package): the longest one, not the sum.
    fn max_duration(&mut self, s: f64) {
        self.duration_sec = Some(self.duration_sec.unwrap_or(0.0).max(s));
    }

    fn add_duration(&mut self, s: f64) {
        self.duration_sec = Some(self.duration_sec.unwrap_or(0.0) + s);
    }
}

fn count(digits: &str) -> u64 {
    // Only digits: a parse fails when the number does not fit.
    digits.parse().unwrap_or(u64::MAX)
}

fn number(digits: &str) -> f64 {
    digits.parse().unwrap_or_default()
}

fn group<'a>(m: &Captures<'a>, i: usize) -> &'a str {
    m.get(i).map_or("", |g| g.as_str())
}

/// Group 1 of every match.
fn all(re: &Regex, text: &str) -> Vec<String> {
    re.captures_iter(text)
        .map(|m| group(&m, 1).to_owned())
        .collect()
}

/// Counts of `<n> <word>` segments (`3 failed | 751 passed`, `1 failed, 40 passed`), by word.
fn segments(text: &str) -> HashMap<String, u64> {
    let mut out: HashMap<String, u64> = HashMap::new();
    for m in regex!(r"(\d+)\s+([a-z]+(?: fail)?)").captures_iter(text) {
        let sum = out.entry(group(&m, 2).to_owned()).or_default();
        *sum = sum.saturating_add(count(group(&m, 1)));
    }
    out
}

fn total(s: &HashMap<String, u64>, words: &[&str]) -> u64 {
    words.iter().fold(0, |sum, w| {
        sum.saturating_add(s.get(*w).copied().unwrap_or(0))
    })
}

fn add(r: &mut TestRun, passed: u64, failed: u64, skipped: u64) {
    r.passed = r.passed.saturating_add(passed);
    r.failed = r.failed.saturating_add(failed);
    r.skipped = r.skipped.saturating_add(skipped);
}

/// vitest: `Tests  3 failed | 751 passed | 2 skipped (756)`, `Duration  12.34s`; failures ` FAIL  file > name` / `×`.
fn parse_vitest(text: &str) -> Option<TestRun> {
    let sums = all(
        regex!(
            r"(?m)(?:^|\s)Tests\s+(\d+\s+[a-z]+(?: fail)?(?:\s*\|\s*\d+\s+[a-z]+(?: fail)?)*)\s*\(\d+\)\s*$"
        ),
        text,
    );
    if sums.is_empty() {
        return None;
    }
    let mut r = TestRun::new("vitest", "tests");
    for m in &sums {
        let s = segments(m);
        add(
            &mut r,
            total(&s, &["passed"]),
            total(&s, &["failed"]),
            total(&s, &["skipped", "todo"]),
        );
    }
    add_seconds(
        &mut r,
        regex!(r"(?m)(?:^|\s)Duration\s+(\d+(?:\.\d+)?)\s*(ms|s)\b"),
        text,
    );
    r.failures = all(regex!(r"(?m)(?:^|\s)FAIL\s+(\S.*?)\s*$"), text);
    if r.failures.is_empty() {
        r.failures = all(
            regex!(r"(?m)^.*?\s×\s+(.+?)(?:\s+\d+(?:\.\d+)?m?s)?\s*$"),
            text,
        );
    }
    Some(r)
}

/// `<number> ms|s` durations, the longest.
fn add_seconds(r: &mut TestRun, re: &Regex, text: &str) {
    for m in re.captures_iter(text) {
        let value = number(group(&m, 1));
        r.max_duration(if group(&m, 2) == "ms" {
            value / 1000.0
        } else {
            value
        });
    }
}

/// jest: `Tests:       1 failed, 2 skipped, 40 passed, 43 total`, `Time:        3.2 s`; failures `● Suite › name`.
fn parse_jest(text: &str) -> Option<TestRun> {
    let sums = all(regex!(r"(?m)(?:^|\s)Tests:\s+(.*?\d+ total)\s*$"), text);
    if sums.is_empty() {
        return None;
    }
    let mut r = TestRun::new("jest", "tests");
    for m in &sums {
        let s = segments(m);
        add(
            &mut r,
            total(&s, &["passed"]),
            total(&s, &["failed"]),
            total(&s, &["skipped", "todo", "pending"]),
        );
    }
    add_seconds(
        &mut r,
        regex!(r"(?m)(?:^|\s)Time:\s+(\d+(?:\.\d+)?)\s*(ms|s)\b"),
        text,
    );
    r.failures = all(regex!(r"(?m)^\s*●\s+(.+?)\s*$"), text);
    r.failures
        .retain(|name| !starts_with_word(name, "Console", ""));
    Some(r)
}

/// pytest: `=== 3 failed, 120 passed, 2 skipped in 4.56s ===` (also -q without `=`); failures `FAILED <nodeid>`.
fn parse_pytest(text: &str) -> Option<TestRun> {
    let re = regex!(
        r"(?m)(?:^|[\s=])((?:\d+ (?:failed|passed|skipped|errors?|xfailed|xpassed|deselected|warnings?|rerun)(?:, )?)+) in (\d+(?:\.\d+)?)s\b"
    );
    let mut r = TestRun::new("pytest", "tests");
    let mut found = false;
    for m in re.captures_iter(text) {
        found = true;
        let s = segments(group(&m, 1));
        add(
            &mut r,
            total(&s, &["passed", "xpassed"]),
            total(&s, &["failed", "error", "errors"]),
            total(&s, &["skipped", "xfailed"]),
        );
        r.max_duration(number(group(&m, 2)));
    }
    r.failures = all(regex!(r"(?m)^(?:FAILED|ERROR) (\S+)"), text);
    found.then_some(r)
}

/// go: `--- PASS|FAIL|SKIP: Name` lines (go test -v) when present, else the package lines `ok  pkg 0.01s` /
/// `FAIL pkg 0.02s` (unit `packages`). Durations come from the package lines.
fn parse_go(text: &str) -> Option<TestRun> {
    // Subtests are not counted: their parent test carries the verdict.
    let tests: Vec<(&str, &str)> = regex!(r"(?m)^\s*--- (PASS|FAIL|SKIP): (\S+)")
        .captures_iter(text)
        .map(|m| (group(&m, 1), group(&m, 2)))
        .filter(|(_, name)| !name.contains('/'))
        .collect();
    let pkgs: Vec<Captures> =
        regex!(r"(?m)^(ok|FAIL)\s+(\S+)\s+(?:(\d+(?:\.\d+)?)s\b|\(cached\)|\[[^\]\n]*\])")
            .captures_iter(text)
            .collect();
    if tests.is_empty() && pkgs.is_empty() {
        return None;
    }
    let mut r = TestRun::new(
        "go",
        if tests.is_empty() {
            "packages"
        } else {
            "tests"
        },
    );
    for m in pkgs.iter().filter(|m| m.get(3).is_some()) {
        r.add_duration(number(group(m, 3)));
    }
    let failed_pkgs: Vec<String> = pkgs
        .iter()
        .filter(|m| group(m, 1) == "FAIL")
        .map(|m| group(m, 2).to_owned())
        .collect();
    if tests.is_empty() {
        r.passed = (pkgs.len() - failed_pkgs.len()) as u64;
        r.failed = failed_pkgs.len() as u64;
        r.failures = failed_pkgs;
        return Some(r);
    }
    for (verdict, name) in tests {
        match verdict {
            "PASS" => r.passed += 1,
            "SKIP" => r.skipped += 1,
            _ => {
                r.failed += 1;
                r.failures.push(name.to_owned());
            }
        }
    }
    // A package that failed without a failing test (build or setup failure) still makes the run red.
    if r.failed == 0 && !failed_pkgs.is_empty() {
        r.failed = failed_pkgs.len() as u64;
        r.failures = failed_pkgs;
    }
    Some(r)
}

/// cargo: every `test result: ok|FAILED. N passed; M failed; K ignored; ... finished in 0.03s`; failures `test x ... FAILED`.
fn parse_cargo(text: &str) -> Option<TestRun> {
    let re = regex!(
        r"test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;[^\n]*?finished in (\d+(?:\.\d+)?)s"
    );
    let mut r = TestRun::new("cargo", "tests");
    let mut found = false;
    for m in re.captures_iter(text) {
        found = true;
        add(
            &mut r,
            count(group(&m, 1)),
            count(group(&m, 2)),
            count(group(&m, 3)),
        );
        r.add_duration(number(group(&m, 4)));
    }
    r.failures = all(regex!(r"(?m)^test (\S+) \.\.\. FAILED\s*$"), text);
    found.then_some(r)
}

/// A compile / build failure of `go test` or `cargo test` (no test ran, so no summary): a red run, else `None`.
pub fn parse_compile_failure(text: &str, runner: &str) -> Option<TestRun> {
    let clean = lines_of(text);
    let line = match runner {
        "cargo" => {
            let m = regex!(r"(?m)^(error(?:\[E\d+\])?: .+|error: could not compile .+)$")
                .captures(&clean)?;
            (regex!(r"(?m)^error\[E\d+\]").is_match(&clean) || clean.contains("could not compile"))
                .then(|| group(&m, 1))
        }
        "go" => {
            let m = regex!(
                r"(?m)^(?:FAIL\s+\S+\s+\[(?:build|setup) failed\]|(?:vet: .+)|(?:\S+\.go:\d+(?::\d+)?: .+))$"
            )
            .find(&clean)?;
            (regex!(r"(?m)^#\s+\S+").is_match(&clean)
                || regex!(r"\[(?:build|setup) failed\]").is_match(&clean))
            .then(|| m.as_str())
        }
        _ => None,
    }?;
    let mut r = TestRun::new(runner, "tests");
    r.failed = 1;
    r.failures = vec![format!("build failed: {}", js::trim(line))];
    Some(r)
}

/// The test counts in a command's output, or `None` when no runner summary is found. Every parser is tried; the
/// summaries are summed and `runner` names the ones found (`vitest+jest`). go package lines alone count packages and
/// are ignored next to another runner's test counts.
pub fn parse_test_output(text: &str) -> Option<TestRun> {
    let clean = lines_of(text);
    if js::trim(&clean).is_empty() {
        return None;
    }
    let parsers = [
        parse_vitest,
        parse_jest,
        parse_pytest,
        parse_go,
        parse_cargo,
    ];
    let mut found: Vec<TestRun> = parsers.iter().filter_map(|p| p(&clean)).collect();
    if found.len() > 1 {
        found.retain(|r| r.unit == "tests");
    }
    let names: Vec<&str> = found.iter().map(|r| r.runner.as_str()).collect();
    let mut out = TestRun::new(&names.join("+"), found.first()?.unit);
    let mut seen = std::collections::HashSet::new();
    for r in &found {
        add(&mut out, r.passed, r.failed, r.skipped);
        if let Some(s) = r.duration_sec {
            out.max_duration(s);
        }
        for f in &r.failures {
            let f = js::trim(f);
            if !f.is_empty() && seen.insert(f) {
                out.failures.push(f.to_owned());
            }
        }
    }
    Some(out)
}

/// True for a green run: no failures and at least one passed test (or package).
pub fn is_green(r: &TestRun) -> bool {
    r.failed == 0 && r.passed > 0
}

const FAILURES_MAX: usize = 5;
const FAILURE_NAME_MAX: usize = 200;

/// `String(Number(sec.toFixed(sec < 1 ? 2 : 1)))`.
fn duration_text(sec: f64) -> String {
    let digits: u8 = if sec < 1.0 { 2 } else { 1 };
    // An exact tie (x.25, x.125) goes up in JavaScript and to even in Rust.
    let halves = sec * f64::from(2u8 << digits);
    let tie = halves.fract() == 0.0 && halves % 2.0 != 0.0;
    let sec = if tie { sec.next_up() } else { sec };
    let fixed = format!("{sec:.*}", usize::from(digits));
    js::stringify(&Value::from(number(&fixed)))
}

/// One line: `tests: 751 passed, 3 failed, 2 skipped (12.3 s) — vitest` (skipped / duration only when known).
pub fn format_summary(r: &TestRun) -> String {
    let skipped = if r.skipped > 0 {
        format!(", {} skipped", r.skipped)
    } else {
        String::new()
    };
    let time = r
        .duration_sec
        .map(|s| format!(" ({} s)", duration_text(s)))
        .unwrap_or_default();
    format!(
        "{}: {} passed, {} failed{skipped}{time} — {}",
        r.unit, r.passed, r.failed, r.runner
    )
}

/// The board note: the summary line, plus `Failures:` with at most 5 names and `- … N more`.
pub fn format_note(r: &TestRun) -> String {
    let mut lines = vec![format_summary(r)];
    if !r.failures.is_empty() {
        lines.push("Failures:".to_owned());
        for f in r.failures.iter().take(FAILURES_MAX) {
            lines.push(format!("- {}", js::clip(f, FAILURE_NAME_MAX)));
        }
        if r.failures.len() > FAILURES_MAX {
            lines.push(format!("- … {} more", r.failures.len() - FAILURES_MAX));
        }
    }
    lines.join("\n")
}
