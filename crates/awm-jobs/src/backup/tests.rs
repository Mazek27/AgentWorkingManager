//! Ported from `backup-scheduler.test.ts` (config, retention, a run, the due claim) and `backup-activity.test.ts`
//! (the activity mapping; `recordInAllProjects` is tested with the activity service). Every backup goes to a temp
//! directory; the clock is an injected epoch ms.

use super::*;
use crate::testutil::{TempDir, fx_at};
use awm_db::backup_copy::{BackupCopyOptions, create_backup_copy};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

const DAY: i64 = 86_400_000;

fn ms(iso: &str) -> i64 {
    DateTime::parse_from_rfc3339(iso)
        .unwrap()
        .timestamp_millis()
}

fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> + use<> {
    let m: std::collections::HashMap<String, String> = pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    move |k| m.get(k).cloned()
}

fn parse(pairs: &[(&str, &str)]) -> (BackupConfig, Vec<String>) {
    let mut warns = vec![];
    let cfg = parse_backup_env(&env_of(pairs), &mut |m| warns.push(m.to_string()));
    (cfg, warns)
}

// --- parseBackupEnv / resolveBackupConfig

#[test]
fn defaults() {
    let (c, w) = parse(&[]);
    assert_eq!(
        (c.enabled, c.cron.as_str(), c.keep, c.max_age_days),
        (true, "0 3 * * *", 14, 30)
    );
    assert_eq!(c.time_zone, process_time_zone());
    assert!(w.is_empty());
}

#[test]
fn reads_the_variables() {
    let (c, _) = parse(&[
        ("AWM_BACKUP_CRON", "*/5 * * * *"),
        ("AWM_BACKUP_TZ", "Europe/Warsaw"),
        ("AWM_BACKUP_KEEP", "3"),
        ("AWM_BACKUP_MAX_AGE_DAYS", "0"),
    ]);
    assert_eq!(
        c,
        BackupConfig {
            enabled: true,
            cron: "*/5 * * * *".into(),
            time_zone: "Europe/Warsaw".into(),
            keep: 3,
            max_age_days: 0
        }
    );
}

#[test]
fn disables_on_the_off_words() {
    for v in ["off", "none", "0", "false", "OFF"] {
        assert!(!parse(&[("AWM_BACKUP_CRON", v)]).0.enabled, "{v}");
    }
}

#[test]
fn warns_and_falls_back_on_invalid_values() {
    let (c, w) = parse(&[
        ("AWM_BACKUP_CRON", "nope"),
        ("AWM_BACKUP_TZ", "Mars/Base"),
        ("AWM_BACKUP_KEEP", "-2"),
        ("AWM_BACKUP_MAX_AGE_DAYS", "x"),
    ]);
    assert_eq!(
        (c.enabled, c.cron.as_str(), c.keep, c.max_age_days),
        (true, "0 3 * * *", 14, 30)
    );
    assert_eq!(w.len(), 4, "{w:?}");
}

#[test]
fn an_in_memory_database_never_backs_up() {
    let env = env_of(&[]);
    let cfg = |p: &str| resolve_backup_config(Path::new(p), &env, &mut |_| {});
    assert!(cfg("/x/awm.db").enabled);
    assert!(!cfg(":memory:").enabled);
    assert!(!cfg("").enabled);
}

// --- applyRetention

struct Dir {
    dir: TempDir,
    now: i64,
}

impl Dir {
    fn new() -> Self {
        Self {
            dir: TempDir::new("retention"),
            now: ms("2026-06-30T12:00:00Z"),
        }
    }
    fn touch(&self, name: &str, age_days: i64) {
        let p = self.dir.path().join(name);
        std::fs::write(&p, "x").unwrap();
        let t = SystemTime::UNIX_EPOCH + Duration::from_millis((self.now - age_days * DAY) as u64);
        std::fs::File::options()
            .write(true)
            .open(p)
            .unwrap()
            .set_modified(t)
            .unwrap();
    }
    fn left(&self) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(self.dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        v.sort();
        v
    }
    fn prune(&self, keep: u64, max_age: u64) -> Vec<String> {
        let mut p = apply_retention(self.dir.path(), keep, max_age, self.now).unwrap();
        p.sort();
        p
    }
}

