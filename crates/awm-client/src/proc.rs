//! Other processes: alive or not, their groups, detached children. Through `kill` and `ps`: the workspace forbids
//! `unsafe`, and so `libc::kill`.

use std::process::{Command, Stdio};

fn quiet(command: &mut Command) -> &mut Command {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
}

/// True when process `pid` exists, whoever owns it (`process.kill(pid, 0)`, EPERM included). When the question cannot
/// be asked it counts as alive: the callers release a lease or take over a place on `false`.
pub fn pid_alive(pid: i64) -> bool {
    let Ok(pid) = u32::try_from(pid) else {
        return false;
    };
    if pid == 0 || i32::try_from(pid).is_err() {
        return false;
    }
    #[cfg(target_os = "linux")]
    if std::path::Path::new(&format!("/proc/{pid}")).exists() {
        return true;
    }
    alive(pid)
}

#[cfg(unix)]
fn alive(pid: u32) -> bool {
    // `kill` alone cannot tell "not yours" from "gone".
    let script = r#"kill -0 "$1" 2>/dev/null || ps -p "$1""#;
    let mut command = Command::new("sh");
    command.args(["-c", script, "sh", &pid.to_string()]);
    let status = quiet(&mut command).status().ok().and_then(|s| s.code());
    status.is_none_or(|code| code == 0)
}

#[cfg(windows)]
fn alive(pid: u32) -> bool {
    use std::os::windows::process::CommandExt;
    let out = Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
        .stdin(Stdio::null())
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .output();
    out.map_or(true, |o| {
        !o.status.success() || String::from_utf8_lossy(&o.stdout).contains(&format!("\"{pid}\""))
    })
}

/// SIGTERM to the process group led by `pid`; nothing on Windows.
pub fn terminate_group(pid: u32) {
    if cfg!(unix) {
        let mut command = Command::new("kill");
        command.args(["-s", "TERM", "--", &format!("-{pid}")]);
        let _ = quiet(&mut command).status();
    }
}

/// Sets `command` up to outlive this process and its terminal (`detached: true, stdio: 'ignore'`).
// shortcut: its own process group, not its own session (`setsid` needs `unsafe`): a tool that kills by session finds it.
pub fn detach(command: &mut Command) -> &mut Command {
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(command, 0);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(command, 0x0000_0208); // DETACHED_PROCESS, new group
    quiet(command)
}
