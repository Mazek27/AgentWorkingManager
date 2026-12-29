//! Desktop toasts (`plugin/hooks/scripts/toast.mjs`), used by awm-notify and the Notification hook. The title and body
//! reach the toast program only through env vars or, on Linux, as argv entries after `--`: never inside a script or a
//! shell string. `AWM_NOTIFY=0` turns toasts off; `AWM_TOAST_LOG=<file>` logs them instead of showing them.

use std::io::{ErrorKind, Write};
use std::process::{Command, Stdio};

use serde_json::{Value, json};

use crate::{env, js};

const TITLE_MAX: usize = 60;
const BODY_MAX: usize = 240;

/// One line of text: C0 / C1 control characters become spaces, whitespace is collapsed and trimmed.
pub(crate) fn one_line(s: &str) -> String {
    js::flat(&s.replace(char::is_control, " "))
}

/// `one_line`, clipped to `max` UTF-16 units with `…`, never splitting a character.
fn clean(text: &str, max: usize) -> String {
    let s = one_line(text);
    if js::len(&s) <= max {
        return s;
    }
    let mut units = 0;
    let cut: String = s
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units < max
        })
        .collect();
    format!("{}…", cut.trim_end_matches(js::is_space))
}

/// `(title, body)` cleaned for a toast.
pub fn toast_text(title: &str, body: &str) -> (String, String) {
    (clean(title, TITLE_MAX), clean(body, BODY_MAX))
}

/// Windows PowerShell 5.1: a fixed script, the text is read from the env vars.
const WIN_SCRIPT: &str = "$ErrorActionPreference='Stop';
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null;
$x=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02);
$n=$x.GetElementsByTagName('text');
$n.Item(0).AppendChild($x.CreateTextNode($env:AWM_TOAST_TITLE)) > $null;
$n.Item(1).AppendChild($x.CreateTextNode($env:AWM_TOAST_BODY)) > $null;
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))";

/// Base64 of the UTF-16LE text, what `-EncodedCommand` takes.
fn encoded_command(script: &str) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let mut b = [0; 3];
        b[..chunk.len()].copy_from_slice(chunk);
        let n = u32::from_be_bytes([0, b[0], b[1], b[2]]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ABC[(n >> (18 - 6 * i)) as usize & 63] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

#[derive(Debug)]
pub struct ToastCommand {
    pub command: &'static str,
    pub args: Vec<String>,
    /// `AWM_TOAST_TITLE` and `AWM_TOAST_BODY`, cleaned.
    pub env: [(&'static str, String); 2],
}

/// The program that shows a toast on `platform` (`process.platform` names), `None` for a platform without one.
pub fn toast_command(platform: &str, title: &str, body: &str) -> Option<ToastCommand> {
    let (title, body) = toast_text(title, body);
    let owned = |args: &[&str]| args.iter().map(|&a| a.to_owned()).collect::<Vec<_>>();
    let (command, args) = match platform {
        "win32" => {
            let mut args = owned(&[
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-EncodedCommand",
            ]);
            args.push(encoded_command(WIN_SCRIPT));
            ("powershell.exe", args)
        }
        "darwin" => (
            "osascript",
            owned(&[
                "-e",
                "display notification (system attribute \"AWM_TOAST_BODY\") with title (system attribute \"AWM_TOAST_TITLE\")",
            ]),
        ),
        "linux" => (
            "notify-send",
            owned(&["--app-name=AWM", "--", &title, &body]),
        ),
        _ => return None,
    };
    Some(ToastCommand {
        command,
        args,
        env: [("AWM_TOAST_TITLE", title), ("AWM_TOAST_BODY", body)],
    })
}

/// This build's `process.platform`.
fn platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        os => os,
    }
}

/// Shows a toast without waiting for it. Best effort: true means the toast program was started (or is missing, which
/// Node only learns later), not that a toast appeared.
pub fn show_toast(title: &str, body: &str) -> bool {
    if env::var("AWM_NOTIFY") == "0" {
        return false;
    }
    if let Some(log) = std::env::var_os("AWM_TOAST_LOG").filter(|v| !v.is_empty()) {
        let (title, body) = toast_text(title, body);
        let line: Value = json!({ "title": title, "body": body });
        return std::fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(log)
            .and_then(|mut f| f.write_all(format!("{}\n", js::stringify(&line)).as_bytes()))
            .is_ok();
    }
    let Some(toast) = toast_command(platform(), title, body) else {
        return false;
    };
    let mut command = Command::new(toast.command);
    command
        .args(&toast.args)
        .envs(toast.env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Detached: it outlives this process and does not get its signals.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW, as libuv does for `detached` + `windowsHide`.
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0208);
    match command.spawn() {
        Ok(_) => true,
        Err(e) => matches!(e.kind(), ErrorKind::NotFound | ErrorKind::PermissionDenied),
    }
}
