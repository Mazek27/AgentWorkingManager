//! Off-host copy of a finished backup (port of `backup-copy.ts`): `AWM_BACKUP_COPY` is a directory (absolute path
//! without whitespace) or a shell command with `{file}` and the env `AWM_BACKUP_FILE` / `AWM_BACKUP_DIR`.
//! Touches the file system outside the database; retention of the copy directory is injected (`prune`, the
//! scheduler's `applyRetention`). Shell commands run on unix hosts only (`/bin/sh -c`, as the Node server does there).

use crate::backup::Env;
use awm_shared::model_a::BackupCopyResult;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const DEFAULT_BACKUP_COPY_TIMEOUT_SEC: f64 = 600.0;
const TARGET_CHARS: usize = 200;
#[cfg(unix)]
const TAIL_CHARS: usize = 2000;

pub type Prune = Box<dyn Fn(&Path) -> Result<(), String> + Send + Sync>;
pub type Warn = Box<dyn Fn(&str) + Send + Sync>;

#[derive(Default)]
pub struct BackupCopyOptions {
    /// Applied to the copy directory after a directory copy; an `Err` is only reported through `warn`.
    pub prune: Option<Prune>,
    pub warn: Option<Warn>,
}

/// POSIX single quotes.
pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// An absolute path without whitespace is a directory target, anything else a shell command.
pub fn is_directory_target(value: &str) -> bool {
    !value.chars().any(char::is_whitespace) && Path::new(value).is_absolute()
}

fn cut(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

fn fail(target: String, error: String) -> BackupCopyResult {
    BackupCopyResult {
        ok: false,
        target: Some(target),
        error: Some(error),
    }
}

fn copy_to_dir(
    file: &Path,
    dir: &Path,
    opts: &BackupCopyOptions,
) -> std::io::Result<BackupCopyResult> {
    std::fs::create_dir_all(dir)?;
    let dest = dir.join(file.file_name().unwrap_or_default());
    let tmp = PathBuf::from(format!("{}.tmp-{}", dest.display(), std::process::id()));
    if let Err(e) = std::fs::copy(file, &tmp).and_then(|_| std::fs::rename(&tmp, &dest)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if let Some(Err(e)) = opts.prune.as_ref().map(|p| p(dir))
        && let Some(warn) = &opts.warn
    {
        warn(&format!(
            "[awm] backup: retention in the copy directory {} failed: {e}",
            dir.display()
        ));
    }
    Ok(BackupCopyResult {
        ok: true,
        target: Some(dir.to_string_lossy().to_string()),
        error: None,
    })
}

#[cfg(unix)]
async fn tail_of(mut r: impl tokio::io::AsyncRead + Unpin, out: Arc<Mutex<String>>) {
    use tokio::io::AsyncReadExt;
    let mut buf = [0u8; 4096];
    while let Ok(n) = r.read(&mut buf).await {
        if n == 0 {
            break;
        }
        let mut t = out.lock().unwrap();
        t.push_str(&String::from_utf8_lossy(&buf[..n]));
        let len = t.chars().count();
        if len > TAIL_CHARS {
            *t = t.chars().skip(len - TAIL_CHARS).collect();
        }
    }
}

#[cfg(unix)]
async fn run_command(file: &Path, command: &str, timeout: Duration) -> BackupCopyResult {
    use std::process::Stdio;
    use tokio::process::Command;
    let target = if command.chars().count() > TARGET_CHARS {
        format!("{}...", cut(command, TARGET_CHARS))
    } else {
        command.to_string()
    };
    let line = command.replace("{file}", &shell_quote(&file.to_string_lossy()));
    let dir = file.parent().unwrap_or(Path::new(""));
    let spawned = Command::new("/bin/sh")
        .args(["-c", &line])
        .env("AWM_BACKUP_FILE", file)
        .env("AWM_BACKUP_DIR", dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true)
        .spawn();
    let mut child = match spawned {
        Ok(c) => c,
        Err(e) => return fail(target, e.to_string()),
    };
    let pid = child.id();
    let tail = Arc::new(Mutex::new(String::new()));
    let readers = [
        child
            .stdout
            .take()
            .map(|s| tokio::spawn(tail_of(s, tail.clone()))),
        child
            .stderr
            .take()
            .map(|s| tokio::spawn(tail_of(s, tail.clone()))),
    ];
    let msg = match tokio::time::timeout(timeout, child.wait()).await {
        Ok(Ok(st)) if st.success() => None,
        Ok(Ok(st)) => Some(match st.code() {
            Some(c) => format!("copy command exited with code {c}"),
            None => "copy command killed by a signal".to_string(),
        }),
        Ok(Err(e)) => Some(format!("could not run the copy command: {e}")),
        Err(_) => {
            // The whole process group, so a `sleep` under `sh -c` goes too.
            if let Some(pid) = pid {
                let _ = Command::new("kill")
                    .args(["-KILL", "--", &format!("-{pid}")])
                    .status()
                    .await;
            }
            let _ = child.kill().await;
            Some(format!("timed out after {}s", timeout.as_secs_f64()))
        }
    };
    for r in readers.into_iter().flatten() {
        let _ = tokio::time::timeout(Duration::from_millis(500), r).await;
    }
    match msg {
        None => BackupCopyResult {
            ok: true,
            target: Some(target),
            error: None,
        },
        Some(m) => {
            let t = tail.lock().unwrap().trim().to_string();
            fail(target, if t.is_empty() { m } else { format!("{m}: {t}") })
        }
    }
}

#[cfg(not(unix))]
async fn run_command(_file: &Path, command: &str, _timeout: Duration) -> BackupCopyResult {
    fail(
        cut(command, TARGET_CHARS),
        "copy commands are only supported on unix hosts".into(),
    )
}

/// A configured off-host copy; [`BackupCopy::run`] never fails, it reports `ok: false`.
pub struct BackupCopy {
    spec: String,
    timeout: Duration,
    opts: BackupCopyOptions,
}

/// `AWM_BACKUP_COPY` (`None` when unset / empty) with `AWM_BACKUP_COPY_TIMEOUT_SEC` (default 600).
pub fn create_backup_copy(env: Env, opts: BackupCopyOptions) -> Option<BackupCopy> {
    let spec = env("AWM_BACKUP_COPY")?.trim().to_string();
    if spec.is_empty() {
        return None;
    }
    let sec = env("AWM_BACKUP_COPY_TIMEOUT_SEC")
        .and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite() && *n > 0.0)
        .unwrap_or(DEFAULT_BACKUP_COPY_TIMEOUT_SEC);
    Some(BackupCopy {
        spec,
        timeout: Duration::from_secs_f64(sec),
        opts,
    })
}

impl BackupCopy {
    pub async fn run(&self, file: &Path) -> BackupCopyResult {
        if is_directory_target(&self.spec) {
            return copy_to_dir(file, Path::new(&self.spec), &self.opts)
                .unwrap_or_else(|e| fail(cut(&self.spec, TARGET_CHARS), e.to_string()));
        }
        run_command(file, &self.spec, self.timeout).await
    }
}

#[cfg(test)]
mod tests;