#[test]
fn keeps_the_newest_n_per_group_by_the_stamp_in_the_name() {
    let d = Dir::new();
    for i in 1..=5 {
        d.touch(&format!("awm-2026062{i}-030000.db"), 0); // same mtime: the name decides
    }
    for i in 1..=3 {
        d.touch(&format!("awm-deploy-2026060{i}-000000.db"), 0);
    }
    assert_eq!(
        d.prune(2, 0),
        [
            "awm-20260621-030000.db",
            "awm-20260622-030000.db",
            "awm-20260623-030000.db",
            "awm-deploy-20260601-000000.db"
        ]
    );
    assert_eq!(
        d.left(),
        [
            "awm-20260624-030000.db",
            "awm-20260625-030000.db",
            "awm-deploy-20260602-000000.db",
            "awm-deploy-20260603-000000.db"
        ]
    );
}

#[test]
fn deletes_files_older_than_max_age_but_always_keeps_the_newest_of_a_group() {
    let d = Dir::new();
    d.touch("awm-20260101-030000.db", 100);
    d.touch("awm-20260201-030000.db", 90);
    d.touch("awm-20260620-030000.db", 10);
    d.touch("awm-deploy-20260101-000000.db", 200);
    assert_eq!(
        d.prune(0, 30),
        ["awm-20260101-030000.db", "awm-20260201-030000.db"]
    );
    // a lone old deploy backup stays
    assert_eq!(
        d.left(),
        ["awm-20260620-030000.db", "awm-deploy-20260101-000000.db"]
    );
}

#[test]
fn zero_limits_delete_nothing_and_foreign_files_are_never_touched() {
    let d = Dir::new();
    d.touch("awm-20260101-030000.db", 400);
    d.touch("awm-20260102-030000.db", 399);
    d.touch("awm-pre-import-20260101-030000.db", 400);
    d.touch("awm-pre-restore-20260101-030000.db", 400);
    d.touch("notes.txt", 400);
    d.touch(BACKUP_STATE_FILE, 400);
    assert!(d.prune(0, 0).is_empty());
    assert_eq!(d.prune(1, 1), ["awm-20260101-030000.db"]);
    assert_eq!(
        d.left(),
        [
            "awm-20260102-030000.db",
            "awm-backup-state.json",
            "awm-pre-import-20260101-030000.db",
            "awm-pre-restore-20260101-030000.db",
            "notes.txt"
        ]
    );
}

#[test]
fn prunes_raw_and_compressed_files_of_one_group_together() {
    let d = Dir::new();
    d.touch("awm-20260101-030000.db", 50); // old raw backups from before compression
    d.touch("awm-20260102-030000.db", 49);
    d.touch("awm-20260620-030000.db.gz", 2);
    d.touch("awm-20260621-030000-2.db.gz", 1);
    d.touch("awm-deploy-20260101-000000.db", 50);
    d.touch("awm-deploy-20260620-000000.db.gz", 1);
    d.touch("awm-pre-import-20260101-030000.db.gz", 400);
    assert_eq!(
        d.prune(2, 30),
        [
            "awm-20260101-030000.db",
            "awm-20260102-030000.db",
            "awm-deploy-20260101-000000.db"
        ]
    );
    assert_eq!(
        d.left(),
        [
            "awm-20260620-030000.db.gz",
            "awm-20260621-030000-2.db.gz",
            "awm-deploy-20260620-000000.db.gz",
            "awm-pre-import-20260101-030000.db.gz"
        ]
    );
}

#[test]
fn counts_suffixed_names_in_the_scheduled_group_and_tolerates_a_missing_directory() {
    let d = Dir::new();
    d.touch("awm-20260620-030000.db", 1);
    d.touch("awm-20260620-030000-2.db", 1);
    assert_eq!(d.prune(1, 0).len(), 1);
    let missing = d.dir.path().join("missing");
    assert!(apply_retention(&missing, 1, 1, d.now).unwrap().is_empty());
}

// --- backup-activity.test.ts

fn run(f: impl FnOnce(&mut BackupLastRun)) -> BackupLastRun {
    let mut r = BackupLastRun {
        last_run_at: "2026-10-20T03:00:00.000Z".into(),
        ok: true,
        stage: None,
        file: "awm-20261020-030000.db".into(),
        bytes: 2048,
        duration_ms: 12.0,
        error: None,
        pruned: vec!["a.db".into(), "b.db".into()],
        copy: None,
    };
    f(&mut r);
    r
}

