//! Operational maintenance of the SQLite file (port of `runMaintenance`, `shouldVacuum` and `maintenanceSummary` of
//! `db/maintenance.ts`): `PRAGMA optimize`, `wal_checkpoint(TRUNCATE)` (PASSIVE when blocked) and a conditional
//! `VACUUM` with the Node thresholds. Not domain state: no services, activity log or events.
//!
//! Everything here is SQLite-only (`-- dialect: sqlite`, ADR-7); the PostgreSQL stage replaces it (autovacuum).

use sqlx::{SqliteConnection, SqlitePool};
use std::path::Path;

/// VACUUM only when at least this share of the pages is free ...
pub const VACUUM_MIN_FREE_RATIO: f64 = 0.2;
/// ... and the free pages add up to at least this many bytes.
pub const VACUUM_MIN_FREE_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VacuumThresholds {
    pub min_free_ratio: f64,
    pub min_free_bytes: u64,
}

impl Default for VacuumThresholds {
    fn default() -> Self {
        Self {
            min_free_ratio: VACUUM_MIN_FREE_RATIO,
            min_free_bytes: VACUUM_MIN_FREE_BYTES,
        }
    }
}

/// Page statistics used by the VACUUM decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PageStats {
    pub free_pages: u64,
    pub page_count: u64,
    pub page_size: u64,
}

/// Which checkpoint ran: TRUNCATE, or PASSIVE when TRUNCATE was blocked by a reader / writer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Checkpoint {
    Truncate,
    Passive,
}

/// Result of one pass; `ok == false` carries `error` (the pass never panics or returns `Err`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct MaintenanceResult {
    pub ok: bool,
    pub checkpoint: Option<Checkpoint>,
    /// True when TRUNCATE reported busy.
    pub busy: bool,
    pub stats: Option<PageStats>,
    pub vacuumed: bool,
    /// File size before / after VACUUM (only when it ran).
    pub bytes_before: Option<u64>,
    pub bytes_after: Option<u64>,
    pub error: Option<String>,
}

/// VACUUM is worth it when enough pages are free, both relatively and in bytes.
pub fn should_vacuum(stats: &PageStats, t: &VacuumThresholds) -> bool {
    if stats.page_count == 0 {
        return false;
    }
    stats.free_pages * stats.page_size >= t.min_free_bytes
        && stats.free_pages as f64 / stats.page_count as f64 >= t.min_free_ratio
}

async fn pragma_u64(conn: &mut SqliteConnection, name: &str) -> Result<u64, sqlx::Error> {
    // -- dialect: sqlite
    let v: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!("pragma {name}")))
        .fetch_one(conn)
        .await?;
    Ok(v.max(0) as u64)
}

/// `PRAGMA wal_checkpoint(<mode>)` -> its `busy` column.
async fn checkpoint(conn: &mut SqliteConnection, mode: &str) -> Result<bool, sqlx::Error> {
    // -- dialect: sqlite
    let (busy, _, _): (i64, i64, i64) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "pragma wal_checkpoint({mode})"
    )))
    .fetch_one(conn)
    .await?;
    Ok(busy != 0)
}

/// Path of the main database file of `conn` (`None` for `:memory:` / temp databases).
pub(crate) async fn main_db_file(
    conn: &mut SqliteConnection,
) -> Result<Option<String>, sqlx::Error> {
    // -- dialect: sqlite
    let row: Option<(String,)> =
        sqlx::query_as("select file from pragma_database_list where name = 'main'")
            .fetch_optional(conn)
            .await?;
    Ok(row.map(|r| r.0).filter(|f| !f.is_empty()))
}

fn file_size(path: &Option<String>) -> Option<u64> {
    std::fs::metadata(Path::new(path.as_deref()?))
        .ok()
        .map(|m| m.len())
}

async fn pass(
    conn: &mut SqliteConnection,
    t: &VacuumThresholds,
    r: &mut MaintenanceResult,
) -> Result<(), sqlx::Error> {
    // optimize first: it may write (ANALYZE), and the checkpoint below should leave an empty WAL behind.
    // -- dialect: sqlite
    sqlx::query("pragma optimize").execute(&mut *conn).await?;
    r.checkpoint = Some(Checkpoint::Truncate);
    if checkpoint(conn, "TRUNCATE").await? {
        r.busy = true;
        checkpoint(conn, "PASSIVE").await?;
        r.checkpoint = Some(Checkpoint::Passive);
    }
    let stats = PageStats {
        free_pages: pragma_u64(conn, "freelist_count").await?,
        page_count: pragma_u64(conn, "page_count").await?,
        page_size: pragma_u64(conn, "page_size").await?,
    };
    r.stats = Some(stats);
    if should_vacuum(&stats, t) {
        let file = main_db_file(conn).await?;
        let before = file_size(&file);
        // -- dialect: sqlite
        sqlx::query("vacuum").execute(&mut *conn).await?;
        // VACUUM in WAL mode writes through the WAL; fold it back so the file actually shrinks.
        checkpoint(conn, "TRUNCATE").await?;
        r.vacuumed = true;
        r.bytes_before = before;
        r.bytes_after = file_size(&file);
    }
    Ok(())
}

