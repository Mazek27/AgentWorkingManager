//! What the skill commands share (`plugin/scripts/lib/cli.mjs`): argument parsing, the exit-code contract and the REST
//! reads. Exit 0 = done (result on stdout), 1 = bad usage or input (nothing sent), 2 = server, network or git error.

use std::io::Write;
use std::process::ExitCode;

use regex_lite::Regex;
use serde_json::{Map, Value};

use crate::api::{self, Request, api};
use crate::gates::GitError;
use crate::{env, js};

#[derive(Debug, Clone, PartialEq)]
pub enum CliError {
    /// `UsageError`: reported with the usage line, exit code 1.
    Usage(String),
    /// `GitError`: exit code 2, without the board's address.
    Git(String),
    /// Any other error: exit code 2.
    Other(String),
}

pub fn usage(msg: impl Into<String>) -> CliError {
    CliError::Usage(msg.into())
}

impl std::fmt::Display for CliError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CliError::Usage(m) | CliError::Git(m) | CliError::Other(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for CliError {}

impl From<api::Error> for CliError {
    fn from(err: api::Error) -> Self {
        CliError::Other(err.to_string())
    }
}

impl From<GitError> for CliError {
    fn from(err: GitError) -> Self {
        CliError::Git(err.0)
    }
}

/// The arguments after the command name (`process.argv.slice(2)`).
pub fn argv() -> Vec<String> {
    std::env::args_os()
        .skip(2)
        .map(|a| a.to_string_lossy().into_owned())
        .collect()
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Args {
    /// `_`: the tokens that are not flags.
    pub positional: Vec<String>,
    /// The given flags only: a string, or `true` for a boolean.
    pub flags: Map<String, Value>,
}

impl Args {
    /// The value of `--<name>`.
    pub fn get(&self, name: &str) -> Option<&str> {
        self.flags.get(name).and_then(Value::as_str)
    }

    /// True when the boolean `--<name>` was given.
    pub fn has(&self, name: &str) -> bool {
        self.flags.contains_key(name)
    }
}

/// `--name value` / `--name=value` for `values`, `--name` for `booleans`; other tokens (`-` too) are positional. A
/// token after a value flag is its value unless it starts with `--`. The last occurrence wins; an unknown flag and a
/// missing or empty value are usage errors.
pub fn parse_args(argv: &[String], values: &[&str], booleans: &[&str]) -> Result<Args, CliError> {
    let flag = Regex::new(r"^--([A-Za-z][0-9A-Za-z_-]*)(?:=((?s:.*)))?$").expect("a valid pattern");
    let mut out = Args::default();
    let mut tokens = argv.iter().peekable();
    while let Some(token) = tokens.next() {
        let Some(m) = flag.captures(token) else {
            if token.starts_with("--") {
                return Err(usage(format!("unknown argument {token}")));
            }
            out.positional.push(token.clone());
            continue;
        };
        let name = &m[1];
        let inline = m.get(2).map(|v| v.as_str().to_owned());
        let value = if booleans.contains(&name) {
            if inline.is_some() {
                return Err(usage(format!("--{name} takes no value")));
            }
            Value::Bool(true)
        } else if values.contains(&name) {
            let value = inline.or_else(|| tokens.next_if(|t| !t.starts_with("--")).cloned());
            match value.filter(|v| !v.is_empty()) {
                Some(value) => Value::String(value),
                None => return Err(usage(format!("--{name} needs a value"))),
            }
        } else {
            return Err(usage(format!("unknown argument {token}")));
        };
        out.flags.insert(name.to_owned(), value);
    }
    Ok(out)
}

/// One write to stdout, as it is. A closed stdout is ignored.
pub fn out(text: &str) {
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(text.as_bytes()).and_then(|()| out.flush());
}

/// One write to stderr, as it is. Not `eprint!`: it panics when stderr is closed.
pub fn err(text: &str) {
    let _ = std::io::stderr().write_all(text.as_bytes());
}

/// Runs `body(argv)` and prints its result: a string as is (plus a newline), anything else as one JSON line. An error
/// goes to stderr with the exit code of its kind.
pub fn run_cli(
    name: &str,
    usage: &str,
    body: impl FnOnce(&[String]) -> Result<Value, CliError>,
) -> ExitCode {
    match body(&argv()) {
        Ok(Value::String(text)) => out(&format!("{text}\n")),
        Ok(value) => out(&format!("{}\n", js::stringify(&value))),
        Err(CliError::Usage(msg)) => {
            err(&format!("{name}: {msg}\n{usage}\n"));
            return ExitCode::from(1);
        }
        Err(CliError::Git(msg)) => {
            err(&format!("{name}: {msg}\n"));
            return ExitCode::from(2);
        }
        Err(CliError::Other(msg)) => {
            err(&format!("{name}: {msg} (AWM at {})\n", env::base_url()));
            return ExitCode::from(2);
        }
    }
    ExitCode::SUCCESS
}

fn get(path: &str, timeout_ms: u64) -> Result<Value, api::Error> {
    api(
        "GET",
        path,
        Request {
            timeout_ms,
            ..Request::default()
        },
    )
}

/// The default timeout of the reads below.
pub const FETCH_TIMEOUT_MS: u64 = 10_000;

/// `GET /api/tasks/:id` without the embedded activity.
pub fn fetch_task(id: &str, timeout_ms: u64) -> Result<Value, api::Error> {
    let id = js::encode_uri_component(id);
    get(&format!("/api/tasks/{id}?activityLimit=0"), timeout_ms)
}

/// `GET /api/projects/:id`.
pub fn fetch_project(id: &str, timeout_ms: u64) -> Result<Value, api::Error> {
    let id = js::encode_uri_component(id);
    get(&format!("/api/projects/{id}"), timeout_ms)
}

/// `GET /api/tasks/:id/activity`: the newest 200 rows of the task and its subtasks, newest first.
pub fn fetch_task_activity(id: &str) -> Result<Value, api::Error> {
    let id = js::encode_uri_component(id);
    get(
        &format!("/api/tasks/{id}/activity?limit=200"),
        FETCH_TIMEOUT_MS,
    )
}

/// `--awm-url` sets `process.env.AWM_URL` in a script, so what it runs sees it.
fn inherit_awm_url(shell: &mut std::process::Command) {
    if let Some(url) = env::awm_url() {
        shell.env("AWM_URL", url);
    }
}

/// A root that the launcher set (marked with `AWM_OWN_PLUGIN_ROOT`) is for this client only, not for what it runs.
fn hide_launcher_root(shell: &mut std::process::Command) {
    let own = env::var("AWM_OWN_PLUGIN_ROOT");
    if !own.is_empty() && own == env::plugin_root() {
        shell.env_remove("CLAUDE_PLUGIN_ROOT");
        shell.env_remove("AWM_OWN_PLUGIN_ROOT");
    }
}

/// `spawn(command, { shell: true })`, and the name Node gives the shell.
pub fn shell(command: &str) -> (std::process::Command, String) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let comspec = crate::env::var("ComSpec");
        let file = if comspec.is_empty() {
            "cmd.exe".to_owned()
        } else {
            comspec
        };
        let name = file.rsplit('\\').next().unwrap_or_default();
        let mut shell = std::process::Command::new(&file);
        if name.eq_ignore_ascii_case("cmd") || name.eq_ignore_ascii_case("cmd.exe") {
            shell.raw_arg(format!("/d /s /c \"{command}\""));
        } else {
            shell.args(["-c", command]);
        }
        inherit_awm_url(&mut shell);
        hide_launcher_root(&mut shell);
        (shell, file)
    }
    #[cfg(not(windows))]
    {
        let file = if cfg!(target_os = "android") {
            "/system/bin/sh"
        } else {
            "/bin/sh"
        };
        let mut shell = std::process::Command::new(file);
        shell.args(["-c", command]);
        inherit_awm_url(&mut shell);
        hide_launcher_root(&mut shell);
        (shell, file.to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(argv: &[&str]) -> Result<Args, CliError> {
        let argv: Vec<String> = argv.iter().map(|&a| a.to_owned()).collect();
        parse_args(&argv, &["task", "base"], &["yes"])
    }

    #[test]
    fn arguments() {
        let args = parse(&[
            "--task",
            "a",
            "x",
            "--task=b=c\nd",
            "--yes",
            "-",
            "--base",
            "-",
        ]);
        let args = args.unwrap();
        assert_eq!(args.positional, ["x", "-"]);
        assert_eq!(
            Value::Object(args.flags),
            json!({"task": "b=c\nd", "yes": true, "base": "-"})
        );
        for (argv, msg) in [
            (&["--nope"][..], "unknown argument --nope"),
            (&["--"], "unknown argument --"),
            (&["--task"], "--task needs a value"),
            (&["--task", "--yes"], "--task needs a value"),
            (&["--task", ""], "--task needs a value"),
            (&["--task="], "--task needs a value"),
            (&["--yes=1"], "--yes takes no value"),
        ] {
            assert_eq!(parse(argv), Err(usage(msg)), "{argv:?}");
        }
    }
}
