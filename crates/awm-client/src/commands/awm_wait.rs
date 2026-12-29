//! `plugin/scripts/awm-wait.mjs`: one wait = one background command owned by the waiting agent. It ends when the thing
//! waited for does, and its last lines tell the agent the outcome and what to do next. Whatever ends it first sends the
//! one message `run` waits for, so `finish` runs once.
//! Exit: the command's code (signal: 128+n) | 0 condition met | 2 usage / unknown task or question | 3 timed out |
//! 4 pid gone without the status file | 5 stop requested | 6 parent process gone | 130 SIGINT | 143 SIGTERM.

use std::io;
use std::path::Path;
use std::process::{Command, ExitCode, ExitStatus};
use std::sync::mpsc::{self, Sender};
use std::time::{Duration, Instant};

use crate::cli::{self, CliError, usage};
use crate::env::var;
use crate::js;
use crate::lock::js_number;
use crate::park::release_wait;
use crate::park::{Mapping, Park, ParkRecord, Redactor, beat, claim_wait, find_agent, park};
use crate::proc::{kill_tree, pid_alive};
use crate::signals::{self, Signal};

const USAGE: &str = "usage: awm.sh awm-wait --timeout <sec> [--label <text>] [--resume <text>] [--agent <id>] [--task <id>] [--subtask <id>] <what>
  <what>: -- <command> [args...]
        | --status-file <path> [--pid <pid>]
        | --until-task <id> --status <s,...>
        | --question <id> --task <taskId>
  --label and --resume are shown on the shared board: put no secrets in them.";

const STATUSES: [&str; 5] = ["todo", "in_progress", "blocked", "in_review", "done"];
const KILL_GRACE: Duration = Duration::from_millis(3000);

/// What is waited for.
#[derive(Debug, Clone)]
enum What {
    Command(Vec<String>),
    File { path: String, pid: Option<i64> },
    Task { id: String, status: Vec<String> },
    Question { id: String, task: String },
}

struct Options {
    what: What,
    agent: String,
    mapping: Mapping,
    task: Option<String>,
    subtask: Option<String>,
    label: Option<String>,
    resume: Option<String>,
    /// Seconds.
    timeout: f64,
}

/// The end of a wait: the exit code, the outcome line, and whether the command is to be killed.
struct End {
    code: i32,
    outcome: String,
    kill: bool,
}

fn options(argv: &[String]) -> Result<Options, CliError> {
    let cut = argv.iter().position(|a| a == "--");
    let values = [
        "agent",
        "task",
        "subtask",
        "timeout",
        "label",
        "resume",
        "status-file",
        "pid",
        "until-task",
        "status",
        "question",
    ];
    let args = cli::parse_args(&argv[..cut.unwrap_or(argv.len())], &values, &[])?;
    let get = |name: &str| args.get(name).map(str::to_owned);
    let command = cut.map(|at| argv[at + 1..].to_vec());
    if let Some(unknown) = args.positional.first() {
        return Err(usage(format!("unknown argument {unknown}")));
    }
    let (file, until, question) = (get("status-file"), get("until-task"), get("question"));
    let forms = [
        command.is_some(),
        file.is_some(),
        until.is_some(),
        question.is_some(),
    ];
    if forms.iter().filter(|&&given| given).count() != 1 {
        return Err(usage(
            "give exactly one of --, --status-file, --until-task, --question",
        ));
    }
    if command.as_ref().is_some_and(Vec::is_empty) {
        return Err(usage("no command after --"));
    }
    let timeout = args.get("timeout").map_or(f64::NAN, js_number);
    // setTimeout holds at most 2^31 ms
    if !(timeout > 0.0 && timeout <= 2_147_483.0) {
        return Err(usage("--timeout <seconds> is required"));
    }
    let mut pid = None;
    if let Some(text) = args.get("pid") {
        if file.is_none() {
            return Err(usage("--pid needs --status-file"));
        }
        let n = js_number(text);
        if !(n.is_finite() && n.fract() == 0.0 && n > 0.0) {
            return Err(usage("--pid needs a process id"));
        }
        pid = Some(n as i64);
    }
    let status = get("status");
    if status.is_some() != until.is_some() {
        return Err(usage("--until-task and --status go together"));
    }
    let status: Vec<String> = status
        .map(|s| s.split(',').map(|s| js::trim(s).to_owned()).collect())
        .unwrap_or_default();
    if let Some(bad) = status.iter().find(|s| !STATUSES.contains(&s.as_str())) {
        return Err(usage(format!(
            "unknown status \"{bad}\" ({})",
            STATUSES.join(", ")
        )));
    }
    let agent = get("agent").unwrap_or_default();
    let mapping = if agent.is_empty() {
        Mapping::default()
    } else {
        find_agent(&agent)
    };
    let mut task = get("task");
    if question.is_some() && task.is_none() && js::truthy(&mapping.task_id) {
        task = Some(js::string(&mapping.task_id));
    }
    let what = if let Some(command) = command {
        What::Command(command)
    } else if let Some(path) = file {
        What::File { path, pid }
    } else if let Some(id) = until {
        What::Task { id, status }
    } else {
        let Some(task) = task.clone() else {
            return Err(usage("--question needs --task"));
        };
        let id = question.unwrap_or_default();
        What::Question { id, task }
    };
    Ok(Options {
        what,
        agent,
        mapping,
        task,
        subtask: get("subtask"),
        label: get("label"),
        resume: get("resume"),
        timeout,
    })
}

