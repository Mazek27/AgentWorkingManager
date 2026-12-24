//! `backup-scheduler.ts`: scheduled database backups on the leader. The next run lives in the `backup` row of `leases`
//! (shared with a Node process during the cutover: same name, ISO text, `claim_due_at`), checked every minute; a run
//! writes `awm-<stamp>.db.gz`, applies retention, optionally copies off-host, writes the state file and one
//! `backup.completed` / `backup.failed` row in every project.

use awm_core::leader::{claim_due_at, iso, seed_due_at};
use awm_core::log::logger;
use awm_core::services::Services;
use awm_core::services::activity::ActivityService;
use awm_db::Db;
use awm_db::backup::{backup_db, default_backup_path, unique_path};
use awm_db::backup_copy::BackupCopy;
use awm_db::pg_backup::{PgBackup, default_pg_backup_path};
use awm_shared::helpers::cron::{cron_problem, is_valid_time_zone, next_cron_run};
use awm_shared::model_a::{
    ActivityType, BackupCopyResult, BackupLastRun, BackupStage, BackupStatus,
};
use awm_shared::model_d::ServerEvent;
use chrono::{DateTime, Local, TimeZone};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, Ordering};

/// `leases` row holding the next scheduled backup due time.
pub const BACKUP_DUE_NAME: &str = "backup";
pub const DEFAULT_BACKUP_CRON: &str = "0 3 * * *";
pub const DEFAULT_BACKUP_KEEP: u64 = 14;
pub const DEFAULT_BACKUP_MAX_AGE_DAYS: u64 = 30;
/// Time between due checks, so a new leader picks up an overdue backup within a minute.
pub const BACKUP_CHECK_MS: u64 = 60_000;
/// State file in the backup directory; read by `GET /api/health/details` on any instance.
pub const BACKUP_STATE_FILE: &str = "awm-backup-state.json";
const DAY_MS: i64 = 86_400_000;

/// Environment lookup (`AWM_BACKUP_*`).
pub type EnvFn = dyn Fn(&str) -> Option<String> + Send + Sync;

