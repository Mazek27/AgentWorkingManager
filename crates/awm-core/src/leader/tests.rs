use super::*;
use awm_db::pgtest::with_pg;
use awm_shared::model_d::ServerEvent;
use sqlx::postgres::PgPoolOptions;

#[test]
fn iso_is_the_javascript_format() {
    assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(iso(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
}

#[test]
fn holder_id_is_unique_and_carries_the_pid() {
    assert_ne!(process_holder_id(), process_holder_id());
    assert!(process_holder_id().contains(&format!(":{}:", std::process::id())));
}

#[tokio::test]
async fn claim_due_at_seeds_the_next_run_and_one_caller_wins_each_run() {
    let db = awm_db::pgtest::test_db::<ServerEvent>().await;
    let due = async || -> (String, String) {
        awm_db::query_as("SELECT holder, expires_at FROM leases WHERE name = 'job'")
            .fetch_one(db.pool())
            .await
            .unwrap()
    };
    assert!(!claim_due_at(&db, "job", "a", &iso(1_000), 0).await.unwrap()); // seeded: due at 1 s
    assert_eq!(due().await.1, iso(1_000));
    assert!(
        !claim_due_at(&db, "job", "b", &iso(1_500), 500)
            .await
            .unwrap()
    );
    assert!(
        claim_due_at(&db, "job", "b", &iso(2_000), 1_000)
            .await
            .unwrap()
    );
    assert!(
        !claim_due_at(&db, "job", "a", &iso(2_000), 1_000)
            .await
            .unwrap()
    ); // already claimed: due at 2 s
    assert_eq!(due().await, ("b".into(), iso(2_000)));
    assert!(
        !claim_due_at(&db, "job", "a", &iso(1_600), 1_500)
            .await
            .unwrap()
    ); // earlier next run: pulled in to 1.6 s
    assert_eq!(due().await.1, iso(1_600));
    assert!(
        claim_due_at(&db, "job", "a", &iso(1_700), 1_600)
            .await
            .unwrap()
    );
}

type Events = Arc<Mutex<Vec<String>>>;

async fn lease(pool: &PgPool, holder: &str, events: &Events, renew_ms: u64) -> LeaderLease {
    let (e1, e2, h) = (events.clone(), events.clone(), holder.to_string());
    let h2 = h.clone();
    let mut o = LeaderLeaseOptions::new(
        Arc::new(move || e1.lock().unwrap().push(format!("{h}+"))),
        Arc::new(move || e2.lock().unwrap().push(format!("{h2}-"))),
    );
    o.renew = Duration::from_millis(renew_ms);
    start_leader_lease(pool, o).await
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

const MANUAL: u64 = 3_600_000;

/// Another process on the database of `pool`. One connection: a lock that leaked into the pool would show.
fn process(pool: &PgPool) -> PgPool {
    PgPoolOptions::new()
        .max_connections(1)
        .connect_lazy_with((*pool.connect_options()).clone())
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
        let a = lease(&p1, "a", &events, 2_000).await;
        let b = lease(&p2, "b", &events, 2_000).await;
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
        let a = lease(&process(&db), "a", &events, MANUAL).await;
        let b = lease(&process(&db), "b", &events, MANUAL).await;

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
    let a = lease(&pool, "a", &events, 50).await;
    a.tick().await;
    assert!(!a.is_leader());
    a.release().await;
    assert!(log_of(&events).is_empty());
}