/// One maintenance pass on one connection (VACUUM must not run inside a transaction). Never fails: errors come back
/// as `ok == false` with `error`.
pub async fn run_maintenance_on(
    conn: &mut SqliteConnection,
    t: &VacuumThresholds,
) -> MaintenanceResult {
    let mut r = MaintenanceResult::default();
    match pass(conn, t, &mut r).await {
        Ok(()) => r.ok = true,
        Err(e) => r.error = Some(e.to_string()),
    }
    r
}

/// [`run_maintenance_on`] on a connection of the pool.
pub async fn run_maintenance(pool: &SqlitePool, t: &VacuumThresholds) -> MaintenanceResult {
    match pool.acquire().await {
        Ok(mut conn) => run_maintenance_on(&mut conn, t).await,
        Err(e) => MaintenanceResult {
            error: Some(e.to_string()),
            ..Default::default()
        },
    }
}

/// One log line for a maintenance pass (same text as the Node server).
pub fn maintenance_summary(r: &MaintenanceResult) -> String {
    if !r.ok {
        return format!(
            "maintenance failed: {}",
            r.error.as_deref().unwrap_or("unknown error")
        );
    }
    let cp = match r.checkpoint {
        Some(Checkpoint::Passive) => "PASSIVE",
        _ => "TRUNCATE",
    };
    let busy = if r.busy { " (TRUNCATE was busy)" } else { "" };
    let mut parts = vec!["optimize".to_string(), format!("checkpoint {cp}{busy}")];
    if r.vacuumed {
        let mb = |n: Option<u64>| {
            n.map_or("?".to_string(), |n| {
                format!("{:.1} MB", n as f64 / 1024.0 / 1024.0)
            })
        };
        parts.push(format!(
            "vacuum {} -> {}",
            mb(r.bytes_before),
            mb(r.bytes_after)
        ));
    } else {
        let s = r.stats.unwrap_or(PageStats {
            free_pages: 0,
            page_count: 0,
            page_size: 0,
        });
        parts.push(format!(
            "no vacuum ({}/{} pages free)",
            s.free_pages, s.page_count
        ));
    }
    format!("maintenance: {}", parts.join(", "))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Db;
    use crate::testutil::TempDir;

    async fn open(dir: &TempDir) -> Db<()> {
        let db = Db::<()>::open(dir.path().join("awm.db")).await.unwrap();
        sqlx::query("create table t(id integer primary key, v text)")
            .execute(db.sqlite_pool())
            .await
            .unwrap();
        db
    }

    async fn fill(db: &Db<()>, rows: usize) {
        let mut tx = db.sqlite_pool().begin().await.unwrap();
        for _ in 0..rows {
            sqlx::query("insert into t(v) values (?)")
                .bind("x".repeat(2000))
                .execute(&mut *tx)
                .await
                .unwrap();
        }
        tx.commit().await.unwrap();
    }

    #[tokio::test]
    async fn truncates_the_wal_file() {
        let dir = TempDir::new("maint");
        let db = open(&dir).await;
        fill(&db, 20).await;
        let wal = dir.path().join("awm.db-wal");
        assert!(std::fs::metadata(&wal).unwrap().len() > 0);
        let r = run_maintenance(db.sqlite_pool(), &VacuumThresholds::default()).await;
        assert!(r.ok && !r.vacuumed, "{r:?}");
        assert_eq!(r.checkpoint, Some(Checkpoint::Truncate));
        assert_eq!(std::fs::metadata(&wal).unwrap().len(), 0);
        assert!(
            maintenance_summary(&r)
                .starts_with("maintenance: optimize, checkpoint TRUNCATE, no vacuum (")
        );
    }

    #[tokio::test]
    async fn vacuums_only_above_the_thresholds() {
        let dir = TempDir::new("maint");
        let db = open(&dir).await;
        assert!(
            !run_maintenance(db.sqlite_pool(), &VacuumThresholds::default())
                .await
                .vacuumed
        );
        fill(&db, 1500).await;
        sqlx::query("delete from t")
            .execute(db.sqlite_pool())
            .await
            .unwrap();
        // Checkpoint through maintenance with an impossible byte threshold: no VACUUM, free pages visible.
        let skipped = run_maintenance(
            db.sqlite_pool(),
            &VacuumThresholds {
                min_free_bytes: u64::MAX,
                ..Default::default()
            },
        )
        .await;
        assert!(skipped.ok && !skipped.vacuumed, "{skipped:?}");
        let s = skipped.stats.unwrap();
        assert!(s.free_pages * s.page_size >= VACUUM_MIN_FREE_BYTES);
        let before = std::fs::metadata(dir.path().join("awm.db")).unwrap().len();

        let r = run_maintenance(db.sqlite_pool(), &VacuumThresholds::default()).await;
        assert!(r.ok && r.vacuumed, "{r:?}");
        assert!(std::fs::metadata(dir.path().join("awm.db")).unwrap().len() < before / 4);
        assert!(r.bytes_after.unwrap() < r.bytes_before.unwrap());
        let free: i64 = sqlx::query_scalar("pragma freelist_count")
            .fetch_one(db.sqlite_pool())
            .await
            .unwrap();
        assert_eq!(free, 0);
        assert!(maintenance_summary(&r).contains("vacuum "));
    }

    #[tokio::test]
    async fn falls_back_to_passive_when_a_reader_blocks_truncate() {
        let dir = TempDir::new("maint");
        let db = open(&dir).await;
        fill(&db, 1).await;
        let mut reader = db.sqlite_pool().acquire().await.unwrap();
        sqlx::query("begin").execute(&mut *reader).await.unwrap();
        let _: i64 = sqlx::query_scalar("select count(*) from t")
            .fetch_one(&mut *reader)
            .await
            .unwrap(); // holds a read snapshot
        fill(&db, 1).await; // a WAL frame the reader still needs
        let mut conn = db.sqlite_pool().acquire().await.unwrap();
        sqlx::query("pragma busy_timeout = 0")
            .execute(&mut *conn)
            .await
            .unwrap();
        let r = run_maintenance_on(&mut conn, &VacuumThresholds::default()).await;
        assert!(r.ok && r.busy, "{r:?}");
        assert_eq!(r.checkpoint, Some(Checkpoint::Passive));
        assert!(maintenance_summary(&r).contains("(TRUNCATE was busy)"));
        sqlx::query("commit").execute(&mut *reader).await.unwrap();
    }

    #[tokio::test]
    async fn never_fails_on_a_closed_pool() {
        let dir = TempDir::new("maint");
        let db = open(&dir).await;
        db.sqlite_pool().close().await;
        let r = run_maintenance(db.sqlite_pool(), &VacuumThresholds::default()).await;
        assert!(!r.ok);
        assert!(r.error.is_some());
        assert!(maintenance_summary(&r).starts_with("maintenance failed: "));
    }

    #[test]
    fn should_vacuum_needs_both_ratio_and_bytes() {
        let s = |free_pages, page_count| PageStats {
            free_pages,
            page_count,
            page_size: 4096,
        };
        let d = VacuumThresholds::default();
        assert!(should_vacuum(&s(1000, 2000), &d)); // 50 %, ~3.9 MiB
        assert!(!should_vacuum(&s(10, 20), &d)); // 50 % but 40 KiB
        assert!(!should_vacuum(&s(1000, 10_000), &d)); // 4 MiB but 10 %
        assert!(should_vacuum(&s(256, 1280), &d)); // exactly at both thresholds
        assert!(!should_vacuum(&s(0, 0), &d));
        let loose = VacuumThresholds {
            min_free_ratio: 0.1,
            min_free_bytes: 1,
        };
        assert!(should_vacuum(&s(10, 20), &loose));
    }

    /// `AWM_DB_COPY=/path/to/awm.db`: a file holding the runtime vec0 table `search_vec` (the module is not loaded here)
    /// must still optimize, checkpoint, VACUUM and `VACUUM INTO` (works on its own copy, never the original).
    #[tokio::test]
    async fn live_copy_with_vec0_table_maintains_and_backs_up() {
        let Some(src) = std::env::var_os("AWM_DB_COPY") else {
            return;
        };
        let dir = TempDir::new("maint-live");
        let path = dir.path().join("awm.db");
        std::fs::copy(src, &path).unwrap();
        let db = Db::<()>::open(&path).await.unwrap();
        let has_vec: i64 =
            sqlx::query_scalar("select count(*) from sqlite_master where name = 'search_vec'")
                .fetch_one(db.sqlite_pool())
                .await
                .unwrap();
        eprintln!("search_vec present: {has_vec}");
        let forced = VacuumThresholds {
            min_free_ratio: 0.0,
            min_free_bytes: 0,
        };
        let r = run_maintenance(db.sqlite_pool(), &forced).await;
        eprintln!("{}", maintenance_summary(&r));
        assert!(r.ok && r.vacuumed, "{r:?}");
        let out = dir.path().join("b").join("x.db.gz");
        let b = crate::backup::backup_db(db.sqlite_pool(), &out, false)
            .await
            .unwrap();
        eprintln!("backup {b:?}");
        assert!(b.tasks > 0);
    }
}