/// The process environment (an empty value counts as unset, as in `Config`).
pub fn process_env_fn() -> std::sync::Arc<EnvFn> {
    std::sync::Arc::new(|k| std::env::var(k).ok().filter(|v| !v.is_empty()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupConfig {
    pub enabled: bool,
    pub cron: String,
    pub time_zone: String,
    /// Newest files to keep per group; `0` = no count limit.
    pub keep: u64,
    /// Delete files older than this many days; `0` = no age limit.
    pub max_age_days: u64,
}

fn log() -> awm_core::log::Logger {
    logger("sweeper")
}

/// The process time zone. Shortcut: `TZ`, `/etc/timezone`, the `/etc/localtime` link target; `UTC` when none says;
/// upgrade when a platform time zone lookup is needed (Windows).
pub fn process_time_zone() -> String {
    let ok = |z: &str| !z.is_empty() && is_valid_time_zone(z);
    if let Ok(tz) = std::env::var("TZ") {
        let tz = tz.trim().trim_start_matches(':').to_string();
        if ok(&tz) {
            return tz;
        }
    }
    if let Ok(s) = std::fs::read_to_string("/etc/timezone") {
        let tz = s.trim().to_string();
        if ok(&tz) {
            return tz;
        }
    }
    if let Ok(link) = std::fs::read_link("/etc/localtime") {
        let link = link.to_string_lossy().to_string();
        if let Some((_, tz)) = link.split_once("zoneinfo/")
            && ok(tz)
        {
            return tz.to_string();
        }
    }
    "UTC".into()
}

fn non_negative_int(
    name: &str,
    value: Option<String>,
    fallback: u64,
    warn: &mut dyn FnMut(&str),
) -> u64 {
    let Some(v) = value.filter(|v| !v.trim().is_empty()) else {
        return fallback;
    };
    match v.trim().parse::<f64>() {
        Ok(n) if n.is_finite() && n >= 0.0 => n.floor() as u64,
        _ => {
            warn(&format!(
                "[awm] ignoring {name}={v} (not a number >= 0); using {fallback}"
            ));
            fallback
        }
    }
}

/// Config from `AWM_BACKUP_CRON`, `AWM_BACKUP_TZ`, `AWM_BACKUP_KEEP`, `AWM_BACKUP_MAX_AGE_DAYS`. Invalid values warn and
/// use the default.
pub fn parse_backup_env(env: &EnvFn, warn: &mut dyn FnMut(&str)) -> BackupConfig {
    let raw_cron = env("AWM_BACKUP_CRON").map(|v| v.trim().to_string());
    let (mut enabled, mut cron) = (true, DEFAULT_BACKUP_CRON.to_string());
    if let Some(raw) = raw_cron.filter(|v| !v.is_empty()) {
        if ["off", "none", "0", "false"].contains(&raw.to_lowercase().as_str()) {
            enabled = false;
        } else if let Some(problem) = cron_problem(&raw) {
            warn(&format!(
                "[awm] ignoring AWM_BACKUP_CRON={raw} ({problem}); using {DEFAULT_BACKUP_CRON}"
            ));
        } else {
            cron = raw;
        }
    }
    let fallback_tz = process_time_zone();
    let mut time_zone = fallback_tz.clone();
    if let Some(raw) = env("AWM_BACKUP_TZ")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        if is_valid_time_zone(&raw) {
            time_zone = raw;
        } else {
            warn(&format!(
                "[awm] ignoring AWM_BACKUP_TZ={raw} (unknown time zone); using {fallback_tz}"
            ));
        }
    }
    BackupConfig {
        enabled,
        cron,
        time_zone,
        keep: non_negative_int(
            "AWM_BACKUP_KEEP",
            env("AWM_BACKUP_KEEP"),
            DEFAULT_BACKUP_KEEP,
            warn,
        ),
        max_age_days: non_negative_int(
            "AWM_BACKUP_MAX_AGE_DAYS",
            env("AWM_BACKUP_MAX_AGE_DAYS"),
            DEFAULT_BACKUP_MAX_AGE_DAYS,
            warn,
        ),
    }
}

/// `:memory:` databases never back up (the path does not matter when `AWM_DATABASE_URL` selects PostgreSQL).
pub fn resolve_backup_config(
    db_path: &Path,
    env: &EnvFn,
    warn: &mut dyn FnMut(&str),
) -> BackupConfig {
    let mut cfg = parse_backup_env(env, warn);
    let memory = db_path.as_os_str().is_empty() || db_path == Path::new(":memory:");
    if memory && PgBackup::from_env(env).is_none() {
        cfg.enabled = false;
    }
    cfg
}

// --- retention

// `.db` (older backups, `AWM_BACKUP_COMPRESS=off`), `.db.gz` and `.dump` (PostgreSQL) share a group, so all age out
// together.
static SCHEDULED_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^awm-(\d{8}-\d{6})(?:-\d+)?\.(?:db(?:\.gz)?|dump)$").expect("regex")
});
static DEPLOY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^awm-deploy-(\d{8}-\d{6})(?:-\d+)?\.(?:db(?:\.gz)?|dump)$").expect("regex")
});

/// Prunes `dir`: the scheduled / manual default names (`awm-<stamp>[-n].db[.gz]` / `.dump`) and the deploy backups
/// (`awm-deploy-<stamp>.db[.gz]` / `.dump`) are separate groups. Per group, newest first by the stamp in the name
/// (mtime breaks ties), the newest `keep` stay (`0` = all) and files older than `max_age_days` (`0` = never) go, but the newest file
/// of a group is never deleted. `awm-pre-import-*`, `awm-pre-restore-*` and every other file are untouched. Returns
/// the deleted names.
pub fn apply_retention(
    dir: &Path,
    keep: u64,
    max_age_days: u64,
    now_ms: i64,
) -> std::io::Result<Vec<String>> {
    if !dir.exists() {
        return Ok(vec![]);
    }
    let names: Vec<String> = std::fs::read_dir(dir)?
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .collect();
    let mut pruned = vec![];
    for re in [&*SCHEDULED_RE, &*DEPLOY_RE] {
        let mut files: Vec<(String, String, i64)> = names
            .iter()
            .filter_map(|name| {
                let stamp = re.captures(name)?.get(1)?.as_str().to_string();
                let mtime = std::fs::metadata(dir.join(name)).ok()?.modified().ok()?;
                let ms = mtime
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0, |d| d.as_millis() as i64);
                Some((name.clone(), stamp, ms))
            })
            .collect();
        files.sort_by(|a, b| b.1.cmp(&a.1).then(b.2.cmp(&a.2)));
        for (i, (name, _, mtime)) in files.iter().enumerate() {
            if i == 0 {
                continue; // the newest backup of a group always stays
            }
            let over_count = keep > 0 && i as u64 >= keep;
            let too_old = max_age_days > 0 && now_ms - mtime > max_age_days as i64 * DAY_MS;
            if over_count || too_old {
                match std::fs::remove_file(dir.join(name)) {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
                    _ => pruned.push(name.clone()),
                }
            }
        }
    }
    Ok(pruned)
}

