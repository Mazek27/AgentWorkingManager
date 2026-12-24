//! Migration runner on the Node server's ledger (port of `db/migrate.ts`, ADR-6).
//!
//! * Same ledger: `_migrations (id TEXT PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL)`, `applied_at` an ISO-8601
//!   UTC string. A database the Node server migrated opens with nothing pending, and the reverse.
//! * Same list: `list.rs` holds the ids of the Node server's migrations (SQL verbatim in
//!   `crates/awm-db/migrations/`) and is the single source since that server was removed (AWM-771): a new migration
//!   is an entry there plus its `.sql` file, the row type in `rows.rs` and the schema snapshot
//!   (`tests/fixtures/sqlite_master.json`). The migrations with a programmatic step (`has_run`) live in `steps.rs`.
//! * Same procedure: ascending id order, each one in `BEGIN IMMEDIATE` with the applied check repeated under the
//!   write lock (a second process on the file, as in a blue/green deploy, may have applied it meanwhile); the step
//!   and the ledger row commit together. `foreign_keys_off` migrations (table rebuilds) run with
//!   `PRAGMA foreign_keys = OFF` around the transaction and fail on a *new* `foreign_key_check` violation.
//!
//! # Newer database ("expand/contract")
//! [`unknown_migrations`] lists ledger ids this build does not know: the file was migrated by a newer release
//! (rollback to an older image). They are skipped, never an error; the server keeps working as long as those
//! migrations were backward compatible (CONTRACT "Migrations: expand/contract": new columns nullable or defaulted,
//! new tables ignorable, no drop or rename in the same release that stops using it). The same rule binds every
//! migration added to the list while Node and Rust run side by side on one file.
//!
//! # Embedding tables (ADR-8)
//! `0057_search_embeddings` keeps its id and SQL (the ledger must match), but nothing here reads or writes
//! `search_embeddings` or `search_vec`. A `search_vec` vec0 virtual table in a file written by Node stays in
//! `sqlite_master`, and opening, reading and migrating work without the module. The one thing that fails is a
//! statement that re-parses the whole schema (`ALTER TABLE .. RENAME`, `DROP TABLE`) while that table exists:
//! SQLite answers `no such module: vec0`. The two rebuild migrations (0023, 0070) are long applied on any file that
//! has `search_vec` (it is created after migrations by a Node server that already ran them), so no pending
//! migration trips over it; a future rebuild migration must be tested against a file with `search_vec`.
//! `0091_drop_search_vec` drops the table itself: [`steps::forget_vec0_search_vec`] removes it without the module
//! before the migration's SQL runs.

use crate::BoxFut;
use chrono::{SecondsFormat, Utc};
use sqlx::{Connection, SqliteConnection, SqlitePool};
use std::collections::HashSet;
use std::fmt;

#[rustfmt::skip] // generated
mod list;
pub mod pg;
pub mod steps;

/// One migration (a row of the generated list).
#[derive(Debug, Clone, Copy)]
pub struct Entry {
    pub id: &'static str,
    /// DDL, run in the migration's transaction.
    pub sql: &'static str,
    /// A table rebuild: run with `foreign_keys = OFF`, `foreign_key_check` must not get worse.
    pub foreign_keys_off: bool,
    /// Has a programmatic step after `sql` (see [`step`]).
    pub has_run: bool,
}

/// All migrations, ascending by id (the Node `MIGRATIONS` list).
pub const MIGRATIONS: &[Entry] = list::LIST;

#[derive(Debug)]
pub enum MigrateError {
    Sql(sqlx::Error),
    Failed(String),
}

impl fmt::Display for MigrateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Sql(e) => write!(f, "{e}"),
            Self::Failed(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for MigrateError {}

impl From<sqlx::Error> for MigrateError {
    fn from(e: sqlx::Error) -> Self {
        Self::Sql(e)
    }
}

/// A programmatic migration step, run on the migration's transaction after its SQL.
pub type Step = for<'c> fn(&'c mut SqliteConnection) -> BoxFut<'c, Result<(), MigrateError>>;

/// The ported step of a migration with `has_run`.
pub fn step(id: &str) -> Option<Step> {
    Some(match id {
        "0023_review_gate" => steps::widen_task_status_check,
        "0030_schedule_labels_failures" => steps::canonicalise_schedule_time_zones,
        "0043_task_keys" => steps::heal_task_keys_step,
        "0061_user_email_mail" => steps::add_users_email,
        "0064_template_steps_backfill" => steps::backfill_template_steps_step,
        "0070_template_drop_subtasks" => steps::drop_template_subtasks,
        "0086_comment_replies_reactions" => steps::add_comment_parent,
        "0090_app_types" => steps::add_app_type_columns,
        _ => return None,
    })
}

