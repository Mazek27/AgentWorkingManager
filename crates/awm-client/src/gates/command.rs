//! Runs a build or test command of the gates.

use std::io::{ErrorKind, PipeReader, Read};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex, PoisonError, mpsc};
use std::time::{Duration, Instant};

use regex_lite::Regex;
use serde_json::{Value, json};

use super::findings::DETAIL_MAX;
use super::wait_until;
use crate::js;

const OUTPUT_LINES: usize = 60;
const OUTPUT_CHARS: usize = 4000;
/// Output kept while a command runs, in UTF-16 units.
const BUFFER_CHARS: usize = 256 * 1024;
const DEFAULT_TIMEOUT_SEC: f64 = 600.0;
/// From SIGTERM to SIGKILL, and from there to the answer in any case.
const KILL_GRACE: Duration = Duration::from_secs(2);

// TODO(AWM-916): replace with test_parsers::strip_ansi.
fn strip_ansi(text: &str) -> String {
    let ansi = Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
        .expect("a constant pattern");
    ansi.replace_all(text, "")
        .replace("\r\n", "\n")
        .replace('\r', "\n")
}

/// The last 60 lines / 4000 characters of `text`, without ANSI escapes and blank lines at the end.
pub fn output_tail(text: &str) -> String {
    let text = strip_ansi(text);
    let mut lines: Vec<&str> = text
        .trim_end_matches(js::is_space)
        .rsplit('\n')
        .take(OUTPUT_LINES)
        .collect();
    lines.reverse();
    let units: Vec<u16> = lines.join("\n").encode_utf16().collect();
    String::from_utf16_lossy(&units[units.len().saturating_sub(OUTPUT_CHARS)..])
}

/// The end of a command's output.
#[derive(Default)]
struct Output {
    units: Vec<u16>,
    /// Bytes of a character whose rest has not come yet.
    partial: Vec<u8>,
}

impl Output {
    fn push(&mut self, bytes: &[u8]) {
        self.partial.extend_from_slice(bytes);
        let cut = self.partial.utf8_chunks().last().map_or(0, |chunk| {
            let rest = chunk.invalid();
            match std::str::from_utf8(rest) {
                Err(e) if e.error_len().is_none() => rest.len(),
                _ => 0,
            }
        });
        let rest = self.partial.split_off(self.partial.len() - cut);
        self.units
            .extend(String::from_utf8_lossy(&self.partial).encode_utf16());
        self.partial = rest;
        if self.units.len() > 2 * BUFFER_CHARS {
            self.units.drain(..self.units.len() - BUFFER_CHARS);
        }
    }

    fn text(&self) -> String {
        let from = self.units.len().saturating_sub(BUFFER_CHARS);
        String::from_utf16_lossy(&self.units[from..]) + &String::from_utf8_lossy(&self.partial)
    }
}

/// Collects the output; the receiver hears when every process has closed the pipe.
fn collect(mut pipe: PipeReader) -> (Arc<Mutex<Output>>, mpsc::Receiver<()>) {
    let output = Arc::new(Mutex::new(Output::default()));
    let (tx, closed) = mpsc::channel();
    let kept = Arc::clone(&output);
    std::thread::spawn(move || {
        let mut chunk = [0; 65_536];
        loop {
            match pipe.read(&mut chunk) {
                Ok(n) if n > 0 => kept
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .push(&chunk[..n]),
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                _ => break,
            }
        }
        let _ = tx.send(());
    });
    (output, closed)
}

/// `command` in the shell Node's `shell: true` takes, as the leader of its own process group on POSIX.
fn shell(command: &str) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut shell = Command::new(std::env::var_os("ComSpec").unwrap_or("cmd.exe".into()));
        shell
            .raw_arg(format!("/d /s /c \"{command}\""))
            .creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        shell
    }
    #[cfg(not(windows))]
    {
        let mut shell = Command::new("/bin/sh");
        shell.args(["-c", command]);
        std::os::unix::process::CommandExt::process_group(&mut shell, 0);
        shell
    }
}