// --- state file

/// Atomic (tmp + rename) write of the last run into the backup directory.
pub fn write_backup_state(dir: &Path, state: &BackupLastRun) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let target = dir.join(BACKUP_STATE_FILE);
    let tmp = dir.join(format!("{BACKUP_STATE_FILE}.tmp-{}", std::process::id()));
    let text = serde_json::to_string_pretty(state).map_err(std::io::Error::other)?;
    std::fs::write(&tmp, format!("{text}\n"))?;
    std::fs::rename(tmp, target)
}

/// The last run, or `None` when there is none or the file is unreadable.
pub fn read_backup_state(dir: &Path) -> Option<BackupLastRun> {
    serde_json::from_str(&std::fs::read_to_string(dir.join(BACKUP_STATE_FILE)).ok()?).ok()
}

/// Body of `GET /api/health/details` `backup`: reads the lease row and the state file, not process memory.
pub async fn read_backup_status(
    db: &Db<ServerEvent>,
    db_path: &Path,
    cfg: &BackupConfig,
    env: &EnvFn,
) -> BackupStatus {
    let dir = awm_db::backup::backup_dir(db_path, env);
    let mut next_run_at = None;
    if cfg.enabled {
        next_run_at = sqlx_expires_at(db).await;
    }
    BackupStatus {
        enabled: cfg.enabled,
        cron: cfg.cron.clone(),
        time_zone: cfg.time_zone.clone(),
        keep: cfg.keep as i64,
        max_age_days: cfg.max_age_days as f64,
        dir: dir.display().to_string(),
        next_run_at,
        last: read_backup_state(&dir),
    }
}

async fn sqlx_expires_at(db: &Db<ServerEvent>) -> Option<String> {
    awm_db::query_scalar::<_, String>("SELECT expires_at FROM leases WHERE name = ?")
        .bind(BACKUP_DUE_NAME)
        .fetch_optional(db.pool())
        .await
        .ok()
        .flatten()
}

// --- a run

fn human_size(bytes: i64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MiB", bytes as f64 / 1024.0 / 1024.0)
    } else if bytes >= 1024 {
        format!("{:.1} KiB", bytes as f64 / 1024.0)
    } else {
        format!("{bytes} B")
    }
}

fn stage_name(s: BackupStage) -> &'static str {
    match s {
        BackupStage::Backup => "backup",
        BackupStage::Retention => "retention",
        BackupStage::Copy => "copy",
    }
}

/// One-line summary for the log.
pub fn backup_summary(r: &BackupLastRun) -> String {
    if !r.ok {
        let tgt = match (&r.stage, &r.copy) {
            (Some(BackupStage::Copy), Some(c)) => c
                .target
                .as_ref()
                .map(|t| format!(" [{t}]"))
                .unwrap_or_default(),
            _ => String::new(),
        };
        return format!(
            "[awm] backup failed{}{tgt}: {}{}",
            r.stage
                .map(|s| format!(" ({})", stage_name(s)))
                .unwrap_or_default(),
            r.error.as_deref().unwrap_or("unknown error"),
            if r.file.is_empty() {
                String::new()
            } else {
                format!(" ({})", r.file)
            }
        );
    }
    let copied = match &r.copy {
        Some(c) if c.ok && c.target.is_some() => {
            format!("; copied to {}", c.target.as_deref().unwrap_or_default())
        }
        _ => String::new(),
    };
    let base = format!(
        "[awm] backup: wrote {} ({}) in {:.1}s; pruned {}{copied}",
        r.file,
        human_size(r.bytes),
        r.duration_ms / 1000.0,
        r.pruned.len()
    );
    match &r.error {
        Some(e) => format!(
            "{base}; {} problem: {e}",
            r.stage.map_or("warning", stage_name)
        ),
        None => base,
    }
}

