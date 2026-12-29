//! `awm-test.mjs`: runs a test / lint / typecheck / check command, parses what failed (and which tests passed only on
//! a retry) and reports it to the board (`POST /api/tasks/:id/checks`). A board error is a warning; the exit code is
//! always the command's own (1 for bad usage). Unlike the script it masks secrets in what the board gets.

use std::io::{Read, Write};
use std::process::{ExitCode, Stdio};
use std::sync::{Mutex, PoisonError};
use std::time::Instant;

use regex_lite::Regex;
use serde_json::{Map, Value, json};

use crate::api::{Request, api};
use crate::cli::{self, Args, CliError, parse_args, usage};
use crate::park::{Mapping, Redactor, find_agent};
use crate::secrets::agent_headers;
use crate::{env, js};

const USAGE: &str = "usage: node awm-test.mjs <test|lint|typecheck|check> --task <taskId> [--agent <agentId>] [--subtask <id>] [--cwd <dir>] [--awm-url <url>] [--no-report] [-- <command...>]";
const KINDS: [&str; 4] = ["test", "lint", "typecheck", "check"];
const MAX_ITEMS: usize = 200;
const MESSAGE_MAX: usize = 2000;
const NAME_MAX: usize = 500;
const COMMAND_MAX: usize = 1000;
const OUTPUT_KEEP: usize = 2_000_000;

/// JavaScript's `.`, `\s` and `\S` for the line patterns below.
fn re(pattern: &str) -> Regex {
    let space = "\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
    let p = pattern
        .replace("DOT", "[^\n\r\u{2028}\u{2029}]")
        .replace(r"\s", &format!("[{space}]"))
        .replace(r"\S", &format!("[^{space}]"));
    Regex::new(&p).expect("a valid pattern")
}

fn strip_ansi(s: &str) -> String {
    let ansi = Regex::new(r"\x1b\[[0-9;]*[A-Za-z]").expect("a valid pattern");
    ansi.replace_all(s, "").into_owned()
}

/// Absolute, for `path.relative`: against the process's directory, `.` and `..` resolved.
fn resolve(path: &str) -> String {
    let full = if std::path::Path::new(path).is_absolute() {
        js::join(&[path])
    } else {
        let here = std::env::current_dir().unwrap_or_default();
        js::join(&[&here.to_string_lossy(), path])
    };
    full.trim_end_matches(std::path::is_separator).to_owned()
}

/// A path relative to `cwd` when it lies inside it, with forward slashes.
fn rel_file(file: &str, cwd: &str) -> Option<String> {
    if file.is_empty() {
        return None;
    }
    let mut rel = file.to_owned();
    if std::path::Path::new(file).has_root() && !cwd.is_empty() {
        let (from, to) = (resolve(cwd), resolve(file));
        let base: Vec<&str> = from.split(std::path::is_separator).collect();
        let parts: Vec<&str> = to.split(std::path::is_separator).collect();
        let same = |a: &str, b: &str| {
            if cfg!(windows) {
                a.eq_ignore_ascii_case(b)
            } else {
                a == b
            }
        };
        let inside = parts.len() >= base.len() && base.iter().zip(&parts).all(|(a, b)| same(a, b));
        if inside {
            let rest = parts[base.len()..].join("/");
            if !rest.starts_with("..") {
                rel = rest;
            }
        }
    }
    Some(rel.replace('\\', "/"))
}

#[derive(Default, Clone)]
struct Failure {
    file: Option<String>,
    name: String,
    message: Option<String>,
}

struct VitestRun {
    total: usize,
    failures: Vec<Failure>,
    retried: Vec<Value>,
}

