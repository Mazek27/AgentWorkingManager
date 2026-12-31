//! Database backup with `pg_dump -Fc` (AWM-777): the custom format is already compressed; written to a temp file and
//! renamed into place. The database is the one of `AWM_DATABASE_URL`.
//!
//! `AWM_PG_DUMP` / `AWM_PG_RESTORE` replace the tools; the value is split on whitespace, so it can be a wrapper such as
//! `docker run --rm -i --network host -e PGPASSWORD postgres:17-alpine pg_dump`. For that reason the dump goes through
//! stdout / stdin only, never a file argument. The password reaches the tools in `PGPASSWORD`, never on their command
//! line.
//!
//! `awm import` restores with the flags below ([`PgBackup::restore`]). By hand, into an empty database: `pg_restore --no-owner --exit-on-error --single-transaction -d <url> < <file>`; over
//! an existing board add `--clean --if-exists`. The test below runs both.

use crate::backup::{BackupError, BackupResult, Env};
use percent_encoding::percent_decode_str;
use sqlx::postgres::PgConnection;
use sqlx::{AssertSqlSafe, Connection};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::fs::File;
use tokio::io::{AsyncReadExt, copy};
use url::Url;

/// The PostgreSQL database to back up and the tools to do it with. No `Debug`: the URL holds the password.
pub struct PgBackup {
    url: String,
    pg_dump: String,
    pg_restore: String,
}

impl PgBackup {
    /// `None` when `AWM_DATABASE_URL` does not name a PostgreSQL database.
    pub fn from_env(env: Env) -> Option<Self> {
        let url = env("AWM_DATABASE_URL").filter(|u| crate::is_pg_url(u))?;
        let tool = |key, default: &str| {
            env(key)
                .filter(|v| !v.trim().is_empty())
                .unwrap_or_else(|| default.into())
        };
        Some(Self {
            url,
            pg_dump: tool("AWM_PG_DUMP", "pg_dump"),
            pg_restore: tool("AWM_PG_RESTORE", "pg_restore"),
        })
    }

    /// Consistent online dump into `out`, checked with `pg_restore --list`, then renamed into place. Any failure removes
    /// the temp file and leaves no partial `out`. Refuses an existing `out` unless `force`, and an `out` named like
    /// the backups of older releases (`.db`, `.db.gz`).
    pub async fn backup(&self, out: &Path, force: bool) -> Result<BackupResult, BackupError> {
        let name = out.to_string_lossy().to_lowercase();
        if name.ends_with(".db") || name.ends_with(".gz") {
            return Err(BackupError(format!(
                "the backup is a pg_dump file: use a name ending in .dump, not {}",
                out.display()
            )));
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
        let run = async {
            let (projects, tasks) = self.dump(&tmp).await?;
            run_tool(&self.pg_restore, &["--list"], None, Some(&tmp), None).await?;
            std::fs::rename(&tmp, out)?;
            Ok(BackupResult {
                path: out.to_path_buf(),
                bytes: std::fs::metadata(out)?.len(),
                projects,
                tasks,
            })
        }
        .await;
        if run.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        run
    }

    /// The migration ids recorded in the dump `file`, which is first checked with `pg_restore --list`. Changes nothing.
    pub async fn dump_migrations(&self, file: &Path) -> Result<Vec<String>, BackupError> {
        run_tool(&self.pg_restore, &["--list"], None, Some(file), None).await?;
        let args = ["--data-only", "--table=_migrations", "--file=-"];
        let sql = run_tool(&self.pg_restore, &args, None, Some(file), None).await?;
        Ok(String::from_utf8_lossy(&sql)
            .lines()
            .skip_while(|l| !l.starts_with("COPY public._migrations "))
            .skip(1)
            .take_while(|l| *l != "\\.")
            .filter_map(|l| l.split('\t').next().map(str::to_string))
            .collect())
    }

    /// Whether the database has any table, and the migration ids it has applied.
    pub async fn contents(&self) -> Result<(bool, Vec<String>), BackupError> {
        let mut conn = PgConnection::connect(&self.url).await?;
        let tables: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = current_schema())",
        )
        .fetch_one(&mut conn)
        .await?;
        let ledger: bool = sqlx::query_scalar("SELECT to_regclass('_migrations') IS NOT NULL")
            .fetch_one(&mut conn)
            .await?;
        let applied = if ledger {
            sqlx::query_scalar("SELECT id FROM _migrations ORDER BY id")
                .fetch_all(&mut conn)
                .await?
        } else {
            vec![]
        };
        let _ = conn.close().await;
        Ok((tables, applied))
    }

    /// Replaces what the dump `file` holds, in one transaction: a failure leaves the database as it was.
    pub async fn restore(&self, file: &Path) -> Result<(), BackupError> {
        let (url, password) = split_password(&self.url)?;
        let args = [
            "--clean",
            "--if-exists",
            "--no-owner",
            "--exit-on-error",
            "--single-transaction",
            "--no-password",
            "-d",
            &url,
        ];
        run_tool(
            &self.pg_restore,
            &args,
            password.as_deref(),
            Some(file),
            None,
        )
        .await?;
        // A dump holds no planner statistics, and autovacuum gathers them only after many writes. The data is in
        // place either way: a failure here is not a failed restore.
        if let Ok(mut conn) = PgConnection::connect(&self.url).await {
            let _ = sqlx::raw_sql("ANALYZE").execute(&mut conn).await;
            let _ = conn.close().await;
        }
        Ok(())
    }

    /// The numbers of projects and tasks.
    pub async fn counts(&self) -> Result<(i64, i64), BackupError> {
        let mut conn = PgConnection::connect(&self.url).await?;
        let counts = count_rows(&mut conn).await?;
        let _ = conn.close().await;
        Ok(counts)
    }

    /// Dumps into `tmp`; returns the project and task counts of the same snapshot.
    async fn dump(&self, tmp: &Path) -> Result<(i64, i64), BackupError> {
        let (url, password) = split_password(&self.url)?;
        let mut conn = PgConnection::connect(&self.url).await?;
        // Stays open during the dump: the exported snapshot lives as long as this transaction.
        sqlx::raw_sql("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
            .execute(&mut conn)
            .await?;
        let snapshot: String = sqlx::query_scalar("SELECT pg_export_snapshot()")
            .fetch_one(&mut conn)
            .await?;
        let counts = count_rows(&mut conn).await?;
        let snapshot = format!("--snapshot={snapshot}");
        let args = ["-Fc", "--no-password", &snapshot, "-d", &url];
        run_tool(&self.pg_dump, &args, password.as_deref(), None, Some(tmp)).await?;
        let _ = conn.close().await;
        Ok(counts)
    }
}