fn basename(path: &str) -> &str {
    let separator = |c| c == '/' || (cfg!(windows) && c == '\\');
    let path = path.trim_end_matches(separator);
    path.rsplit(separator).next().unwrap_or_default()
}

/// The program's name as far as it is safe to show: argv[0] may be `NAME_SECRET=x` (no shell).
fn program_name(cmd: &str) -> String {
    let name = basename(cmd);
    let plain = |c: char| c.is_ascii_alphanumeric() || "_.+-".contains(c);
    // the whole argv[0]: the basename of `NAME_SECRET=a/b` looks like a program
    if !cmd.contains('=') && !name.is_empty() && name.chars().all(plain) {
        js::slice(name, 40)
    } else {
        "command".to_owned()
    }
}

/// The park record's `kind` and `target`. It is shown on the shared board: never the arguments or a directory.
fn waited(o: &Options) -> (&'static str, String) {
    let (kind, target) = match &o.what {
        What::Command(command) => ("command", program_name(&command[0])),
        What::File { path, .. } => ("file", basename(path).to_owned()),
        What::Task { id, status } => ("task", format!("task {id} is {}", status.join(" or "))),
        What::Question { id, .. } => ("question", format!("question {id}")),
    };
    (kind, o.label.clone().unwrap_or(target))
}

/// `Number(process.env[name]) || fallback`, in milliseconds.
fn interval(name: &str, fallback: u64) -> Duration {
    let ms = js_number(&var(name));
    let ms = if ms >= 1.0 { ms as u64 } else { fallback };
    Duration::from_millis(ms)
}

fn after(started: Instant) -> String {
    let seconds = (started.elapsed().as_millis() + 500) / 1000;
    format!("after {seconds} s")
}

#[cfg(unix)]
fn signal_name(signal: i32) -> &'static str {
    let linux = cfg!(any(target_os = "linux", target_os = "android"));
    match signal {
        1 => "SIGHUP",
        2 => "SIGINT",
        3 => "SIGQUIT",
        4 => "SIGILL",
        5 => "SIGTRAP",
        6 => "SIGABRT",
        7 if linux => "SIGBUS",
        7 => "SIGEMT",
        8 => "SIGFPE",
        9 => "SIGKILL",
        10 if linux => "SIGUSR1",
        10 => "SIGBUS",
        11 => "SIGSEGV",
        12 if linux => "SIGUSR2",
        12 => "SIGSYS",
        13 => "SIGPIPE",
        14 => "SIGALRM",
        15 => "SIGTERM",
        24 => "SIGXCPU",
        25 => "SIGXFSZ",
        26 => "SIGVTALRM",
        27 => "SIGPROF",
        30 if linux => "SIGPWR",
        30 => "SIGUSR1",
        31 if linux => "SIGSYS",
        31 => "SIGUSR2",
        _ => "unknown signal",
    }
}

fn exit_of(status: ExitStatus, started: Instant) -> End {
    #[cfg(unix)]
    let signal = std::os::unix::process::ExitStatusExt::signal(&status);
    #[cfg(not(unix))]
    let signal: Option<i32> = None;
    let code = status
        .code()
        .unwrap_or_else(|| 128 + signal.unwrap_or_default());
    #[cfg(unix)]
    let by = signal.map_or_else(String::new, |s| format!(" ({})", signal_name(s)));
    #[cfg(not(unix))]
    let by = "";
    End {
        code,
        outcome: format!("exit {code}{by} {}", after(started)),
        kill: false,
    }
}

