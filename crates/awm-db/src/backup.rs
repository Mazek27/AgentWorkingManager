//! Names and places of the backups [`crate::pg_backup`] writes: `awm-YYYYMMDD-HHmmss.dump` in local time, in
//! `AWM_BACKUP_DIR` or `<data dir>/backups` (the data dir is `AWM_HOME`, default `~/.awm`). `awm backup`, `backup-prune`, the backup scheduler's retention and
//! `scripts/deploy.mjs` read them.

use chrono::{DateTime, Local};
use std::fmt;
use std::path::{Path, PathBuf};

/// Environment lookup (tests inject one; [`process_env`] reads the process environment).
pub type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

pub fn process_env(key: &str) -> Option<String> {
    std::env::var(key).ok()
}

/// A one-line failure reason (the CLI prints it as it is).
#[derive(Debug)]
pub struct BackupError(pub String);

impl fmt::Display for BackupError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for BackupError {}

impl From<sqlx::Error> for BackupError {
    fn from(e: sqlx::Error) -> Self {
        Self(e.to_string())
    }
}

impl From<std::io::Error> for BackupError {
    fn from(e: std::io::Error) -> Self {
        Self(e.to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupResult {
    pub path: PathBuf,
    pub bytes: u64,
    pub projects: i64,
    pub tasks: i64,
}

/// `YYYYMMDD-HHmmss` in local time (no `:`, safe in Windows file names).
pub fn timestamp_for_file(now: DateTime<Local>) -> String {
    now.format("%Y%m%d-%H%M%S").to_string()
}

/// `AWM_BACKUP_DIR`, else `<data_dir>/backups`.
pub fn backup_dir(data_dir: &Path, env: Env) -> PathBuf {
    match env("AWM_BACKUP_DIR").filter(|d| !d.is_empty()) {
        Some(d) => d.into(),
        None => data_dir.join("backups"),
    }
}

/// `<backup_dir>/awm-YYYYMMDD-HHmmss.dump`; `data_dir` only locates the default directory.
pub fn default_backup_path(data_dir: &Path, now: DateTime<Local>, env: Env) -> PathBuf {
    backup_dir(data_dir, env).join(format!("awm-{}.dump", timestamp_for_file(now)))
}

/// `base.dump`, else `base-2.dump`, `base-3.dump`, ... (first one that does not exist).
pub fn unique_path(path: &Path) -> PathBuf {
    if !path.exists() {
        return path.to_path_buf();
    }
    let s = path.to_string_lossy();
    let (stem, ext) = match s.strip_suffix(".dump") {
        Some(stem) => (stem, ".dump"),
        None => (&*s, ""),
    };
    (2..)
        .map(|i| PathBuf::from(format!("{stem}-{i}{ext}")))
        .find(|p| !p.exists())
        .expect("endless range")
}

#[cfg(test)]
mod tests;