/// The vitest JSON (the json reporter, or lib/vitest-reporter.mjs with `retryCount`); `None` = not that shape.
fn parse_vitest_json(text: &str, cwd: &str, mask: &Redactor) -> Option<VitestRun> {
    let data = js::parse(text)?;
    let mut run = VitestRun {
        total: 0,
        failures: Vec::new(),
        retried: Vec::new(),
    };
    for file in data["testResults"].as_array()? {
        let rel = rel_file(file["name"].as_str().unwrap_or_default(), cwd);
        let tests = file["assertionResults"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        for t in tests {
            let status = t["status"].as_str().unwrap_or_default();
            if matches!(status, "skipped" | "pending" | "todo") {
                continue;
            }
            run.total += 1;
            let name = [&t["fullName"], &t["title"]]
                .into_iter()
                .find(|v| js::truthy(v))
                .map_or_else(|| "(unnamed)".to_owned(), js::string);
            if status == "failed" {
                let message = t["failureMessages"]
                    .as_array()
                    .map(|m| m.iter().map(js::string).collect::<Vec<_>>().join("\n"))
                    .unwrap_or_default();
                let message = strip_ansi(&message);
                run.failures.push(Failure {
                    file: rel.clone(),
                    name,
                    message: (!message.is_empty())
                        .then(|| js::clip(&mask.redact(&message), MESSAGE_MAX)),
                });
            } else if status == "passed"
                && (t["retryCount"].as_f64().is_some_and(|n| n > 0.0) || t["flaky"] == true)
            {
                run.retried.push(json!({
                    "file": rel.clone().unwrap_or_default(),
                    "name": name,
                }));
            }
        }
        if file["status"] == "failed" && !tests.iter().any(|t| t["status"] == "failed") {
            // The file failed without a failing test (import error, syntax error).
            let message = &file["message"];
            let message = if js::truthy(message) {
                js::clip(&mask.redact(&strip_ansi(&js::string(message))), MESSAGE_MAX)
            } else {
                String::new()
            };
            run.failures.push(Failure {
                file: rel,
                name: "(test file failed to run)".to_owned(),
                message: (!message.is_empty()).then_some(message),
            });
        }
    }
    run.failures.truncate(MAX_ITEMS);
    run.retried.truncate(MAX_ITEMS);
    Some(run)
}

/// The failures of the lines `parse` recognizes, without repeats.
fn scan(output: &str, parse: impl Fn(&str) -> Option<Failure>) -> Vec<Failure> {
    let mut seen = std::collections::HashSet::new();
    strip_ansi(output)
        .split('\n')
        .filter_map(parse)
        .filter(|f| seen.insert((f.file.clone().unwrap_or_default(), f.name.clone())))
        .take(MAX_ITEMS)
        .collect()
}

/// vitest text output: ` FAIL  file > suite > test` lines.
fn parse_vitest_text(output: &str, _: &Redactor) -> Vec<Failure> {
    let line = re(r"^\s*FAIL\s+(\S+?)(?:\s+>\s+(DOT+?))?(?:\s+\d+ms)?\s*$");
    scan(output, |raw| {
        let m = line.captures(raw)?;
        Some(Failure {
            file: Some(m[1].to_owned()),
            name: m.get(2).map_or(&m[1], |g| g.as_str()).to_owned(),
            message: None,
        })
    })
}

/// `pnpm check` (scripts/check-consistency.mjs): `error: ...` lines.
fn parse_check_output(output: &str, mask: &Redactor) -> Vec<Failure> {
    let line = re(r"^\s*error:\s*(DOT+?)\s*$");
    scan(output, |raw| {
        let m = line.captures(raw)?;
        let error = mask.redact(&m[1]);
        Some(Failure {
            file: None,
            name: js::clip(&error, 200),
            message: Some(js::clip(&error, MESSAGE_MAX)),
        })
    })
}

/// Biome diagnostics: `path/file.ts:12:3 lint/style/useConst ━━━` (also format, assist, parse).
fn parse_biome_output(output: &str, _: &Redactor) -> Vec<Failure> {
    let line =
        re(r"^\s*(\S+?):(\d+):(\d+)\s+((?:lint|format|assist|parse|organizeImports|check)\S*)");
    scan(output, |raw| {
        let m = line.captures(raw)?;
        Some(Failure {
            file: Some(m[1].to_owned()),
            name: format!("{} {}:{}:{}", &m[4], &m[1], &m[2], &m[3]),
            message: None,
        })
    })
}

/// tsc: `file(12,3): error TS2322: msg` and the pretty form `file:12:3 - error TS2322: msg`.
fn parse_tsc_output(output: &str, mask: &Redactor) -> Vec<Failure> {
    let plain = re(r"^\s*(DOT+?)\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*(DOT*)$");
    let pretty = re(r"^\s*(DOT+?):(\d+):(\d+)\s+-\s+error\s+(TS\d+):\s*(DOT*)$");
    scan(output, |raw| {
        let m = plain.captures(raw).or_else(|| pretty.captures(raw))?;
        Some(Failure {
            file: Some(m[1].to_owned()),
            name: format!("{} {}:{}:{}", &m[4], &m[1], &m[2], &m[3]),
            message: Some(js::clip(&mask.redact(&m[5]), MESSAGE_MAX)),
        })
    })
}

type Parser = fn(&str, &Redactor) -> Vec<Failure>;

/// Failures of a run from its text output (first parser of the kind that finds something).
fn parse_text_failures(kind: &str, output: &str, cwd: &str, mask: &Redactor) -> Vec<Failure> {
    let parsers: &[Parser] = match kind {
        "check" => &[parse_check_output, parse_biome_output, parse_tsc_output],
        "lint" => &[parse_biome_output, parse_check_output, parse_tsc_output],
        "typecheck" => &[parse_tsc_output, parse_biome_output],
        _ => &[parse_vitest_text, parse_tsc_output],
    };
    for parse in parsers {
        let mut found = parse(output, mask);
        if !found.is_empty() {
            for f in &mut found {
                if let Some(file) = f.file.take() {
                    f.file = rel_file(&file, cwd);
                }
            }
            return found;
        }
    }
    Vec::new()
}

struct Finished<'a> {
    kind: &'a str,
    command: &'a str,
    exit_code: i32,
    output: &'a str,
    duration_ms: u64,
    cwd: &'a str,
    reporter_json: Option<&'a str>,
    subtask_id: Option<&'a str>,
    /// On purpose not in awm-test.mjs: every text of the check is masked, and before it is clipped.
    mask: &'a Redactor,
}