fn clip(text: &str, max: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() > max {
        format!("{}…", String::from_utf16_lossy(&units[..max - 1]))
    } else {
        text.to_string()
    }
}

/// Activity row of a finished run (CONTRACT "Scheduled backups").
pub fn backup_activity(r: &BackupLastRun) -> (ActivityType, Map<String, Value>) {
    let mut p = Map::new();
    if r.ok {
        p.insert("file".into(), json!(r.file));
        p.insert("bytes".into(), json!(r.bytes));
        p.insert("durationMs".into(), json!(r.duration_ms));
        p.insert("pruned".into(), json!(r.pruned.len()));
        if let Some(c) = r.copy.as_ref().filter(|c| c.ok)
            && let Some(t) = &c.target
        {
            p.insert("copied".into(), json!(clip(t, 200)));
        }
        if r.stage == Some(BackupStage::Retention)
            && let Some(e) = r.error.as_ref().filter(|e| !e.is_empty())
        {
            p.insert("retentionError".into(), json!(clip(e, 500)));
        }
        return (ActivityType::BackupCompleted, p);
    }
    p.insert(
        "stage".into(),
        json!(stage_name(r.stage.unwrap_or(BackupStage::Backup))),
    );
    p.insert(
        "error".into(),
        json!(clip(r.error.as_deref().unwrap_or("unknown error"), 500)),
    );
    if !r.file.is_empty() {
        p.insert("file".into(), json!(r.file));
    }
    if let Some(c) = r.copy.as_ref().filter(|c| !c.ok)
        && let Some(t) = &c.target
    {
        p.insert("copyTarget".into(), json!(clip(t, 200)));
    }
    (ActivityType::BackupFailed, p)
}

fn local(ms: i64) -> DateTime<Local> {
    Local
        .timestamp_millis_opt(ms)
        .single()
        .unwrap_or_else(Local::now)
}

/// One backup: `backup_db` to a fresh `awm-<stamp>.db.gz` (`.db` with `AWM_BACKUP_COMPRESS=off`), or `pg_dump`
/// to `awm-<stamp>.dump` when `AWM_DATABASE_URL` selects PostgreSQL, in the backup directory, retention, then the
/// optional off-host `copy`. Never fails; writes the state file (a failing write is
/// logged, not fatal) and returns the state. A retention failure keeps `ok: true` with `stage: retention` + `error`; a
/// failed copy is `ok: false`, `stage: copy` (the local file stays).
pub async fn run_backup(
    db: &Db<ServerEvent>,
    db_path: &Path,
    cfg: &BackupConfig,
    copy: Option<&BackupCopy>,
    env: &EnvFn,
    now: &(dyn Fn() -> i64 + Send + Sync),
) -> BackupLastRun {
    let started = now();
    let dir = awm_db::backup::backup_dir(db_path, env);
    let mut state = BackupLastRun {
        last_run_at: iso(started),
        ok: true,
        stage: None,
        file: String::new(),
        bytes: 0,
        duration_ms: 0.0,
        error: None,
        pruned: vec![],
        copy: None,
    };
    let mut file = PathBuf::new();
    let written = match PgBackup::from_env(env) {
        Some(pg) => {
            let out = unique_path(&default_pg_backup_path(db_path, local(started), env));
            pg.backup(&out, false).await
        }
        None => {
            let out = unique_path(&default_backup_path(db_path, local(started), env));
            backup_db(db.sqlite_pool(), &out, false).await
        }
    };
    match written {
        Ok(res) => {
            state.file = res
                .path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            state.bytes = res.bytes as i64;
            file = res.path;
        }
        Err(e) => {
            state.ok = false;
            state.stage = Some(BackupStage::Backup);
            state.error = Some(e.to_string());
        }
    }
    if state.ok {
        match apply_retention(&dir, cfg.keep, cfg.max_age_days, now()) {
            Ok(p) => state.pruned = p,
            Err(e) => {
                state.stage = Some(BackupStage::Retention);
                state.error = Some(e.to_string());
            }
        }
        if let Some(copy) = copy {
            let c: BackupCopyResult = copy.run(&file).await;
            if !c.ok {
                state.ok = false;
                state.stage = Some(BackupStage::Copy);
                state.error = Some(
                    c.error
                        .clone()
                        .unwrap_or_else(|| "off-host copy failed".into()),
                );
            }
            state.copy = Some(c);
        }
    }
    state.duration_ms = (now() - started).max(0) as f64;
    if let Err(e) = write_backup_state(&dir, &state) {
        log().error(
            "backup: could not write the state file",
            json!({"sweeper": "backup", "err": e.to_string()}),
        );
    }
    state
}

