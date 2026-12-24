//! Online backup of the SQLite file (port of `backupDb` and the naming helpers of `db/maintenance.ts`).
//!
//! The Node server uses the better-sqlite3 backup API, which sqlx does not expose; this port takes a consistent
//! snapshot with `VACUUM INTO` (ADR-6, `-- dialect: sqlite`, replaced by `pg_dump` / PITR in the PostgreSQL stage).
//! `VACUUM INTO` runs inside one read transaction, so a concurrent writer neither blocks it nor tears the copy; the
//! result is a compact, openable database (no free pages).
//!
//! The file format and names are the Node ones, because `awm backup`, `backup-prune`, the backup scheduler's retention
//! and `scripts/deploy.mjs` (`awm-deploy-<stamp>.db.gz`, `--out`, `--force`) read them: `awm-YYYYMMDD-HHmmss` in
//! local time, `.db.gz` (gzip level 6) unless `AWM_BACKUP_COMPRESS` is `off` / `none` / `0` / `false` / `no`, the
//! directory is `AWM_BACKUP_DIR` or `<dirname(db)>/backups`, a backup is `journal_mode=DELETE` (one self-contained
//! file), written to `<out>.tmp-<pid>` (`.gz` streamed into `<out>.tmp-<pid>.gz`) and renamed into place.

use crate::maintenance::main_db_file;
use chrono::{DateTime, Local};
use flate2::Compression;
use flate2::write::GzEncoder;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode};
use sqlx::{ConnectOptions, Connection, SqlitePool};
use std::fmt;
use std::fs::File;
use std::io::{Read, Write};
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

const GZIP_LEVEL: u32 = 6;
const COMPRESS_OFF: [&str; 5] = ["off", "none", "0", "false", "no"];

/// `YYYYMMDD-HHmmss` in local time (no `:`, safe in Windows file names).
pub fn timestamp_for_file(now: DateTime<Local>) -> String {
    now.format("%Y%m%d-%H%M%S").to_string()
}

/// `AWM_BACKUP_DIR`, else `<dirname(db_path)>/backups`.
pub fn backup_dir(db_path: &Path, env: Env) -> PathBuf {
    match env("AWM_BACKUP_DIR").filter(|d| !d.is_empty()) {
        Some(d) => d.into(),
        None => db_path.parent().unwrap_or(Path::new("")).join("backups"),
    }
}

/// Backups are gzip-compressed unless `AWM_BACKUP_COMPRESS` is `off` (or `none` / `0` / `false` / `no`).
pub fn backup_compress(env: Env) -> bool {
    let raw = env("AWM_BACKUP_COMPRESS")
        .map(|v| v.trim().to_lowercase())
        .unwrap_or_default();
    raw.is_empty() || !COMPRESS_OFF.contains(&raw.as_str())
}

/// File extension of new backups: `.db.gz`, or `.db` with `AWM_BACKUP_COMPRESS=off`.
pub fn backup_ext(env: Env) -> &'static str {
    if backup_compress(env) {
        ".db.gz"
    } else {
        ".db"
    }
}

/// A path ending in `.gz` names a gzip-compressed backup.
pub fn is_gzip_path(path: &Path) -> bool {
    path.to_string_lossy().to_lowercase().ends_with(".gz")
}

/// `<backup_dir>/awm-YYYYMMDD-HHmmss.db.gz` (`.db` with `AWM_BACKUP_COMPRESS=off`).
pub fn default_backup_path(db_path: &Path, now: DateTime<Local>, env: Env) -> PathBuf {
    backup_dir(db_path, env).join(format!(
        "awm-{}{}",
        timestamp_for_file(now),
        backup_ext(env)
    ))
}

/// `base.db`, else `base-2.db`, `base-3.db`, ... (first one that does not exist); `.db.gz` keeps its double suffix, `.dump` its own.
pub fn unique_path(path: &Path) -> PathBuf {
    if !path.exists() {
        return path.to_path_buf();
    }
    let s = path.to_string_lossy().to_string();
    let lower = s.to_lowercase();
    let suffix = if lower.ends_with(".db.gz") {
        6
    } else if lower.ends_with(".db") {
        3
    } else if lower.ends_with(".dump") {
        5
    } else {
        0
    };
    let (stem, ext) = s.split_at(s.len() - suffix);
    (2..)
        .map(|i| PathBuf::from(format!("{stem}-{i}{ext}")))
        .find(|p| !p.exists())
        .expect("endless range")
}