fn failure_json(f: Failure) -> Value {
    let mut o = Map::new();
    if let Some(file) = f.file {
        o.insert("file".to_owned(), file.into());
    }
    o.insert("name".to_owned(), f.name.into());
    if let Some(message) = f.message {
        o.insert("message".to_owned(), message.into());
    }
    Value::Object(o)
}

/// The check body of a finished run.
fn build_check(run: &Finished) -> Value {
    let passed = run.exit_code == 0;
    let parsed = run
        .reporter_json
        .filter(|_| run.kind == "test")
        .and_then(|j| parse_vitest_json(j, run.cwd, run.mask));
    let (mut failures, mut retried, total) = match parsed {
        Some(p) => (p.failures, p.retried, Some(p.total)),
        None if !passed => (
            parse_text_failures(run.kind, run.output, run.cwd, run.mask),
            Vec::new(),
            None,
        ),
        None => (Vec::new(), Vec::new(), None),
    };
    if !passed && failures.is_empty() {
        let text = run.mask.redact_tail(&strip_ansi(run.output));
        let lines: Vec<&str> = js::trim(&text).split('\n').collect();
        let tail = js::clip(
            &lines[lines.len().saturating_sub(20)..].join("\n"),
            MESSAGE_MAX,
        );
        failures = vec![Failure {
            file: None,
            name: format!("exit code {}", run.exit_code),
            message: (!tail.is_empty()).then_some(tail),
        }];
    }
    // The names of a check or lint run are lines of any program: only those of tests may keep words.
    let mask_name = |name: &str| match run.kind {
        "test" => run.mask.redact_name(name),
        _ => run.mask.redact(name),
    };
    let failures: Vec<Value> = failures
        .into_iter()
        .take(MAX_ITEMS)
        .map(|mut f| {
            let name = if f.name.is_empty() {
                "(unnamed)"
            } else {
                &f.name
            };
            f.name = js::clip(&mask_name(name), NAME_MAX);
            f.file = f.file.map(|file| run.mask.redact(&file));
            failure_json(f)
        })
        .collect();
    // The same mask: the board knows a flaky test by its file and name.
    for test in &mut retried {
        test["file"] = run.mask.redact(&js::string(&test["file"])).into();
        test["name"] = mask_name(&js::string(&test["name"])).into();
    }
    let mut body = Map::new();
    let mut put = |key: &str, value: Value| body.insert(key.to_owned(), value);
    if let Some(id) = run.subtask_id {
        put("subtaskId", id.into());
    }
    put("kind", run.kind.into());
    put("status", if passed { "passed" } else { "failed" }.into());
    put(
        "command",
        js::clip(&run.mask.redact(run.command), COMMAND_MAX).into(),
    );
    put("durationMs", run.duration_ms.into());
    if let Some(total) = total {
        put("total", total.into());
    }
    put("failures", failures.into());
    put("retriedPass", retried.into());
    Value::Object(body)
}