// --- scheduler

/// What the loop needs; one per process.
pub struct BackupScheduler {
    pub db: Db<ServerEvent>,
    pub services: std::sync::Arc<Services>,
    pub db_path: PathBuf,
    pub cfg: BackupConfig,
    pub holder: String,
    pub env: std::sync::Arc<EnvFn>,
    pub copy: Option<std::sync::Arc<BackupCopy>>,
    pub running: AtomicBool,
}

impl BackupScheduler {
    fn next_iso(&self, now_ms: i64) -> Option<String> {
        next_cron_run(self.cfg.cron.as_str(), now_ms, &self.cfg.time_zone)
            .ok()
            .flatten()
            .map(iso)
    }

    /// Stores the next run in the `backup` row when absent (a fresh database), and pulls a later one in.
    pub async fn seed(&self, now_ms: i64) {
        let Some(next) = self.next_iso(now_ms) else {
            return;
        };
        let holder = self.holder.clone();
        let r: Result<(), awm_db::sqlx::Error> = self
            .db
            .mutate(|tx| {
                Box::pin(
                    async move { seed_due_at(tx.conn(), BACKUP_DUE_NAME, &holder, &next).await },
                )
            })
            .await;
        if let Err(e) = r {
            log().error(
                "backup due check failed",
                json!({"sweeper": "backup", "err": e.to_string()}),
            );
        }
    }

    /// One due check: claims a due run in one IMMEDIATE transaction (moving the due time to the next run after
    /// `now_ms`, so a long downtime runs once), runs it and records the activity. Never overlaps itself.
    pub async fn tick(&self, now: &(dyn Fn() -> i64 + Send + Sync)) -> Option<BackupLastRun> {
        if !self.cfg.enabled || self.running.load(Ordering::SeqCst) {
            return None;
        }
        let now_ms = now();
        let claimed = match self.next_iso(now_ms) {
            Some(next) => {
                claim_due_at(&self.db, BACKUP_DUE_NAME, &self.holder, &next, now_ms).await
            }
            None => return None,
        };
        match claimed {
            Ok(true) => {}
            Ok(false) => return None,
            Err(e) => {
                log().error(
                    "backup due check failed",
                    json!({"sweeper": "backup", "err": e.to_string()}),
                );
                return None;
            }
        }
        self.running.store(true, Ordering::SeqCst);
        let result = run_backup(
            &self.db,
            &self.db_path,
            &self.cfg,
            self.copy.as_deref(),
            &*self.env,
            now,
        )
        .await;
        let line = backup_summary(&result);
        let fields = json!({"sweeper": "backup"});
        if result.ok {
            log().info(&line, fields);
        } else {
            log().error(&line, fields);
        }
        let (kind, payload) = backup_activity(&result);
        if let Err(e) = self
            .services
            .get::<ActivityService>()
            .record_in_all_projects(kind, payload)
            .await
        {
            log().error(
                "backup activity failed",
                json!({"sweeper": "backup", "err": e.to_string()}),
            );
        }
        self.running.store(false, Ordering::SeqCst);
        Some(result)
    }
}

#[cfg(test)]
mod tests;
