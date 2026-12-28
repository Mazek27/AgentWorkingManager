//! Ported from `leader.test.ts`. Rows are read and written in the exact shape Node does (`leases(name, holder,
//! expires_at)` with `Date.toISOString()` text), on a temp file database shared by two handles ("two processes").

use super::*;
use awm_shared::model_d::ServerEvent;
use std::path::PathBuf;
use std::sync::atomic::AtomicU32;

const TTL: i64 = 15_000;

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static N: AtomicU32 = AtomicU32::new(0);
        let p = std::env::temp_dir().join(format!(
            "awm-leader-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn open(dir: &TempDir) -> Db<ServerEvent> {
    let db = Db::<ServerEvent>::open(dir.0.join("awm.db")).await.unwrap();
    db.migrate().await.unwrap();
    db
}

async fn row(pool: &SqlitePool, name: &str) -> Option<(String, String)> {
    sqlx::query_as("SELECT holder, expires_at FROM leases WHERE name = ?")
        .bind(name)
        .fetch_optional(pool)
        .await
        .unwrap()
}

#[test]
fn iso_is_the_javascript_format() {
    assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(iso(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
}

#[tokio::test]
async fn acquire_and_release_follow_the_node_rules() {
    let dir = TempDir::new();
    let db = open(&dir).await;
    let p = db.sqlite_pool();
    assert!(acquire_lease(p, "leader", "a", TTL, 1_000).await.unwrap());
    assert!(!acquire_lease(p, "leader", "b", TTL, 2_000).await.unwrap());
    assert!(acquire_lease(p, "leader", "a", TTL, 10_000).await.unwrap()); // renew: now expires at 25 s
    assert!(!acquire_lease(p, "leader", "b", TTL, 20_000).await.unwrap());
    assert!(acquire_lease(p, "leader", "b", TTL, 25_000).await.unwrap()); // expired: takeover
    assert!(!acquire_lease(p, "leader", "a", TTL, 26_000).await.unwrap());
    assert_eq!(
        row(p, "leader").await,
        Some(("b".into(), "1970-01-01T00:00:40.000Z".into()))
    );
    assert!(acquire_lease(p, "other", "a", TTL, 26_000).await.unwrap()); // leases are per name
    assert!(!release_lease(p, "leader", "a").await.unwrap()); // not mine
    assert!(release_lease(p, "leader", "b").await.unwrap());
    assert!(acquire_lease(p, "leader", "a", TTL, 27_000).await.unwrap());
}

#[tokio::test]
async fn a_node_written_row_is_honoured_and_ours_reads_like_node_wrote_it() {
    let dir = TempDir::new();
    let db = open(&dir).await;
    let p = db.sqlite_pool();
    // What Node's acquireLease(sqlite, 'leader', 'host:1:abc', 15000, 10_000) writes.
    sqlx::query("INSERT INTO leases (name, holder, expires_at) VALUES (?, ?, ?)")
        .bind("leader")
        .bind("node-host:1:abcdefgh")
        .bind("1970-01-01T00:00:25.000Z")
        .execute(p)
        .await
        .unwrap();
    assert!(
        !acquire_lease(p, "leader", "rust:2:x", TTL, 24_999)
            .await
            .unwrap()
    );
    assert!(
        acquire_lease(p, "leader", "rust:2:x", TTL, 25_000)
            .await
            .unwrap()
    );
    assert_eq!(
        row(p, "leader").await,
        Some(("rust:2:x".into(), "1970-01-01T00:00:40.000Z".into()))
    );
    // Node's own statement (leader.ts) on the row Rust wrote: the Rust holder is not displaced before expiry.
    let node = |holder: &'static str, now: &'static str| {
        sqlx::query(
            "INSERT INTO leases (name, holder, expires_at) VALUES (?, ?, ?)
             ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
             WHERE leases.holder = excluded.holder OR leases.expires_at <= ?",
        )
        .bind("leader")
        .bind(holder)
        .bind("1970-01-01T00:01:00.000Z")
        .bind(now)
    };
    let held = node("node-host:1:abcdefgh", "1970-01-01T00:00:30.000Z")
        .execute(p)
        .await
        .unwrap();
    assert_eq!(held.rows_affected(), 0);
    let taken = node("node-host:1:abcdefgh", "1970-01-01T00:00:40.000Z")
        .execute(p)
        .await
        .unwrap();
    assert_eq!(taken.rows_affected(), 1);
}

#[test]
fn holder_id_is_unique_and_carries_the_pid() {
    assert_ne!(process_holder_id(), process_holder_id());
    assert!(process_holder_id().contains(&format!(":{}:", std::process::id())));
}

#[tokio::test]
async fn claim_due_seeds_one_interval_out_and_one_caller_wins_each_run() {
    let db = awm_db::pgtest::test_db::<ServerEvent>().await;
    let due = async || -> (String, String) {
        awm_db::query_as("SELECT holder, expires_at FROM leases WHERE name = 'job'")
            .fetch_one(db.pool())
            .await
            .unwrap()
    };
    assert!(!claim_due(&db, "job", "a", 1_000, 0).await.unwrap()); // seeded: due at 1 s
    assert_eq!(due().await.1, iso(1_000));
    assert!(!claim_due(&db, "job", "b", 1_000, 500).await.unwrap());
    assert!(claim_due(&db, "job", "b", 1_000, 1_000).await.unwrap());
    assert!(!claim_due(&db, "job", "a", 1_000, 1_000).await.unwrap()); // already claimed: due at 2 s
    assert_eq!(due().await, ("b".into(), iso(2_000)));
    assert!(!claim_due(&db, "job", "a", 100, 1_500).await.unwrap()); // shorter interval: pulled in to 1.6 s
    assert_eq!(due().await.1, iso(1_600));
    assert!(claim_due(&db, "job", "a", 100, 1_600).await.unwrap());
}

type Events = Arc<Mutex<Vec<String>>>;
type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

async fn lease(
    pool: &(impl Clone + Into<LeaderStore>),
    holder: &str,
    events: &Events,
    now: Clock,
    renew_ms: u64,
) -> LeaderLease {
    let (e1, e2, h) = (events.clone(), events.clone(), holder.to_string());
    let h2 = h.clone();
    let mut o = LeaderLeaseOptions::new(
        Arc::new(move || e1.lock().unwrap().push(format!("{h}+"))),
        Arc::new(move || e2.lock().unwrap().push(format!("{h2}-"))),
    );
    o.holder = holder.into();
    o.now = now;
    o.renew = Duration::from_millis(renew_ms);
    start_leader_lease(pool.clone(), o).await
}

fn log_of(e: &Events) -> Vec<String> {
    e.lock().unwrap().clone()
}

/// Waits for `cond` with a generous bound, so the result does not depend on how long a loaded host takes.
async fn wait_until(cond: impl Fn() -> bool) {
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while !cond() {
        assert!(
            std::time::Instant::now() < deadline,
            "condition not reached in 30 s"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn manual(t: &Arc<AtomicI64>) -> Clock {
    let t = t.clone();
    Arc::new(move || t.load(Ordering::SeqCst))
}

#[tokio::test]
async fn two_processes_on_one_file_only_one_leads_and_release_hands_over() {
    let dir = TempDir::new();
    let (d1, d2) = (open(&dir).await, open(&dir).await);
    let events: Events = Default::default();
    let a = lease(d1.sqlite_pool(), "a", &events, Arc::new(now_ms), 50).await;
    let b = lease(d2.sqlite_pool(), "b", &events, Arc::new(now_ms), 50).await;
    assert!(a.is_leader()); // before start returns
    assert!(!b.is_leader());
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(a.is_leader() && !b.is_leader());
    assert_eq!(log_of(&events), ["a+"]);

    a.release().await;
    assert!(!a.is_leader());
    assert_eq!(log_of(&events)[..2], ["a+", "a-"]); // b may already have taken over
    wait_until(|| b.is_leader()).await;
    assert_eq!(log_of(&events), ["a+", "a-", "b+"]);
    a.release().await; // idempotent
    a.tick().await; // no-op once released
    assert!(!a.is_leader());
    b.release().await;
    assert_eq!(log_of(&events), ["a+", "a-", "b+", "b-"]);
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM leases")
        .fetch_one(d1.sqlite_pool())
        .await
        .unwrap();
    assert_eq!(n, 0);
}

#[tokio::test]
async fn takes_over_an_expired_lease_and_the_old_leader_notices() {
    let dir = TempDir::new();
    let db = open(&dir).await;
    let t = Arc::new(AtomicI64::new(0));
    let events: Events = Default::default();
    let a = lease(db.sqlite_pool(), "a", &events, manual(&t), 3_600_000).await;
    let b = lease(db.sqlite_pool(), "b", &events, manual(&t), 3_600_000).await;
    t.store(14_999, Ordering::SeqCst);
    b.tick().await;
    assert!(!b.is_leader());
    t.store(15_000, Ordering::SeqCst); // a stalled and did not renew
    b.tick().await;
    assert!(b.is_leader());
    a.tick().await;
    assert!(!a.is_leader());
    assert_eq!(log_of(&events), ["a+", "b+", "a-"]);
}

#[tokio::test]
async fn a_failing_renew_keeps_the_leader_until_its_lease_expires() {
    let dir = TempDir::new();
    let db = open(&dir).await;
    let t = Arc::new(AtomicI64::new(0));
    let events: Events = Default::default();
    let a = lease(db.sqlite_pool(), "a", &events, manual(&t), 3_600_000).await;
    sqlx::query("DROP TABLE leases")
        .execute(db.sqlite_pool())
        .await
        .unwrap();
    t.store(10_000, Ordering::SeqCst);
    a.tick().await;
    assert!(a.is_leader());
    t.store(15_000, Ordering::SeqCst);
    a.tick().await;
    assert!(!a.is_leader());
    a.release().await; // the DELETE fails too: logged, not raised
}

mod pg {
    use super::*;
    use awm_db::pgtest::with_pg;
    use sqlx::postgres::PgPoolOptions;

    const MANUAL: u64 = 3_600_000;

    /// Another process on the database of `pool`. One connection: a lock that leaked into the pool would show.
    fn process(pool: &PgPool) -> PgPool {
        PgPoolOptions::new()
            .max_connections(1)
            .connect_lazy_with((*pool.connect_options()).clone())
    }

    async fn pg_lease(pool: &PgPool, holder: &str, events: &Events, renew_ms: u64) -> LeaderLease {
        lease(pool, holder, events, Arc::new(now_ms), renew_ms).await
    }

    /// Ends the session that has the lock and waits until the server is done with it.
    async fn kill_leader_session(pool: &PgPool) {
        let ended: Vec<bool> = sqlx::query_scalar(
            "SELECT pg_terminate_backend(pid, 5000) FROM pg_locks WHERE locktype = 'advisory' AND granted
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
        )
        .fetch_all(pool)
        .await
        .unwrap();
        assert_eq!(ended, [true]);
    }

    #[tokio::test]
    async fn pg_only_one_leads_and_release_hands_over() {
        with_pg(|db| async move {
            let (p1, p2) = (process(&db), process(&db));
            let events: Events = Default::default();
            // Also the timeout of each attempt, so not shorter: a loaded host would lose the lease.
            let a = pg_lease(&p1, "a", &events, 2_000).await;
            let b = pg_lease(&p2, "b", &events, 2_000).await;
            assert!(a.is_leader() && !b.is_leader());
            for _ in 0..3 {
                a.tick().await;
                b.tick().await;
            }
            assert_eq!(log_of(&events), ["a+"]);
            // The leader's connection is its own: the pool of one still serves queries.
            sqlx::query("SELECT 1").execute(&p1).await.unwrap();

            a.release().await;
            assert!(!a.is_leader());
            wait_until(|| b.is_leader()).await;
            a.release().await; // idempotent
            a.tick().await; // no-op once released
            b.release().await;
            assert_eq!(log_of(&events), ["a+", "a-", "b+", "b-"]);
        })
        .await;
    }

    #[tokio::test]
    async fn pg_a_leader_whose_session_ends_loses_and_one_process_leads_again() {
        with_pg(|db| async move {
            let events: Events = Default::default();
            let a = pg_lease(&process(&db), "a", &events, MANUAL).await;
            let b = pg_lease(&process(&db), "b", &events, MANUAL).await;

            kill_leader_session(&db).await;
            a.tick().await;
            assert!(!a.is_leader() && !b.is_leader());
            b.tick().await;
            a.tick().await;
            assert!(b.is_leader() && !a.is_leader());
            assert_eq!(log_of(&events), ["a+", "a-", "b+"]);

            // The other way round: `a` takes over before `b` has checked its session, which `b` does at its next tick.
            kill_leader_session(&db).await;
            a.tick().await;
            b.tick().await;
            assert!(a.is_leader() && !b.is_leader());
            b.tick().await;
            assert_eq!(log_of(&events), ["a+", "a-", "b+", "a+", "b-"]);
        })
        .await;
    }

    #[tokio::test]
    async fn pg_unreachable_database_means_no_leader_and_no_panic() {
        let pool = PgPoolOptions::new()
            .connect_lazy("postgres://awm@127.0.0.1:1/awm")
            .unwrap();
        let events: Events = Default::default();
        let a = pg_lease(&pool, "a", &events, 50).await;
        a.tick().await;
        assert!(!a.is_leader());
        a.release().await;
        assert!(log_of(&events).is_empty());
    }
}