/// The awm reporter for a vitest command that sets no reporter of its own; `None` = run the command as it is.
fn with_reporter(command: &str, plugin_root: &str) -> Option<String> {
    let has = |p: &str| Regex::new(p).expect("a valid pattern").is_match(command);
    if !has(r"\bvitest\b") || has(r"--reporter\b") || plugin_root.is_empty() {
        return None;
    }
    let reporter = js::join(&[plugin_root, "scripts", "lib", "vitest-reporter.mjs"]);
    if !std::path::Path::new(&reporter).is_file() {
        return None;
    }
    let quoted = js::stringify(&Value::from(reporter));
    Some(format!("{command} --reporter=default --reporter={quoted}"))
}

fn quote(token: &str) -> String {
    let plain = !token.is_empty()
        && token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_@%+=:,./-".contains(c));
    if plain {
        token.to_owned()
    } else {
        js::stringify(&Value::from(token))
    }
}

/// The last `keep` UTF-16 units.
fn keep_tail(text: &mut String, keep: usize) {
    let mut units = 0;
    for (at, c) in text.char_indices().rev() {
        units += c.len_utf16();
        if units > keep {
            text.drain(..at + c.len_utf8());
            return;
        }
    }
}

/// The end of the last whole character: the rest of a character cut between two chunks waits for the next one.
fn whole_chars(bytes: &[u8]) -> usize {
    for back in 1..=bytes.len().min(3) {
        let at = bytes.len() - back;
        let width = match bytes[at] {
            0x80..=0xbf => continue,
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xff => 4,
            _ => 1,
        };
        return if width > back { at } else { bytes.len() };
    }
    bytes.len()
}

/// Streams one pipe of the child through and keeps its text.
fn pass_on(mut from: impl Read, mut to: impl Write, kept: &Mutex<String>) {
    let keep = |bytes: &[u8]| {
        let mut kept = kept.lock().unwrap_or_else(PoisonError::into_inner);
        kept.push_str(&String::from_utf8_lossy(bytes));
        // A unit takes at most 3 bytes, so this trims rarely enough to stay linear.
        if kept.len() > OUTPUT_KEEP * 4 {
            keep_tail(&mut kept, OUTPUT_KEEP);
        }
    };
    let mut chunk = [0; 16 * 1024];
    let mut held = Vec::new();
    loop {
        let n = match from.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        // A closed stdout does not stop the command.
        let _ = to.write_all(&chunk[..n]).and_then(|()| to.flush());
        held.extend_from_slice(&chunk[..n]);
        let whole = whole_chars(&held);
        keep(&held[..whole]);
        held.drain(..whole);
    }
    keep(&held);
}