fn remove_quietly(path: &Path) {
    let s = path.to_string_lossy();
    for p in [
        s.to_string(),
        format!("{s}-wal"),
        format!("{s}-shm"),
        format!("{s}-journal"),
    ] {
        let _ = std::fs::remove_file(p);
    }
}

fn gzip_file(src: &Path, dest: &Path) -> std::io::Result<()> {
    let mut enc = GzEncoder::new(File::create(dest)?, Compression::new(GZIP_LEVEL));
    std::io::copy(&mut File::open(src)?, &mut enc)?;
    enc.finish()?.sync_all()
}

/// True when `path` starts with the gzip magic bytes (reading decides, not the name; false for a missing file).
pub fn is_gzip_file(path: &Path) -> bool {
    let mut head = [0u8; 2];
    File::open(path)
        .and_then(|mut f| f.read_exact(&mut head))
        .is_ok()
        && head == [0x1f, 0x8b]
}

/// Streams the gzip file `src` uncompressed into `dest`.
pub fn gunzip_file(src: &Path, dest: &Path) -> std::io::Result<()> {
    let mut dec = flate2::read::GzDecoder::new(File::open(src)?);
    let mut out = File::create(dest)?;
    std::io::copy(&mut dec, &mut out)?;
    out.flush()
}

async fn check_copy(tmp: &Path) -> Result<(i64, i64), BackupError> {
    let mut copy = SqliteConnectOptions::new()
        .filename(tmp)
        .journal_mode(SqliteJournalMode::Delete)
        .disable_statement_logging()
        .connect()
        .await?;
    let res = async {
        // -- dialect: sqlite
        let problems: Vec<String> = sqlx::query_scalar("pragma integrity_check")
            .fetch_all(&mut copy)
            .await?;
        if problems != ["ok"] {
            let head: Vec<_> = problems.into_iter().take(3).collect();
            return Err(BackupError(format!(
                "Backup failed the integrity check: {}",
                head.join("; ")
            )));
        }
        let projects = sqlx::query_scalar("select count(*) from projects")
            .fetch_one(&mut copy)
            .await?;
        let tasks = sqlx::query_scalar("select count(*) from tasks")
            .fetch_one(&mut copy)
            .await?;
        Ok((projects, tasks))
    }
    .await;
    let _ = copy.close().await;
    res
}

/// Consistent online snapshot of the database behind `pool` (any connection) into `out`: `VACUUM INTO
/// <out>.tmp-<pid>`, checked with `integrity_check` (journal mode DELETE), then renamed into place. An `out` ending in
/// `.gz` is gzip-compressed (streamed into `<out>.tmp-<pid>.gz`) before the rename; `bytes` is then the compressed
/// size. Any failure removes the temp files and leaves no partial `out`. Refuses an existing `out` unless `force`.
pub async fn backup_db(
    pool: &SqlitePool,
    out: &Path,
    force: bool,
) -> Result<BackupResult, BackupError> {
    let mut conn = pool.acquire().await?;
    if main_db_file(&mut conn).await?.is_none() {
        return Err(BackupError("Cannot back up an in-memory database.".into()));
    }
    if out.exists() && !force {
        return Err(BackupError(format!(
            "Backup file already exists: {} (use --force to overwrite)",
            out.display()
        )));
    }
    if let Some(dir) = out.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = PathBuf::from(format!("{}.tmp-{}", out.display(), std::process::id()));
    let tmp_gz = PathBuf::from(format!("{}.gz", tmp.display()));
    remove_quietly(&tmp);
    remove_quietly(&tmp_gz);
    let run = async {
        // -- dialect: sqlite
        sqlx::query("vacuum into ?")
            .bind(tmp.to_string_lossy().to_string())
            .execute(&mut *conn)
            .await?;
        let (projects, tasks) = check_copy(&tmp).await?;
        if is_gzip_path(out) {
            let (s, d) = (tmp.clone(), tmp_gz.clone());
            tokio::task::spawn_blocking(move || gzip_file(&s, &d))
                .await
                .map_err(|e| BackupError(e.to_string()))??;
            std::fs::rename(&tmp_gz, out)?;
            remove_quietly(&tmp);
        } else {
            std::fs::rename(&tmp, out)?;
        }
        Ok(BackupResult {
            path: out.to_path_buf(),
            bytes: std::fs::metadata(out)?.len(),
            projects,
            tasks,
        })
    }
    .await;
    if run.is_err() {
        remove_quietly(&tmp);
        remove_quietly(&tmp_gz);
    }
    run
}

#[cfg(test)]
mod tests;
