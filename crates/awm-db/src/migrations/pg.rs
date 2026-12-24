//! The PostgreSQL ledger and runner (AWM-773). A ledger of its own, numbered from `0001`: the SQLite ids in `list.rs`
//! are never applied here, the baseline is the SQLite schema after `0100_agent_parks` (docs/plans/postgres-schema.md).
//! A new schema change now needs a SQLite migration and one here; `pg_schema_matches_sqlite` fails until both exist.
//!
//! Expand/contract is unchanged (see the parent module): ids this build does not know are skipped, never an error.

use chrono::{SecondsFormat, Utc};
use sqlx::{AssertSqlSafe, PgPool};

/// One PostgreSQL migration. DDL is transactional here, so there are no Rust steps and no foreign key switch.
#[derive(Debug, Clone, Copy)]
pub struct PgEntry {
    pub id: &'static str,
    pub sql: &'static str,
}

/// All PostgreSQL migrations, ascending by id.
pub const PG_MIGRATIONS: &[PgEntry] = &[
    PgEntry {
        id: "0001_baseline",
        sql: include_str!("../../migrations-pg/0001_baseline.sql"),
    },
    PgEntry {
        id: "0002_search",
        sql: include_str!("../../migrations-pg/0002_search.sql"),
    },
];

// "awm-migr": the advisory lock that lets only one starting server migrate at a time (blue/green).
const LOCK: i64 = 0x6177_6d2d_6d69_6772;

/// Applies the pending migrations in id order and returns the ids this call applied.
pub async fn run_migrations(pool: &PgPool) -> Result<Vec<String>, sqlx::Error> {
    run_list(pool, PG_MIGRATIONS).await
}

/// [`run_migrations`] for any list (tests).
pub async fn run_list(pool: &PgPool, list: &[PgEntry]) -> Result<Vec<String>, sqlx::Error> {
    let mut sorted: Vec<&PgEntry> = list.iter().collect();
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
        .filter(|id| PG_MIGRATIONS.iter().all(|m| m.id != id))
        .collect())
}

#[cfg(test)]
mod tests;