/// Runs the command in a shell: `(exit code, output)`.
fn run_command(command: &str, cwd: &str, envs: &[(&str, String)]) -> (i32, String) {
    let (mut shell, file) = cli::shell(command);
    shell
        .current_dir(cwd)
        .envs(envs.iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::inherit())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match shell.spawn() {
        Ok(child) => child,
        Err(e) => {
            let why = if e.kind() == std::io::ErrorKind::NotFound {
                "ENOENT".to_owned()
            } else {
                e.to_string()
            };
            return (127, format!("\nspawn {file} {why}"));
        }
    };
    let kept = Mutex::new(String::new());
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    std::thread::scope(|scope| {
        if let Some(out) = stdout {
            scope.spawn(|| pass_on(out, std::io::stdout(), &kept));
        }
        if let Some(err) = stderr {
            scope.spawn(|| pass_on(err, std::io::stderr(), &kept));
        }
    });
    let code = match child.wait() {
        // No code: ended by a signal.
        Ok(status) => status.code().unwrap_or(128),
        Err(_) => 1,
    };
    let mut output = kept.into_inner().unwrap_or_else(PoisonError::into_inner);
    keep_tail(&mut output, OUTPUT_KEEP);
    (code, output)
}

/// `mkdtempSync(join(tmpdir(), 'awm-test-'))`: a new directory only this user can read.
fn temp_dir() -> std::io::Result<std::path::PathBuf> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let name = format!("awm-test-{}-{nanos:x}", std::process::id());
    let dir = std::env::temp_dir().join(name);
    builder.create(&dir)?;
    Ok(dir)
}

struct Cli {
    kind: String,
    command: String,
    args: Args,
}