/// Applies the pending migrations in id order and returns the ids this call applied.
pub async fn run_migrations(pool: &SqlitePool) -> Result<Vec<String>, MigrateError> {
    run_list(pool, MIGRATIONS).await
}

/// [`run_migrations`] for any list (tests).
pub async fn run_list(pool: &SqlitePool, list: &[Entry]) -> Result<Vec<String>, MigrateError> {
    // One connection throughout: `PRAGMA foreign_keys` is per connection and a no-op inside a transaction.
    let mut conn = pool.acquire().await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL)",
    )
    .execute(&mut *conn)
    .await?;
    let applied: HashSet<String> = sqlx::query_scalar("SELECT id FROM _migrations")
        .fetch_all(&mut *conn)
        .await?
        .into_iter()
        .collect();
    let mut sorted: Vec<&Entry> = list.iter().collect();
    sorted.sort_by_key(|m| m.id);
    let mut ran = Vec::new();
    for m in sorted {
        if applied.contains(m.id) {
            continue;
        }
        let fk_before: i64 = if m.foreign_keys_off {
            sqlx::query_scalar("PRAGMA foreign_keys")
                .fetch_one(&mut *conn)
                .await?
        } else {
            0
        };
        if m.foreign_keys_off {
            sqlx::query("PRAGMA foreign_keys = OFF")
                .execute(&mut *conn)
                .await?;
        }
        let res = apply(&mut conn, m).await;
        if m.foreign_keys_off && fk_before != 0 {
            sqlx::query("PRAGMA foreign_keys = ON")
                .execute(&mut *conn)
                .await?;
        }
        if res? {
            ran.push(m.id.to_string());
        }
    }
    Ok(ran)
}

async fn violations(conn: &mut SqliteConnection) -> Result<usize, sqlx::Error> {
    Ok(sqlx::query("PRAGMA foreign_key_check")
        .fetch_all(conn)
        .await?
        .len())
}

async fn apply(conn: &mut SqliteConnection, m: &Entry) -> Result<bool, MigrateError> {
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    let out = body(&mut tx, m).await;
    match out {
        Ok(true) => tx.commit().await?,
        Ok(false) => tx.rollback().await?,
        // Rolled back before the caller turns foreign_keys back on (a no-op inside an open transaction).
        Err(_) => {
            let _ = tx.rollback().await;
        }
    }
    out
}

async fn body(conn: &mut SqliteConnection, m: &Entry) -> Result<bool, MigrateError> {
    // Re-checked under the write lock.
    let done: Option<i64> = sqlx::query_scalar("SELECT 1 FROM _migrations WHERE id = ?")
        .bind(m.id)
        .fetch_optional(&mut *conn)
        .await?;
    if done.is_some() {
        return Ok(false);
    }
    // Only violations the migration introduced fail it (an unrelated old one must not block startup).
    let before = if m.foreign_keys_off {
        violations(conn).await?
    } else {
        0
    };
    if m.id == "0091_drop_search_vec" {
        // Runs before the SQL: its `DROP TABLE search_vec` needs the vec0 module (see the module docs).
        steps::forget_vec0_search_vec(conn).await?;
    }
    if !m.sql.trim().is_empty() {
        sqlx::raw_sql(m.sql).execute(&mut *conn).await?;
    }
    if m.has_run {
        let run = step(m.id).ok_or_else(|| {
            MigrateError::Failed(format!("Migration {}: no Rust step is ported", m.id))
        })?;
        run(conn).await?;
    }
    if m.foreign_keys_off {
        let after = violations(conn).await?;
        if after > before {
            return Err(MigrateError::Failed(format!(
                "Migration {}: foreign_key_check found {} new violation(s)",
                m.id,
                after - before
            )));
        }
    }
    sqlx::query("INSERT INTO _migrations (id, applied_at) VALUES (?, ?)")
        .bind(m.id)
        .bind(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true))
        .execute(&mut *conn)
        .await?;
    Ok(true)
}

/// Ids recorded in `_migrations` that this build does not know: the file was migrated by a newer release.
pub async fn unknown_migrations(pool: &SqlitePool) -> Result<Vec<String>, sqlx::Error> {
    unknown_in(pool, MIGRATIONS).await
}

/// [`unknown_migrations`] for any list (tests).
pub async fn unknown_in(pool: &SqlitePool, list: &[Entry]) -> Result<Vec<String>, sqlx::Error> {
    let known: HashSet<&str> = list.iter().map(|m| m.id).collect();
    let applied: Vec<String> = sqlx::query_scalar("SELECT id FROM _migrations ORDER BY id")
        .fetch_all(pool)
        .await?;
    Ok(applied
        .into_iter()
        .filter(|id| !known.contains(id.as_str()))
        .collect())
}

#[cfg(test)]
mod tests;
