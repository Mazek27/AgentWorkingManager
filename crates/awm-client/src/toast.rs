//! Desktop toast notifications (`toast.mjs`: toastText, toastCommand, showToast). The text reaches the toast program only
//! through the env vars `AWM_TOAST_TITLE` / `AWM_TOAST_BODY` (on Linux as argv entries after `--`), never inside a
//! script or shell string. `AWM_NOTIFY=0` turns toasts off; `AWM_TOAST_LOG=<file>` appends one JSON line per toast
//! instead of showing it.

use std::io::{ErrorKind, Write};
use std::process::{Command, Stdio};

use serde_json::json;

use crate::{env, js};

const TITLE_MAX: usize = 60;
const BODY_MAX: usize = 240;

/// Windows PowerShell 5.1 script: a ToastText02 toast with the text read from the env vars (no text in it).
const WIN_SCRIPT: [&str; 7] = [
    "$ErrorActionPreference='Stop';",
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null;",
    "$x=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02);",
    "$n=$x.GetElementsByTagName('text');",
    "$n.Item(0).AppendChild($x.CreateTextNode($env:AWM_TOAST_TITLE)) > $null;",
    "$n.Item(1).AppendChild($x.CreateTextNode($env:AWM_TOAST_BODY)) > $null;",
    r"[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))",
];

/// One line of text: control characters become spaces, whitespace is collapsed, clipped to `max` with `…`.
fn clean(text: &str, max: usize) -> String {
    let s = js::flat(&text.replace(char::is_control, " "));
    if js::len(&s) <= max {
        return s;
    }
    // Whole characters only: a surrogate pair is never split.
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

/// `(title, body)` cleaned for a toast: title <= 60, body <= 240 characters.
pub fn toast_text(title: &str, body: &str) -> (String, String) {
    (clean(title, TITLE_MAX), clean(body, BODY_MAX))
}

/// `Buffer.from(script, 'utf16le').toString('base64')`, what `-EncodedCommand` takes.
fn encoded_command(script: &str) -> String {
    const ABC: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (i, b)| n | u32::from(*b) << (16 - 8 * i));
        for i in 0..4 {
            out.push(if i <= chunk.len() {
                ABC[(n >> (18 - 6 * i)) as usize & 63] as char
            } else {
                '='
            });
        }
    }
    out
}

/// The program that shows a toast.
pub struct ToastCommand {
    pub command: &'static str,
    pub args: Vec<String>,
    pub env: [(&'static str, String); 2],
}

/// `platform` in Node's names (`process.platform`); `None` for one without a toast program.
pub fn toast_command(platform: &str, title: &str, body: &str) -> Option<ToastCommand> {
    let (title, body) = toast_text(title, body);
    let list = |args: &[&str]| args.iter().map(|a| (*a).to_owned()).collect::<Vec<_>>();
    let (command, args) = match platform {
        "win32" => {
            let mut args = list(&[
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-EncodedCommand",
            ]);
            args.push(encoded_command(&WIN_SCRIPT.join("\n")));
            ("powershell.exe", args)
        }
        "darwin" => (
            "osascript",
            list(&[
                "-e",
                "display notification (system attribute \"AWM_TOAST_BODY\") with title (system attribute \"AWM_TOAST_TITLE\")",
            ]),
        ),
        "linux" => (
            "notify-send",
            list(&["--app-name=AWM", "--", &title, &body]),
        ),
        _ => return None,
    };
    Some(ToastCommand {
        command,
        args,
        env: [("AWM_TOAST_TITLE", title), ("AWM_TOAST_BODY", body)],
    })
}

/// Shows a toast without waiting for it. Best effort: `true` means the toast program was started (or is missing, which
/// Node only learns after returning), not that a toast appeared. `false` with `AWM_NOTIFY=0`, on a platform without a
/// toast program or when spawning or logging failed. Never fails.
pub fn show_toast(title: &str, body: &str) -> bool {
    if env::var("AWM_NOTIFY") == "0" {
        return false;
    }
    let log = env::var("AWM_TOAST_LOG");
    if !log.is_empty() {
        let (title, body) = toast_text(title, body);
        let line = js::stringify(&json!({"title": title, "body": body})) + "\n";
        return std::fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(log)
            .and_then(|mut f| f.write_all(line.as_bytes()))
            .is_ok();
    }
    let platform = match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    };
    let Some(toast) = toast_command(platform, title, body) else {
        return false;
    };
    let mut command = Command::new(toast.command);
    command
        .args(toast.args)
        .envs(toast.env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Detached: it outlives the hook.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP, what Node's `detached` sets: no console window.
    // shortcut: std passes every inheritable handle on, the hook's stdout pipe too, so on Windows the caller sees the
    // end of output only when PowerShell exits (a second or two). Clearing the flag needs `unsafe` (forbidden here) or
    // std's unstable `inherit_handles`; switch to that once stable.
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0000_0008 | 0x0000_0200);
    match command.spawn() {
        Ok(_) => true,
        Err(e) => matches!(e.kind(), ErrorKind::NotFound | ErrorKind::PermissionDenied),
    }
}