/// Node's `err.code` of a failed spawn. Not the error's own text: it may quote argv[0].
fn spawn_code(error: &io::Error) -> &'static str {
    use io::ErrorKind as Kind;
    match error.kind() {
        Kind::NotFound => "ENOENT",
        Kind::PermissionDenied => "EACCES",
        Kind::NotADirectory => "ENOTDIR",
        Kind::ArgumentListTooLong => "E2BIG",
        Kind::ExecutableFileBusy => "ETXTBSY",
        Kind::InvalidFilename => "ENAMETOOLONG",
        _ => "EUNKNOWN",
    }
}

/// Starts the command in its own process group (posix), so that the whole tree can be killed; its pid.
// shortcut: a process group, not a session as Node's `detached` (`setsid` needs `unsafe`): a command that reads the
// terminal of a wait started by hand is stopped by it.
fn run_command(command: &[String], started: Instant, ends: Sender<End>) -> Option<u32> {
    let mut spawn = Command::new(&command[0]);
    spawn.args(&command[1..]);
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut spawn, 0);
    match spawn.spawn() {
        Ok(mut child) => {
            let pid = child.id();
            // the wait also reaps the child, or its group would never look empty
            std::thread::spawn(move || match child.wait() {
                Ok(status) => drop(ends.send(exit_of(status, started))),
                Err(e) => cli::err(&format!("awm-wait: {e}\n")),
            });
            Some(pid)
        }
        Err(e) => {
            let name = program_name(&command[0]);
            let _ = ends.send(End {
                code: 127,
                outcome: format!("exit 127: {name} {}", spawn_code(&e)),
                kill: false,
            });
            None
        }
    }
}

/// One look at what is waited for: the exit code and the outcome when the wait is over.
fn check(what: &What, started: Instant) -> Option<(i32, String)> {
    let (id, fetched) = match what {
        What::Command(_) => return None,
        What::File { path, pid } => {
            let found = || {
                let outcome = format!("status file {path} exists {}", after(started));
                Some((0, outcome))
            };
            if Path::new(path).exists() {
                return found();
            }
            let pid = (*pid)?;
            if pid_alive(pid) {
                return None;
            }
            // the process may have written the file between the two looks
            if Path::new(path).exists() {
                return found();
            }
            let when = after(started);
            let outcome = format!("process {pid} is gone without the status file {path} {when}");
            return Some((4, outcome));
        }
        What::Task { id, .. } => (id, cli::fetch_task(id, cli::FETCH_TIMEOUT_MS)),
        What::Question { task, .. } => (task, cli::fetch_task(task, cli::FETCH_TIMEOUT_MS)),
    };
    let task = match fetched {
        Ok(task) => task,
        // the board refuses the request: waiting will not help. Anything else (down, 5xx, busy): keep polling.
        Err(e) => {
            let refused = e
                .status()
                .is_some_and(|s| (400..500).contains(&s) && s != 408 && s != 429);
            return refused.then(|| (2, e.to_string()));
        }
    };
    match what {
        What::Task { status, .. } => {
            let now = task["status"].as_str()?;
            status
                .iter()
                .any(|s| s == now)
                .then(|| (0, format!("task {id} is {now} {}", after(started))))
        }
        What::Question { id: question, .. } => {
            let found = task["questions"]
                .as_array()
                .and_then(|all| all.iter().find(|q| q["id"] == question.as_str()));
            let Some(q) = found else {
                return Some((2, format!("unknown question {question} on task {id}")));
            };
            match q["status"].as_str() {
                Some("answered") => Some((0, format!("answered: {}", js::string(&q["answer"])))),
                Some("cancelled") => {
                    Some((0, format!("cancelled: question {}", js::string(&q["id"]))))
                }
                _ => None,
            }
        }
        _ => None,
    }
}

fn heartbeats(agent: String, mapping: Mapping, ends: Sender<End>) {
    let every = interval("AWM_WAIT_HEARTBEAT_MS", 5 * 60 * 1000);
    let session = mapping.session_id.unwrap_or_default();
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(every);
            let Some(control) = beat(&agent, &session) else {
                continue;
            };
            if js::truthy(&control["stopRequested"]) {
                let reason = &control["stopReason"];
                let why = if js::truthy(reason) {
                    format!(": {}", js::string(reason))
                } else {
                    String::new()
                };
                let _ = ends.send(End {
                    code: 5,
                    outcome: format!("stop requested{why}"),
                    kill: true,
                });
            }
        }
    });
}