async fn count_rows(conn: &mut PgConnection) -> Result<(i64, i64), BackupError> {
    let mut counts = [0i64; 2];
    for (n, table) in counts.iter_mut().zip(["projects", "tasks"]) {
        *n = sqlx::query_scalar(AssertSqlSafe(format!("SELECT count(*) FROM {table}")))
            .fetch_one(&mut *conn)
            .await?;
    }
    Ok((counts[0], counts[1]))
}

/// The URL without its password (user info or `?password=`), and the decoded password.
fn split_password(url: &str) -> Result<(String, Option<String>), BackupError> {
    let decode = |s: &str| percent_decode_str(s).decode_utf8_lossy().into_owned();
    let bad = |e: &dyn std::fmt::Display| {
        BackupError(format!("AWM_DATABASE_URL is not a valid database URL: {e}"))
    };
    let mut url = Url::parse(url).map_err(|e| bad(&e))?;
    let mut password = url.password().map(decode);
    if password.is_some() {
        url.set_password(None)
            .map_err(|()| bad(&"password without a host"))?;
    }
    if let Some(query) = url.query().map(str::to_string) {
        let mut kept = vec![];
        for pair in query.split('&') {
            match pair.split_once('=') {
                Some((k, v)) if decode(k) == "password" => password = Some(decode(v)),
                _ => kept.push(pair),
            }
        }
        url.set_query((!kept.is_empty()).then(|| kept.join("&")).as_deref());
    }
    Ok((url.into(), password))
}

/// Runs `tool` with `input` on its stdin and its stdout written to `output` (returned when `None`). Always through
/// pipes: the snap build of the docker CLI fails when its stdout is a regular file.
async fn run_tool(
    tool: &str,
    args: &[&str],
    password: Option<&str>,
    input: Option<&Path>,
    output: Option<&Path>,
) -> Result<Vec<u8>, BackupError> {
    let mut words = tool.split_whitespace();
    let program = words.next().unwrap_or_default();
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(words)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(p) = password {
        cmd.env("PGPASSWORD", p);
    }
    let mut child = cmd.spawn().map_err(|e| {
        BackupError(format!(
            "cannot run {program}: {e} (install the PostgreSQL 17 client tools, or set AWM_PG_DUMP / AWM_PG_RESTORE)"
        ))
    })?;
    let mut stdin = child.stdin.take().expect("piped");
    let mut stdout = child.stdout.take().expect("piped");
    let mut stderr = child.stderr.take().expect("piped");
    // Each block owns its pipe end, so it closes as soon as that side is finished or failed.
    let feed = async move {
        let Some(path) = input else { return Ok(()) };
        match copy(&mut File::open(path).await?, &mut stdin).await {
            // `pg_restore --list` stops reading after the table of contents.
            Err(e) if e.kind() != ErrorKind::BrokenPipe => Err(e),
            _ => Ok(()),
        }
    };
    let save = async move {
        let Some(path) = output else {
            let mut bytes = Vec::new();
            stdout.read_to_end(&mut bytes).await?;
            return Ok(bytes);
        };
        let mut file = File::create(path).await?;
        copy(&mut stdout, &mut file).await?;
        file.sync_all().await.map(|()| Vec::new())
    };
    let mut messages = Vec::new();
    let (fed, saved, _, status) =
        tokio::join!(feed, save, stderr.read_to_end(&mut messages), child.wait());
    // First: a full disk also makes the tool fail, with a less useful message.
    let saved = saved?;
    let status = status?;
    if !status.success() {
        return Err(BackupError(format!(
            "{program} failed ({status}): {}",
            String::from_utf8_lossy(&messages).trim()
        )));
    }
    fed?;
    Ok(saved)
}

#[cfg(test)]
mod tests;
