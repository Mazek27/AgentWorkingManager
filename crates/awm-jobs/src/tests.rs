//! The runner on tokio's paused clock (no real sleeps; no database in these tests: sqlx's own timeouts must not see a
//! virtual clock) and the leader gate of `Jobs`.

use super::*;
use crate::testutil::{TempDir, fx};
use std::sync::atomic::{AtomicU32, Ordering};

const MIN: Duration = Duration::from_secs(60);

async fn settle() {
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
}

async fn advance(d: Duration) {
    tokio::time::advance(d).await;
    settle().await;
}

fn counting(n: &Arc<AtomicU32>) -> impl Fn() -> Tick + Send + 'static {
    let n = n.clone();
    move || {
        let n = n.clone();
        Box::pin(async move {
            n.fetch_add(1, Ordering::SeqCst);
        })
    }
}

#[tokio::test(start_paused = true)]
async fn runs_at_start_then_every_period() {
    let n = Arc::new(AtomicU32::new(0));
    let h = spawn_periodic("t", MIN, true, counting(&n));
    settle().await;
    assert_eq!(n.load(Ordering::SeqCst), 1);
    advance(MIN - Duration::from_secs(1)).await;
    assert_eq!(n.load(Ordering::SeqCst), 1);
    advance(Duration::from_secs(1)).await;
    assert_eq!(n.load(Ordering::SeqCst), 2);
    for _ in 0..3 {
        advance(MIN).await;
    }
    assert_eq!(n.load(Ordering::SeqCst), 5);
    h.abort();
}

#[tokio::test(start_paused = true)]
async fn first_run_after_one_period_when_not_at_start() {
    let n = Arc::new(AtomicU32::new(0));
    let h = spawn_periodic("t", MIN, false, counting(&n));
    settle().await;
    assert_eq!(n.load(Ordering::SeqCst), 0);
    advance(MIN - Duration::from_secs(1)).await;
    assert_eq!(n.load(Ordering::SeqCst), 0);
    advance(Duration::from_secs(1)).await;
    assert_eq!(n.load(Ordering::SeqCst), 1);
    h.abort();
}

#[tokio::test(start_paused = true)]
async fn abort_stops_the_loop_and_drops_a_running_tick() {
    let (started, finished) = (Arc::new(AtomicU32::new(0)), Arc::new(AtomicU32::new(0)));
    let (s, f) = (started.clone(), finished.clone());
    let h = spawn_periodic("t", MIN, true, move || {
        let (s, f) = (s.clone(), f.clone());
        Box::pin(async move {
            s.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(MIN * 10).await;
            f.fetch_add(1, Ordering::SeqCst);
        })
    });
    settle().await;
    assert_eq!(started.load(Ordering::SeqCst), 1);
    h.abort();
    advance(MIN * 30).await;
    assert_eq!(started.load(Ordering::SeqCst), 1);
    assert_eq!(
        finished.load(Ordering::SeqCst),
        0,
        "the abandoned tick did not finish"
    );
}

#[tokio::test(start_paused = true)]
async fn ticks_never_overlap_and_a_long_tick_causes_no_burst() {
    let (started, running, overlapped) = (
        Arc::new(AtomicU32::new(0)),
        Arc::new(AtomicU32::new(0)),
        Arc::new(AtomicU32::new(0)),
    );
    let (s, r, o) = (started.clone(), running.clone(), overlapped.clone());
    let h = spawn_periodic("t", MIN, true, move || {
        let (s, r, o) = (s.clone(), r.clone(), o.clone());
        Box::pin(async move {
            s.fetch_add(1, Ordering::SeqCst);
            if r.fetch_add(1, Ordering::SeqCst) > 0 {
                o.fetch_add(1, Ordering::SeqCst);
            }
            tokio::time::sleep(MIN * 5 / 2).await; // 150 s: two periods pass while it works
            r.fetch_sub(1, Ordering::SeqCst);
        })
    });
    settle().await;
    advance(MIN * 2).await;
    assert_eq!(started.load(Ordering::SeqCst), 1);
    advance(MIN).await; // 180 s: the first tick ended at 150 s, the next starts at once, once
    assert_eq!(started.load(Ordering::SeqCst), 2);
    assert_eq!(overlapped.load(Ordering::SeqCst), 0);
    h.abort();
}

#[tokio::test(start_paused = true)]
async fn a_panicking_tick_does_not_end_the_loop() {
    let n = Arc::new(AtomicU32::new(0));
    let c = n.clone();
    let h = spawn_periodic("t", MIN, true, move || {
        let c = c.clone();
        Box::pin(async move {
            if c.fetch_add(1, Ordering::SeqCst) == 0 {
                panic!("boom");
            }
        })
    });
    settle().await;
    assert_eq!(n.load(Ordering::SeqCst), 1);
    advance(MIN).await;
    assert_eq!(n.load(Ordering::SeqCst), 2);
    h.abort();
}

async fn jobs_fx(dir: &TempDir) -> Jobs {
    let f = fx().await;
    Jobs::new(
        JobsDeps {
            services: f.services.clone(),
            db: f.db.clone(),
            metrics: f.metrics.clone(),
            github: Arc::new(GithubClient::new(Default::default())),
            rate_pause: Arc::new(MemoryRatePause::default()),
            dispatcher: None,
        },
        JobsConfig {
            db_path: dir.path().join("awm.db"),
            holder: "test:1:x".into(),
            clock: system_clock(),
            message_retention_days: 14.0,
            maintenance_every_ms: 3_600_000,
            backup: BackupConfig {
                enabled: true,
                cron: "0 3 * * *".into(),
                time_zone: "UTC".into(),
                keep: 14,
                max_age_days: 30,
            },
            env: {
                let d = dir.path().display().to_string();
                Arc::new(move |k| (k == "AWM_BACKUP_DIR").then(|| d.clone()))
            },
        },
    )
}

#[tokio::test]
async fn the_leader_gate_starts_every_loop_once_and_stop_ends_them() {
    let dir = TempDir::new("gate");
    let jobs = jobs_fx(&dir).await;
    assert!(!jobs.is_running());
    jobs.start();
    assert!(jobs.is_running());
    let loops = jobs.running.lock().unwrap().len();
    // stale, archive, retention, notification, device codes, maintenance (+ seed), backup (+ seed), 7 scheduler jobs
    assert_eq!(loops, 16);
    jobs.start(); // acquiring the lease twice does not double the loops
    assert_eq!(jobs.running.lock().unwrap().len(), loops);
    jobs.stop();
    assert!(!jobs.is_running());
    jobs.start(); // a later lease acquisition starts them again
    assert_eq!(jobs.running.lock().unwrap().len(), loops);
    jobs.shutdown().await;
    assert!(!jobs.is_running());
}

#[tokio::test]
async fn disabled_jobs_are_not_started() {
    let dir = TempDir::new("off");
    let mut jobs = jobs_fx(&dir).await;
    jobs.cfg.message_retention_days = 0.0;
    jobs.cfg.maintenance_every_ms = 0;
    jobs.cfg.backup.enabled = false;
    jobs.start();
    // stale, archive, notification, device codes + 7 scheduler jobs
    assert_eq!(jobs.running.lock().unwrap().len(), 11);
    jobs.shutdown().await;
}