#[test]
fn maps_a_successful_run_with_copy_target_and_retention_error() {
    let (t, p) = backup_activity(&run(|_| {}));
    assert_eq!(t, ActivityType::BackupCompleted);
    assert_eq!(
        serde_json::Value::Object(p),
        json!({"file": "awm-20261020-030000.db", "bytes": 2048, "durationMs": 12.0, "pruned": 2})
    );
    let (_, p) = backup_activity(&run(|r| {
        r.stage = Some(BackupStage::Retention);
        r.error = Some("EPERM".into());
        r.copy = Some(BackupCopyResult {
            ok: true,
            target: Some("/mnt/nas".into()),
            error: None,
        });
    }));
    assert_eq!(p["copied"], "/mnt/nas");
    assert_eq!(p["retentionError"], "EPERM");
}

#[test]
fn maps_failures_cutting_long_text() {
    let (t, p) = backup_activity(&run(|r| {
        r.ok = false;
        r.stage = Some(BackupStage::Copy);
        r.error = Some("x".repeat(900));
        r.copy = Some(BackupCopyResult {
            ok: false,
            target: Some("t".repeat(300)),
            error: Some("e".into()),
        });
    }));
    assert_eq!(t, ActivityType::BackupFailed);
    assert_eq!(p["stage"], "copy");
    assert_eq!(p["file"], "awm-20261020-030000.db");
    assert_eq!(p["error"].as_str().unwrap().chars().count(), 500);
    assert_eq!(p["copyTarget"].as_str().unwrap().chars().count(), 200);
    let (_, p) = backup_activity(&run(|r| {
        r.ok = false;
        r.stage = Some(BackupStage::Backup);
        r.file = String::new();
        r.error = Some("disk full".into());
    }));
    assert_eq!(
        serde_json::Value::Object(p),
        json!({"stage": "backup", "error": "disk full"})
    );
}

#[test]
fn summary_lines() {
    assert_eq!(
        backup_summary(&run(|r| r.bytes = 3 * 1024 * 1024)),
        "[awm] backup: wrote awm-20261020-030000.db (3.0 MiB) in 0.0s; pruned 2"
    );
    let copied = run(|r| {
        r.copy = Some(BackupCopyResult {
            ok: true,
            target: Some("/mnt/nas".into()),
            error: None,
        })
    });
    assert!(backup_summary(&copied).ends_with("; copied to /mnt/nas"));
    let failed = run(|r| {
        r.ok = false;
        r.stage = Some(BackupStage::Copy);
        r.error = Some("exit 3".into());
        r.copy = Some(BackupCopyResult {
            ok: false,
            target: Some("rsync".into()),
            error: Some("exit 3".into()),
        });
    });
    assert_eq!(
        backup_summary(&failed),
        "[awm] backup failed (copy) [rsync]: exit 3 (awm-20261020-030000.db)"
    );
}

// --- runBackup and the state file

struct Bk {
    dir: TempDir,
    fx: crate::testutil::Fx,
}

async fn bk() -> Bk {
    let dir = TempDir::new("run");
    let fx = fx_at(dir.path().join("awm.db").to_str().unwrap(), |s| s).await;
    fx.register("alice", "demo").await;
    Bk { dir, fx }
}

impl Bk {
    fn dir(&self) -> PathBuf {
        self.dir.path().join("bk")
    }
    fn env(&self) -> impl Fn(&str) -> Option<String> + use<> {
        let d = self.dir().display().to_string();
        move |k| (k == "AWM_BACKUP_DIR").then(|| d.clone())
    }
    fn db_path(&self) -> PathBuf {
        self.dir.path().join("awm.db")
    }
}

fn cfg(keep: u64, max_age_days: u64) -> BackupConfig {
    BackupConfig {
        enabled: true,
        cron: "0 3 * * *".into(),
        time_zone: "UTC".into(),
        keep,
        max_age_days,
    }
}

#[tokio::test]
async fn a_run_writes_the_backup_and_the_state_file_and_prunes() {
    let b = bk().await;
    let (dir, now) = (b.dir(), ms("2026-06-30T12:00:00Z"));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("awm-20200101-000000.db"), "old").unwrap();
    std::fs::write(dir.join("awm-20200102-000000.db"), "old2").unwrap();
    let r = run_backup(
        &b.fx.db,
        &b.db_path(),
        &cfg(2, 0),
        None,
        &b.env(),
        &move || now,
    )
    .await;
    assert!(r.ok, "{r:?}");
    assert!(
        Regex::new(r"^awm-\d{8}-\d{6}\.db\.gz$")
            .unwrap()
            .is_match(&r.file),
        "{}",
        r.file
    );
    assert!(r.bytes > 0);
    assert_eq!(r.pruned, ["awm-20200101-000000.db"]);
    assert!(dir.join(&r.file).exists());
    assert_eq!(read_backup_state(&dir).unwrap(), r);
    let names: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    assert!(names.iter().all(|n| !n.contains(".tmp-")), "{names:?}");
}