/// Starts everything that can end the wait, and gives the first end.
fn wait(o: &Options, started: Instant) -> (End, Option<u32>, Option<Park>) {
    let (ends, ended) = mpsc::channel();
    let on_signal = ends.clone();
    let watched = signals::watch(move |signal| {
        let (code, how) = match signal {
            Signal::Interrupt => (130, "interrupted (SIGINT)"),
            Signal::Terminate => (143, "terminated (SIGTERM)"),
        };
        let _ = on_signal.send(End {
            code,
            outcome: format!("{how} {}", after(started)),
            kill: true,
        });
    });
    if let Err(e) = watched {
        cli::err(&format!("awm-wait: no signal handling ({e})\n"));
    }
    // shortcut: no parent check on Windows (std has no parent pid): an orphaned wait there runs until its timeout.
    #[cfg(unix)]
    let parent = std::os::unix::process::parent_id();

    let mut parked = None;
    if !o.agent.is_empty() {
        let (kind, target) = waited(o);
        // in the background: a slow board must not delay the command
        parked = Some(park(
            "awm-wait",
            ParkRecord {
                agent: o.agent.clone(),
                mapping: o.mapping.clone(),
                task: o.task.clone(),
                subtask: o.subtask.clone(),
                kind: kind.to_owned(),
                target,
                resume: o.resume.clone(),
                deadline: js::now_ms() + (o.timeout * 1000.0) as i64,
            },
        ));
        heartbeats(o.agent.clone(), o.mapping.clone(), ends.clone());
    }

    let mut child = None;
    if let What::Command(command) = &o.what {
        child = run_command(command, started, ends.clone());
    } else {
        let fallback = match o.what {
            What::File { .. } => 1000,
            _ => 15_000,
        };
        let every = interval("AWM_WAIT_POLL_MS", fallback);
        let (what, ends) = (o.what.clone(), ends.clone());
        // a thread of its own: a slow answer must not delay the timeout
        std::thread::spawn(move || {
            loop {
                if let Some((code, outcome)) = check(&what, started) {
                    let _ = ends.send(End {
                        code,
                        outcome,
                        kill: false,
                    });
                    return;
                }
                std::thread::sleep(every);
            }
        });
    }

    let deadline = started + Duration::from_secs_f64(o.timeout);
    let look = interval("AWM_WAIT_PARENT_MS", 2000);
    let end = loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if let Ok(end) = ended.recv_timeout(left.min(look)) {
            break end;
        }
        let gone = |code, how: &str| End {
            code,
            outcome: format!("{how} {}", after(started)),
            kill: true,
        };
        if Instant::now() >= deadline {
            break gone(3, "timed out");
        }
        #[cfg(unix)]
        if std::os::unix::process::parent_id() != parent {
            break gone(6, "parent process gone");
        }
    };
    (end, child, parked)
}

pub fn run() -> ExitCode {
    let started = Instant::now();
    let o = match options(&cli::argv()) {
        Ok(o) => o,
        Err(e) => {
            cli::err(&format!("awm-wait: {e}\n{USAGE}\n"));
            return ExitCode::from(2);
        }
    };
    if !o.agent.is_empty()
        && let Some(other) = claim_wait(&o.agent)
    {
        cli::err(&format!(
            "awm-wait: this agent already waits (pid {other}); one wait per agent\n"
        ));
        return ExitCode::from(2);
    }
    let redactor = Redactor::new(&o.agent, &o.mapping);
    let (end, child, parked) = wait(&o, started);

    if end.kill
        && let Some(pid) = child
    {
        kill_tree(pid, KILL_GRACE);
    }
    if let Some(parked) = parked {
        parked.end();
    }
    if !o.agent.is_empty() {
        release_wait(&o.agent);
    }
    // the command's output may not end with a newline
    let newline = if matches!(o.what, What::Command(_)) {
        "\n"
    } else {
        ""
    };
    let resume = o.resume.map_or_else(String::new, |r| format!("{r}\n"));
    cli::out(&redactor.redact(&format!("{newline}{}\n{resume}", end.outcome)));
    // not ExitCode: a command's code on Windows does not fit a byte
    std::process::exit(end.code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn program_names() {
        assert_eq!(program_name("/usr/bin/node"), "node");
        assert_eq!(program_name("dir/g++/"), "g++");
        for hidden in ["A=b", "A=b/c", "/x/a b", "/"] {
            assert_eq!(program_name(hidden), "command", "{hidden}");
        }
    }
}