/// Node's text for a shell that did not start.
fn spawn_error(e: &std::io::Error) -> String {
    let shell = if cfg!(windows) { "cmd.exe" } else { "/bin/sh" };
    match e.kind() {
        ErrorKind::NotFound => format!("spawn {shell} ENOENT"),
        ErrorKind::PermissionDenied => format!("spawn {shell} EACCES"),
        ErrorKind::NotADirectory => "spawn ENOTDIR".to_owned(),
        ErrorKind::ArgumentListTooLong => "spawn E2BIG".to_owned(),
        _ => format!("spawn {e}"),
    }
}

/// SIGTERM or SIGKILL to the whole process group; on Windows the shell alone ends, at once.
fn kill_tree(child: &mut Child, force: bool) {
    #[cfg(unix)]
    {
        use rustix::process::{Pid, Signal, kill_process, kill_process_group};
        let signal = if force { Signal::KILL } else { Signal::TERM };
        let pid = Pid::from_child(child);
        if kill_process_group(pid, signal).is_err() {
            let _ = kill_process(pid, signal);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = force;
        let _ = child.kill();
    }
}

/// `SIGKILL` out of std's `signal: 9 (SIGKILL)`, which knows the numbers of the platform.
fn signal_name(status: ExitStatus) -> String {
    let text = status.to_string();
    let name = text.split(['(', ')']).nth(1).unwrap_or("a signal");
    name.to_owned()
}

/// Runs `command` in a shell in `cwd` with `CI=1`, at most `timeout_sec` (default 600) seconds, and until every process
/// that holds its output has ended. `{gate, status: pass | fail, detail, output}`; whatever goes wrong is a `fail`.
pub fn run_command_gate(gate: &str, command: &str, cwd: &str, timeout_sec: Option<f64>) -> Value {
    let limit = timeout_sec
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(DEFAULT_TIMEOUT_SEC);
    let started = Instant::now();
    let answer = |status: &str, detail: String, buffer: &str| {
        // TODO(AWM-916): for the `test` gate `<format_summary(parse_test_output(buffer))>; ` comes before the detail.
        json!({
            "gate": gate,
            "status": status,
            "detail": js::clip(&detail, DETAIL_MAX),
            "output": output_tail(buffer),
        })
    };
    let not_started = |why: &str| answer("fail", format!("could not start: {why}"), "");
    if command.is_empty() {
        return not_started("The argument 'file' cannot be empty. Received ''");
    }
    // One pipe for both, so the lines keep their order.
    let spawned = std::io::pipe().and_then(|(reader, writer)| {
        let child = shell(command)
            .current_dir(cwd)
            .env("CI", "1")
            .stdin(Stdio::null())
            .stdout(writer.try_clone()?)
            .stderr(writer)
            .spawn()?;
        Ok((child, reader))
    });
    let (mut child, reader) = match spawned {
        Ok(spawned) => spawned,
        Err(e) => return not_started(&spawn_error(&e)),
    };
    let (output, closed) = collect(reader);

    let mut is_closed = false;
    // Ended = the output is closed and the shell is gone, like Node's `close`.
    let mut ended = |child: &mut Child, within: Duration| {
        let until = Instant::now() + within;
        is_closed =
            is_closed || closed.recv_timeout(within) != Err(mpsc::RecvTimeoutError::Timeout);
        if is_closed {
            wait_until(child, until)
        } else {
            None
        }
    };
    // `setTimeout` takes 1 ms for what does not fit into 31 bits.
    let limit_ms = Some((limit * 1000.0) as u64).filter(|ms| (1..1 << 31).contains(ms));
    let status = ended(&mut child, Duration::from_millis(limit_ms.unwrap_or(1)));
    if status.is_none() {
        kill_tree(&mut child, false);
        if ended(&mut child, KILL_GRACE).is_none() {
            kill_tree(&mut child, true);
            ended(&mut child, KILL_GRACE);
        }
    }
    let buffer = output.lock().unwrap_or_else(PoisonError::into_inner).text();
    let Some(status) = status else {
        let limit = js::string(&limit.into());
        return answer("fail", format!("timed out after {limit} s"), &buffer);
    };
    let seconds = (started.elapsed().as_millis() as f64 / 1000.0).round();
    let (word, how) = match status.code() {
        Some(0) => ("pass", "exit 0".to_owned()),
        Some(code) => ("fail", format!("exit {code}")),
        None => ("fail", format!("killed by {}", signal_name(status))),
    };
    answer(word, format!("{how} in {seconds} s"), &buffer)
}