fn parse_cli(argv: &[String]) -> Result<Cli, CliError> {
    let split = argv.iter().position(|a| a == "--");
    let own = &argv[..split.unwrap_or(argv.len())];
    let rest = split.map_or(&[][..], |i| &argv[i + 1..]);
    let args = parse_args(
        own,
        &["task", "agent", "subtask", "cwd", "awm-url"],
        &["no-report"],
    )?;
    let kind = args.positional.first().cloned().unwrap_or_default();
    if !KINDS.contains(&kind.as_str()) {
        return Err(usage(format!(
            "the first argument must be one of {}",
            KINDS.join(", ")
        )));
    }
    if let Some(extra) = args.positional.get(1) {
        return Err(usage(format!("unexpected argument {extra}")));
    }
    if !args.has("no-report") && args.get("task").is_none() {
        return Err(usage("--task is required (or pass --no-report)"));
    }
    let command = if rest.is_empty() {
        match kind.as_str() {
            "lint" => "pnpm lint".to_owned(),
            "check" => "pnpm check".to_owned(),
            _ => return Err(usage(format!("{kind} needs the command after --"))),
        }
    } else {
        rest.iter().map(|t| quote(t)).collect::<Vec<_>>().join(" ")
    };
    Ok(Cli {
        kind,
        command,
        args,
    })
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// The `, reported check ...` end of the last line.
fn report(task: &str, agent_id: &str, body: Value) -> String {
    let headers = agent_headers(agent_id, "")
        .into_iter()
        .map(|(n, v)| (n.to_owned(), v))
        .collect();
    let request = Request {
        body: Some(body),
        headers,
        timeout_ms: 10_000,
    };
    let path = format!("/api/tasks/{}/checks", js::encode_uri_component(task));
    match api("POST", &path, request) {
        Ok(res) => {
            let id = &res["check"]["id"];
            let id = if id.is_null() {
                "?".to_owned()
            } else {
                js::string(id)
            };
            let flaky = res["flaky"].as_array().map_or(0, Vec::len);
            let flaky = if flaky > 0 {
                format!(" ({flaky} flaky)")
            } else {
                String::new()
            };
            format!(", reported check {id}{flaky}")
        }
        Err(e) => format!(", NOT reported ({e})"),
    }
}

/// For `examples/probe`: the functions awm-test.mjs exports, `None` = another name.
#[doc(hidden)]
pub fn probe(name: &str, args: &[Value]) -> Option<Result<Value, String>> {
    let s = |i: usize| args.get(i).and_then(Value::as_str).unwrap_or_default();
    let list = |i: usize| -> Vec<String> {
        let list = args.get(i).and_then(Value::as_array);
        list.into_iter().flatten().map(js::string).collect()
    };
    let mask = Redactor::new("", &Mapping::default());
    let failures = |found: Vec<Failure>| found.into_iter().map(failure_json).collect();
    Some(Ok(match name {
        "relFile" => json!(rel_file(s(0), s(1))),
        "parseVitestJson" => {
            let text = match &args[0] {
                Value::String(s) => s.clone(),
                v => js::stringify(v),
            };
            parse_vitest_json(&text, s(1), &mask).map_or(Value::Null, |r| {
                let found: Value = failures(r.failures);
                json!({ "total": r.total, "failures": found, "retriedPass": r.retried })
            })
        }
        "parseVitestText" => failures(parse_vitest_text(s(0), &mask)),
        "parseCheckOutput" => failures(parse_check_output(s(0), &mask)),
        "parseBiomeOutput" => failures(parse_biome_output(s(0), &mask)),
        "parseTscOutput" => failures(parse_tsc_output(s(0), &mask)),
        "parseTextFailures" => failures(parse_text_failures(s(0), s(1), s(2), &mask)),
        "buildCheck" => {
            let o = &args[0];
            build_check(&Finished {
                kind: o["kind"].as_str().unwrap_or_default(),
                command: o["command"].as_str().unwrap_or_default(),
                exit_code: o["exitCode"].as_i64().unwrap_or_default() as i32,
                output: o["output"].as_str().unwrap_or_default(),
                duration_ms: o["durationMs"].as_f64().unwrap_or_default().round() as u64,
                cwd: o["cwd"].as_str().unwrap_or_default(),
                reporter_json: o["reporterJson"].as_str().filter(|j| !j.is_empty()),
                subtask_id: o["subtaskId"].as_str().filter(|s| !s.is_empty()),
                mask: &mask,
            })
        }
        "withReporter" => {
            json!(with_reporter(s(0), &env::plugin_root()).unwrap_or_else(|| s(0).to_owned()))
        }
        "parseCli" => {
            return Some(match parse_cli(&list(0)) {
                Ok(cli) => {
                    let mut args = cli.args.flags;
                    args.insert("_".to_owned(), json!(cli.args.positional));
                    Ok(json!({ "kind": cli.kind, "command": cli.command, "args": args }))
                }
                Err(e) => Err(e.to_string()),
            });
        }
        _ => return None,
    }))
}

pub fn run() -> ExitCode {
    let Cli {
        kind,
        command,
        args,
    } = match parse_cli(&cli::argv()) {
        Ok(parsed) => parsed,
        Err(e) => {
            cli::err(&format!("awm-test: {e}\n{USAGE}\n"));
            return ExitCode::from(1);
        }
    };
    let mut envs: Vec<(&str, String)> = Vec::new();
    if let Some(url) = args.get("awm-url") {
        env::set_awm_url(url);
    }
    let cwd = match args.get("cwd") {
        Some(cwd) => cwd.to_owned(),
        None => std::env::current_dir()
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or_default(),
    };
    let agent_id = args
        .get("agent")
        .map(str::to_owned)
        .unwrap_or_else(|| env::var("AWM_AGENT_ID"));

    let mut tmp = None;
    let mut runnable = command.clone();
    if kind == "test"
        && let Some(with) = with_reporter(&command, &env::plugin_root())
    {
        let dir = match temp_dir() {
            Ok(dir) => dir,
            Err(e) => {
                cli::err(&format!("awm-test: no temporary directory: {e}\n"));
                return ExitCode::from(1);
            }
        };
        let file = dir.join("report.json");
        envs.push(("AWM_TEST_REPORT_FILE", file.to_string_lossy().into_owned()));
        tmp = Some((dir, file));
        runnable = with;
    }
    let started = Instant::now();
    let (exit_code, output) = run_command(&runnable, &cwd, &envs);
    let duration_ms = (started.elapsed().as_secs_f64() * 1000.0).round() as u64;
    let reporter_json = tmp
        .as_ref()
        .and_then(|(_, file)| env::read_text(&file.to_string_lossy()));
    if let Some((dir, _)) = &tmp {
        let _ = std::fs::remove_dir_all(dir);
    }

    let body = build_check(&Finished {
        kind: &kind,
        command: &command,
        exit_code,
        output: &output,
        duration_ms,
        cwd: &cwd,
        reporter_json: reporter_json.as_deref().filter(|j| !j.is_empty()),
        subtask_id: args.get("subtask"),
        mask: &Redactor::new(&agent_id, &find_agent(&agent_id)),
    });
    let count = |key: &str| body[key].as_array().map_or(0, Vec::len);
    let parts = [
        format!("{kind} {}", body["status"].as_str().unwrap_or_default()),
        plural(count("failures"), "failure", "failures"),
        plural(count("retriedPass"), "retried pass", "retried passes"),
    ]
    .join(" ");
    let tail = match args.get("task") {
        Some(task) if !args.has("no-report") => report(task, &agent_id, body),
        _ => String::new(),
    };
    cli::err(&format!("awm-test: {parts}{tail}\n"));
    match u8::try_from(exit_code) {
        Ok(code) => ExitCode::from(code),
        // A Windows exit code does not fit `ExitCode`; all output is written by now.
        Err(_) => std::process::exit(exit_code),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_character_cut_between_chunks_is_kept_whole() {
        struct Bytes(Vec<u8>);
        impl Read for Bytes {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let n = usize::from(!self.0.is_empty());
                buf[..n].copy_from_slice(&self.0[..n]);
                self.0.drain(..n);
                Ok(n)
            }
        }
        let text = "a ą € 😀";
        let mut through = Vec::new();
        let kept = Mutex::new(String::new());
        let mut bytes = text.as_bytes().to_vec();
        bytes.push(0xc4);
        pass_on(Bytes(bytes.clone()), &mut through, &kept);
        assert_eq!(through, bytes);
        assert_eq!(kept.into_inner().unwrap(), format!("{text}\u{fffd}"));
    }

    #[test]
    fn the_tail_counts_utf16_units() {
        let mut text = "ab😀c".to_owned();
        keep_tail(&mut text, 3);
        assert_eq!(text, "😀c");
        keep_tail(&mut text, 9);
        assert_eq!(text, "😀c");
    }

    #[cfg(unix)]
    #[test]
    fn files_are_relative_inside_the_cwd_only() {
        assert_eq!(rel_file("/repo/a/b.ts", "/repo").unwrap(), "a/b.ts");
        assert_eq!(rel_file("/repo/a/../b.ts", "/repo/").unwrap(), "b.ts");
        assert_eq!(rel_file("/repo2/a.ts", "/repo").unwrap(), "/repo2/a.ts");
        assert_eq!(rel_file("src\\a.ts", "/repo").unwrap(), "src/a.ts");
        assert_eq!(rel_file("/a.ts", "/").unwrap(), "a.ts");
        assert_eq!(rel_file("", "/repo"), None);
    }
}
