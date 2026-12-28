//! The migration runner. Ledger: `_migrations (id, applied_at)`, `applied_at` an ISO-8601 UTC string. A new migration
//! is an entry in [`MIGRATIONS`] plus `crates/awm-db/migrations-pg/<id>.sql` (number from `reserve_number`) and the row
//! type in `rows.rs`. `scripts/check-consistency.mjs` checks the numbers.
//!
//! # Newer database ("expand/contract")
//! [`unknown_migrations`] lists ledger ids this build does not know: the database was migrated by a newer release
//! (rollback to an older image). They are skipped, never an error; the server keeps working as long as those
//! migrations were backward compatible (CONTRACT "Migrations: expand/contract": new columns nullable or defaulted,
//! new tables ignorable, no drop or rename in the same release that stops using it).

use chrono::{SecondsFormat, Utc};
use sqlx::{AssertSqlSafe, PgPool};

/// One migration; its SQL and its ledger row commit together.
#[derive(Debug, Clone, Copy)]
pub struct Entry {
    pub id: &'static str,
    pub sql: &'static str,
}

/// All migrations, ascending by id.
pub const MIGRATIONS: &[Entry] = &[
    Entry {
        id: "0001_baseline",
        sql: include_str!("../migrations-pg/0001_baseline.sql"),
    },
    Entry {
        id: "0002_search",
        sql: include_str!("../migrations-pg/0002_search.sql"),
    },
];

// "awm-migr": the advisory lock that lets only one starting server migrate at a time (blue/green).
const LOCK: i64 = 0x6177_6d2d_6d69_6772;

/// Applies the pending migrations in id order and returns the ids this call applied.
pub async fn run_migrations(pool: &PgPool) -> Result<Vec<String>, sqlx::Error> {
    run_list(pool, MIGRATIONS).await
}

/// [`run_migrations`] for any list (tests).
pub async fn run_list(pool: &PgPool, list: &[Entry]) -> Result<Vec<String>, sqlx::Error> {
    let mut sorted: Vec<&Entry> = list.iter().collect();
    sorted.sort_by_key(|m| m.id);
    let mut ran = Vec::new();
    for m in sorted {
        let mut tx = pool.begin().await?;
        // Held until commit / rollback; the ledger is read under it.
        sqlx::query("SELECT pg_advisory_xact_lock($1)")
            .bind(LOCK)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            r#"CREATE TABLE IF NOT EXISTS _migrations (id text COLLATE "C" PRIMARY KEY, applied_at text COLLATE "C" NOT NULL)"#,
        )
        .execute(&mut *tx)
        .await?;
        let done: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM _migrations WHERE id = $1)")
                .bind(m.id)
                .fetch_one(&mut *tx)
                .await?;
        if done {
            continue;
        }
        // Constant SQL from the list; `AssertSqlSafe` only because tests pass their own lists.
        sqlx::raw_sql(AssertSqlSafe(m.sql))
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO _migrations (id, applied_at) VALUES ($1, $2)")
            .bind(m.id)
            .bind(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true))
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        ran.push(m.id.to_string());
    }
    Ok(ran)
}

/// Ids in `_migrations` that this build does not know: the database was migrated by a newer release.
pub async fn unknown_migrations(pool: &PgPool) -> Result<Vec<String>, sqlx::Error> {
    let applied: Vec<String> = sqlx::query_scalar("SELECT id FROM _migrations ORDER BY id")
        .fetch_all(pool)
        .await?;
    Ok(applied
        .into_iter()
        .filter(|id| MIGRATIONS.iter().all(|m| m.id != id))
        .collect())
}

#[cfg(test)]
mod tests;