#[tokio::test]
async fn a_second_run_in_the_same_second_gets_a_numbered_name() {
    let b = bk().await;
    let now = ms("2026-06-30T12:00:00Z");
    let a = run_backup(
        &b.fx.db,
        &b.db_path(),
        &cfg(0, 0),
        None,
        &b.env(),
        &move || now,
    )
    .await;
    let c = run_backup(
        &b.fx.db,
        &b.db_path(),
        &cfg(0, 0),
        None,
        &b.env(),
        &move || now,
    )
    .await;
    assert!(a.ok && c.ok);
    assert_ne!(a.file, c.file);
    assert!(c.file.contains("-2.db.gz"), "{}", c.file);
}

#[tokio::test]
async fn a_backup_failure_is_a_failed_run_with_the_stage() {
    let b = bk().await;
    // the backup directory path is a file: nothing can be written there
    std::fs::write(b.dir(), "not a directory").unwrap();
    let now = ms("2026-06-30T12:00:00Z");
    let r = run_backup(
        &b.fx.db,
        &b.db_path(),
        &cfg(2, 0),
        None,
        &b.env(),
        &move || now,
    )
    .await;
    assert!(!r.ok);
    assert_eq!(r.stage, Some(BackupStage::Backup));
    assert!(r.error.is_some() && r.file.is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn a_failing_copy_is_a_failed_run_but_the_local_file_stays() {
    let b = bk().await;
    let now = ms("2026-06-30T12:00:00Z");
    let copy = create_backup_copy(
        &env_of(&[("AWM_BACKUP_COPY", "echo copy-broke >&2; exit 3 # {file}")]),
        BackupCopyOptions::default(),
    )
    .unwrap();
    let r = run_backup(
        &b.fx.db,
        &b.db_path(),
        &cfg(2, 0),
        Some(&copy),
        &b.env(),
        &move || now,
    )
    .await;
    assert!(!r.ok);
    assert_eq!(r.stage, Some(BackupStage::Copy));
    assert!(
        r.error.as_deref().unwrap().contains("copy-broke"),
        "{:?}",
        r.error
    );
    assert!(b.dir().join(&r.file).exists());
    assert_eq!(read_backup_state(&b.dir()).unwrap(), r);
}

#[test]
fn an_unreadable_state_file_reads_as_none() {
    let d = TempDir::new("state");
    assert!(read_backup_state(d.path()).is_none());
    std::fs::write(d.path().join(BACKUP_STATE_FILE), "{not json").unwrap();
    assert!(read_backup_state(d.path()).is_none());
}

// --- the scheduler: due claim on an injected clock

fn scheduler(b: &Bk, holder: &str) -> BackupScheduler {
    BackupScheduler {
        db: b.fx.db.clone(),
        services: b.fx.services.clone(),
        db_path: b.db_path(),
        cfg: cfg(14, 30),
        holder: holder.into(),
        env: Arc::new(b.env()),
        copy: None,
        running: AtomicBool::new(false),
    }
}

async fn due(b: &Bk) -> Option<String> {
    sqlx_expires_at(&b.fx.db).await
}

#[tokio::test]
async fn seeds_the_next_run_then_runs_once_when_due_and_moves_the_due_time() {
    let b = bk().await;
    let s = scheduler(&b, "a:1:x");
    let t = Arc::new(Mutex::new(ms("2026-06-30T12:00:00Z")));
    let clock = {
        let t = t.clone();
        move || *t.lock().unwrap()
    };
    s.seed(clock()).await;
    assert_eq!(due(&b).await.unwrap(), "2026-07-01T03:00:00.000Z");
    // before the due time: nothing
    *t.lock().unwrap() = ms("2026-07-01T02:59:59Z");
    assert!(s.tick(&clock).await.is_none());
    assert!(!b.dir().exists());
    // due: one run (a long downtime runs once), the due time moves to the next run after now
    *t.lock().unwrap() = ms("2026-07-03T09:00:00Z");
    let r = s.tick(&clock).await.expect("ran");
    assert!(r.ok, "{r:?}");
    assert_eq!(due(&b).await.unwrap(), "2026-07-04T03:00:00.000Z");
    assert!(s.tick(&clock).await.is_none(), "not due again");
    // one backup.completed row per project, none for a failed claim
    let rows =
        b.fx.count("SELECT count(*) FROM activity WHERE type = 'backup.completed'")
            .await;
    assert_eq!(rows, 1);
    let status = read_backup_status(&b.fx.db, &b.db_path(), &s.cfg, &*s.env).await;
    assert_eq!(
        status.next_run_at.as_deref(),
        Some("2026-07-04T03:00:00.000Z")
    );
    assert_eq!(status.last.unwrap().file, r.file);
    assert_eq!(status.dir, b.dir().display().to_string());
}

#[tokio::test]
async fn only_one_of_two_processes_runs_a_due_backup() {
    let b = bk().await;
    let other_db = awm_db::Db::<ServerEvent>::open(b.db_path()).await.unwrap();
    let (s1, mut s2) = (scheduler(&b, "a:1:x"), scheduler(&b, "b:2:y"));
    s2.db = other_db;
    let clock = || ms("2026-07-03T09:00:00Z");
    s1.seed(ms("2026-06-30T12:00:00Z")).await;
    let (r1, r2) = tokio::join!(s1.tick(&clock), s2.tick(&clock));
    assert_eq!(
        [r1.is_some(), r2.is_some()].iter().filter(|r| **r).count(),
        1
    );
}

#[tokio::test]
async fn a_disabled_scheduler_and_a_running_one_do_nothing() {
    let b = bk().await;
    let mut s = scheduler(&b, "a:1:x");
    let clock = || ms("2026-07-03T09:00:00Z");
    s.seed(ms("2026-06-30T12:00:00Z")).await;
    s.cfg.enabled = false;
    assert!(s.tick(&clock).await.is_none());
    s.cfg.enabled = true;
    s.running.store(true, Ordering::SeqCst); // a backup is still running: never overlaps itself
    assert!(s.tick(&clock).await.is_none());
    s.running.store(false, Ordering::SeqCst);
    assert!(s.tick(&clock).await.is_some());
}

// --- PostgreSQL (`AWM_DATABASE_URL`)

#[test]
fn postgres_dumps_age_out_with_the_sqlite_files_of_their_group() {
    let d = Dir::new();
    d.touch("awm-20260101-030000.db.gz", 0);
    d.touch("awm-20260102-030000.dump", 0);
    d.touch("awm-20260103-030000-2.dump", 0);
    d.touch("awm-deploy-20260101-000000.db.gz", 0);
    d.touch("awm-deploy-20260102-000000.dump", 0);
    d.touch("awm-20260101-030000.dump.tmp-1", 0);
    assert_eq!(
        d.prune(1, 0),
        [
            "awm-20260101-030000.db.gz",
            "awm-20260102-030000.dump",
            "awm-deploy-20260101-000000.db.gz"
        ]
    );
}

#[test]
fn postgres_backs_up_whatever_the_sqlite_path_is() {
    let env = env_of(&[("AWM_DATABASE_URL", "postgres://h/awm")]);
    assert!(resolve_backup_config(Path::new(":memory:"), &env, &mut |_| {}).enabled);
}

#[tokio::test]
async fn a_postgres_run_writes_a_dump_and_copies_it() {
    awm_db::pgtest::with_pg(|pool| async move {
        awm_db::migrations::pg::run_migrations(&pool).await.unwrap();
        let b = bk().await;
        let copies = b.dir.path().join("copies");
        let mut vars = awm_db::pgtest::backup_env(&awm_db::pgtest::database_name(&pool).await);
        vars.push(("AWM_BACKUP_DIR", b.dir().display().to_string()));
        vars.push(("AWM_BACKUP_COPY", copies.display().to_string()));
        let env = move |k: &str| vars.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone());
        let copy = create_backup_copy(&env, BackupCopyOptions::default()).unwrap();
        let now = ms("2026-06-30T12:00:00Z");
        for suffix in [".dump", "-2.dump"] {
            let r = run_backup(
                &b.fx.db,
                &b.db_path(),
                &cfg(0, 0),
                Some(&copy),
                &env,
                &move || now,
            )
            .await;
            assert!(r.ok, "{r:?}");
            assert!(r.file.ends_with(suffix), "{}", r.file);
            assert!(
                std::fs::read(copies.join(&r.file))
                    .unwrap()
                    .starts_with(b"PGDMP")
            );
        }
        let status = read_backup_status(&b.fx.db, &b.db_path(), &cfg(0, 0), &env).await;
        assert_eq!(status.dir, b.dir().display().to_string());
        assert!(status.last.unwrap().file.ends_with("-2.dump"));
    })
    .await;
}
