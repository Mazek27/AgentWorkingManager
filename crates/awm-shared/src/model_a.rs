//! Rust port of `packages/shared/src/index.ts` lines 1-2696 (protocol versioning .. task templates start).
//! Request validation: `validate_*` functions return the first zod-style message. zod transforms (trim, upper-case,
//! `''` -> null) are not applied here: the server normalises after validating.
#![allow(clippy::too_many_lines)]
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::LazyLock;

use regex::Regex;

// ---------------------------------------------------------------------------
// Local helpers (private; each model_* file carries its own)
// ---------------------------------------------------------------------------

type Chk = Result<(), String>;

macro_rules! str_enum {
    ($(#[$m:meta])* $name:ident, $list:ident { $($v:ident = $s:literal),+ $(,)? }) => {
        $(#[$m])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema)]
        pub enum $name { $(#[serde(rename = $s)] $v),+ }
        pub const $list: &[&str] = &[$($s),+];
    };
}

macro_rules! rx {
    ($name:ident, $src:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($src).expect("valid regex"));
    };
}

/// `Option<Option<T>>` for `.nullable().optional()`: missing = None, `null` = Some(None).
mod dbl {
    use serde::{Deserialize, Deserializer};
    pub fn de<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
        d: D,
    ) -> Result<Option<Option<T>>, D::Error> {
        Option::<T>::deserialize(d).map(Some)
    }
}

fn default_true() -> bool {
    true
}

fn s_len(s: &str, min: usize, max: usize) -> Chk {
    let n = s.chars().count();
    if n < min {
        Err(format!(
            "Too small: expected string to have >={min} characters"
        ))
    } else if n > max {
        Err(format!(
            "Too big: expected string to have <={max} characters"
        ))
    } else {
        Ok(())
    }
}
/// Length check after zod `.trim()`.
fn t_len(s: &str, min: usize, max: usize) -> Chk {
    s_len(s.trim(), min, max)
}
fn n_range(n: i64, min: i64, max: i64) -> Chk {
    if n < min {
        Err(format!("Too small: expected number to be >={min}"))
    } else if n > max {
        Err(format!("Too big: expected number to be <={max}"))
    } else {
        Ok(())
    }
}
fn arr_max<T>(v: &[T], max: usize) -> Chk {
    if v.len() > max {
        Err(format!("Too big: expected array to have <={max} items"))
    } else {
        Ok(())
    }
}
fn http_url(s: &str, max: usize) -> Chk {
    let ok = (s.starts_with("http://") || s.starts_with("https://"))
        && s.split("//").nth(1).is_some_and(|r| !r.is_empty());
    if !ok {
        return Err("Invalid URL".into());
    }
    s_len(s, 0, max)
}
rx!(ISO_DATE_RX, r"^(\d{4})-(\d{2})-(\d{2})$");
rx!(
    ISO_DATETIME_OFFSET_RX,
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$"
);
/// zod `z.iso.date()`: `YYYY-MM-DD` with a real calendar day.
pub fn is_iso_date(s: &str) -> bool {
    let Some(c) = ISO_DATE_RX.captures(s) else {
        return false;
    };
    let (y, m, d): (i64, i64, i64) = (
        c[1].parse().unwrap(),
        c[2].parse().unwrap(),
        c[3].parse().unwrap(),
    );
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let dim = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => 28 + i64::from(leap),
        _ => return false,
    };
    (1..=dim).contains(&d)
}
/// `DueDate`: calendar date `YYYY-MM-DD`.
pub fn validate_due_date(s: &str) -> Chk {
    if is_iso_date(s) {
        Ok(())
    } else {
        Err("Invalid ISO date".into())
    }
}

// ---------------------------------------------------------------------------
// Protocol versioning
// ---------------------------------------------------------------------------

/// Version of the agent-facing protocol; unversioned (legacy) clients count as protocol 0.
pub const AWM_PROTOCOL_VERSION: i64 = 52;

str_enum!(ProtocolStatus, PROTOCOL_STATUSES { Current = "current", Outdated = "outdated", Newer = "newer" });

/// `GET /api/meta` `embeddings`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingsHealth {
    pub enabled: bool,
    pub model: String,
    pub ready: bool,
    pub pending: i64,
    pub embedded: i64,
}

/// `GET /api/health` `embeddings`: only the two flags.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingsHealthPublic {
    pub enabled: bool,
    pub ready: bool,
}

str_enum!(AgentAuthMode, AGENT_AUTH_MODES { Off = "off", Warn = "warn", On = "on" });

/// `Meta.features`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MetaFeatures {
    pub ws: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ws_reads: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_auth: Option<AgentAuthMode>,
}

/// `name: z.literal('awm')`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub enum AwmName {
    #[serde(rename = "awm")]
    Awm,
}

/// `GET /api/meta`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Meta {
    pub name: AwmName,
    pub server_version: String,
    pub protocol_version: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub features: Option<MetaFeatures>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embeddings: Option<EmbeddingsHealth>,
}

str_enum!(HealthState, HEALTH_STATES { Ok = "ok", Draining = "draining" });

/// `GET /api/health`: `Meta` plus status; `embeddings` is the public form.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub name: AwmName,
    pub server_version: String,
    pub protocol_version: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub features: Option<MetaFeatures>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embeddings: Option<EmbeddingsHealthPublic>,
    pub status: HealthState,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BackupCopyResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

str_enum!(BackupStage, BACKUP_STAGES { Backup = "backup", Retention = "retention", Copy = "copy" });

/// `<backupDir>/awm-backup-state.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BackupLastRun {
    pub last_run_at: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<BackupStage>,
    pub file: String,
    pub bytes: i64,
    #[serde(serialize_with = "crate::js_num::f64")]
    pub duration_ms: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub pruned: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copy: Option<BackupCopyResult>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BackupStatus {
    pub enabled: bool,
    pub cron: String,
    pub time_zone: String,
    pub keep: i64,
    #[serde(serialize_with = "crate::js_num::f64")]
    pub max_age_days: f64,
    pub dir: String,
    pub next_run_at: Option<String>,
    pub last: Option<BackupLastRun>,
}

str_enum!(UnhandledErrorSource, UNHANDLED_ERROR_SOURCES { Http = "http", UnhandledRejection = "unhandledRejection", UncaughtException = "uncaughtException" });

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UnhandledError {
    pub at: String,
    pub source: UnhandledErrorSource,
    pub name: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OutboxCounts {
    pub pending: i64,
    pub failed: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthDetailsMigrations {
    pub applied: i64,
    pub latest: Option<String>,
    pub unknown: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthDetailsDb {
    pub size_bytes: i64,
    pub wal_bytes: i64,
    pub migrations: HealthDetailsMigrations,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthDetailsOutbox {
    pub mail: OutboxCounts,
    pub webhooks: OutboxCounts,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthDetailsEmail {
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthDetailsErrorsBySource {
    pub http: i64,
    pub unhandled_rejection: i64,
    pub uncaught_exception: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthDetailsErrors {
    pub total: i64,
    pub by_source: HealthDetailsErrorsBySource,
    pub recent: Vec<UnhandledError>,
}

/// `GET /api/health/details` (admin only).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthDetails {
    pub status: HealthState,
    pub server_version: String,
    pub protocol_version: i64,
    pub started_at: String,
    #[serde(serialize_with = "crate::js_num::f64")]
    pub uptime_sec: f64,
    pub leader: bool,
    pub db: HealthDetailsDb,
    pub outbox: HealthDetailsOutbox,
    pub embeddings: Option<EmbeddingsHealth>,
    pub email: HealthDetailsEmail,
    pub errors: HealthDetailsErrors,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup: Option<BackupStatus>,
}

// ---------------------------------------------------------------------------
// Statuses, priority, sorts
// ---------------------------------------------------------------------------

str_enum!(
    /// Task statuses (`in_review` only on tasks while the project has `reviewRequired`).
    Status, STATUSES { Todo = "todo", InProgress = "in_progress", InReview = "in_review", Done = "done", Blocked = "blocked" }
);
str_enum!(
    /// Subtask statuses: the task statuses without `in_review`.
    SubtaskStatus, SUBTASK_STATUSES { Todo = "todo", InProgress = "in_progress", Done = "done", Blocked = "blocked" }
);
/// Statuses that record a Definition-of-Done check.
pub const DOD_STATUSES: &[&str] = &["done", "in_review"];

str_enum!(
    /// `p0` urgent .. `p3` low.
    Priority, PRIORITIES { P0 = "p0", P1 = "p1", P2 = "p2", P3 = "p3" }
);
pub const DEFAULT_PRIORITY: Priority = Priority::P2;
/// Max project `wipLimit`.
pub const WIP_LIMIT_MAX: i64 = 100;
str_enum!(TaskSort, TASK_SORTS { Position = "position", Priority = "priority", Due = "due" });

/// A custom field in a `sort` / `group` URL value: `field:<fieldId>`.
pub type FieldRef = String;
pub const FIELD_REF_RE: &str = r"^field:[A-Za-z0-9_-]{1,64}$";
rx!(FIELD_REF_RX, FIELD_REF_RE);
pub fn is_field_ref(v: &str) -> bool {
    FIELD_REF_RX.is_match(v)
}

/// `GET /tasks/page` `sort`: a built-in order or `field:<fieldId>` (a plain string on the wire).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum TaskPageSort {
    Builtin(TaskSort),
    Field(FieldRef),
}
impl TaskPageSort {
    /// zod `union([TaskSortSchema, FieldRefSchema])`: a `Field` must look like `field:<id>`.
    pub fn validate(&self) -> Chk {
        match self {
            Self::Field(f) if !is_field_ref(f) => Err("expected field:<fieldId>".into()),
            _ => Ok(()),
        }
    }
}

// ---------------------------------------------------------------------------
// Estimates
// ---------------------------------------------------------------------------

str_enum!(EstimateSize, ESTIMATE_SIZES { S = "S", M = "M", L = "L", Xl = "XL" });
/// Minutes a size stands for, in `ESTIMATE_SIZES` order.
pub const ESTIMATE_SIZE_MINUTES: [(EstimateSize, i64); 4] = [
    (EstimateSize::S, 30),
    (EstimateSize::M, 120),
    (EstimateSize::L, 480),
    (EstimateSize::Xl, 1440),
];
/// Longest estimate in minutes (30 days).
pub const ESTIMATE_MAX_MINUTES: i64 = 30 * 24 * 60;

/// A size (`S` | `M` | `L` | `XL`) or a number of minutes (1..=ESTIMATE_MAX_MINUTES).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum Estimate {
    Size(EstimateSize),
    Minutes(i64),
}
impl Estimate {
    pub fn validate(&self) -> Chk {
        match self {
            Self::Minutes(m) => n_range(*m, 1, ESTIMATE_MAX_MINUTES),
            Self::Size(_) => Ok(()),
        }
    }
}

str_enum!(ActualSource, ACTUAL_SOURCES { Activity = "activity", Effort = "effort" });

/// One bucket of the estimate error; `max` is the exclusive upper bound (None = unbounded).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EstimateRatioBucket {
    pub key: &'static str,
    pub label: &'static str,
    pub max: Option<f64>,
}
pub const ESTIMATE_RATIO_BUCKETS: [EstimateRatioBucket; 5] = [
    EstimateRatioBucket {
        key: "lt0.5",
        label: "< 0.5×",
        max: Some(0.5),
    },
    EstimateRatioBucket {
        key: "0.5-0.8",
        label: "0.5–0.8×",
        max: Some(0.8),
    },
    EstimateRatioBucket {
        key: "0.8-1.25",
        label: "0.8–1.25×",
        max: Some(1.25),
    },
    EstimateRatioBucket {
        key: "1.25-2",
        label: "1.25–2×",
        max: Some(2.0),
    },
    EstimateRatioBucket {
        key: "gte2",
        label: "≥ 2×",
        max: None,
    },
];
/// `EstimateRatioBucketKey` values.
pub const ESTIMATE_RATIO_BUCKET_KEYS: &[&str] = &["lt0.5", "0.5-0.8", "0.8-1.25", "1.25-2", "gte2"];

// ---------------------------------------------------------------------------
// Links and commits
// ---------------------------------------------------------------------------

/// Limits of linked files / commits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LinkLimits {
    pub path_max: usize,
    pub files_per_call: usize,
    pub commits_per_call: usize,
    pub files_per_entity: usize,
    pub commits_per_entity: usize,
    pub prs_per_call: usize,
    pub prs_per_entity: usize,
}
pub const LINK_LIMITS: LinkLimits = LinkLimits {
    path_max: 500,
    files_per_call: 100,
    commits_per_call: 50,
    files_per_entity: 200,
    commits_per_entity: 100,
    prs_per_call: 20,
    prs_per_entity: 20,
};

rx!(COMMIT_SHA_RX, r"^[0-9a-fA-F]{7,40}$");
/// `FilePathSchema`: trimmed, 1..=`LINK_LIMITS.path_max` chars.
pub fn validate_file_path(s: &str) -> Chk {
    t_len(s, 1, LINK_LIMITS.path_max)
}
/// `CommitShaSchema`: trimmed 7-40 hex chars.
pub fn validate_commit_sha(s: &str) -> Chk {
    if COMMIT_SHA_RX.is_match(s.trim()) {
        Ok(())
    } else {
        Err("commit must be a 7-40 char hex SHA".into())
    }
}
/// `PrUrlSchema`: http(s) URL, at most 500 chars.
pub fn validate_pr_url(s: &str) -> Chk {
    http_url(s, 500)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Links {
    pub files: Vec<String>,
    pub commits: Vec<String>,
}

str_enum!(
    /// Where a commit's metadata came from; precedence `plugin` > `github` > `manual`.
    CommitMetaSource, COMMIT_META_SOURCES { Plugin = "plugin", Github = "github", Manual = "manual" }
);
pub const COMMIT_META_SUBJECT_MAX: usize = 300;
pub const COMMIT_META_AUTHOR_MAX: usize = 200;

/// `TaskDetail.commitMeta[]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommitMeta {
    pub sha: String,
    pub subject: Option<String>,
    pub author: Option<String>,
    pub author_login: Option<String>,
    pub committed_at: Option<String>,
    pub source: CommitMetaSource,
    pub fetched_at: String,
    pub error: Option<String>,
}

/// `add_links` `commitMeta[]` item.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommitMetaInput {
    pub sha: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    /// ISO 8601 with an offset (`%aI`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub committed_at: Option<String>,
}
pub fn validate_commit_meta_input(v: &CommitMetaInput) -> Chk {
    validate_commit_sha(&v.sha)?;
    if let Some(s) = &v.subject {
        t_len(s, 0, COMMIT_META_SUBJECT_MAX)?;
    }
    if let Some(s) = &v.author {
        t_len(s, 0, COMMIT_META_AUTHOR_MAX)?;
    }
    match &v.committed_at {
        Some(s) if !ISO_DATETIME_OFFSET_RX.is_match(s) => Err("Invalid ISO datetime".into()),
        _ => Ok(()),
    }
}

pub const GITHUB_REPO_RE: &str = r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})/[A-Za-z0-9._-]{1,100}$";
rx!(GITHUB_REPO_RX, GITHUB_REPO_RE);
/// `GithubRepoSchema`: trimmed `owner/repo`, not ending in `/.` or `/..`.
pub fn validate_github_repo(s: &str) -> Chk {
    let t = s.trim();
    if GITHUB_REPO_RX.is_match(t) && !t.ends_with("/.") && !t.ends_with("/..") {
        Ok(())
    } else {
        Err("githubRepo must be \"owner/repo\"".into())
    }
}

// ---------------------------------------------------------------------------
// Definition of done
// ---------------------------------------------------------------------------

pub const MAX_DOD_ITEMS: usize = 20;
pub const DOD_ITEM_TEXT_MAX: usize = 200;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DodItem {
    pub id: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DodCheckItem {
    pub id: String,
    pub text: String,
    pub confirmed: bool,
}

/// Snapshot of the project's DoD taken when the task became done.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DodCheck {
    pub checked_at: String,
    pub items: Vec<DodCheckItem>,
}

/// `UpdateProjectInput.definitionOfDone`: ordered texts, unique case-insensitively (`DodTextsInput`).
pub type DodTextsInput = Vec<String>;
pub fn validate_dod_texts(texts: &[String]) -> Chk {
    for t in texts {
        t_len(t, 1, DOD_ITEM_TEXT_MAX)?;
    }
    arr_max(texts, MAX_DOD_ITEMS)?;
    let mut seen = std::collections::HashSet::new();
    if texts.iter().all(|t| seen.insert(t.trim().to_lowercase())) {
        Ok(())
    } else {
        Err("Definition of done items must be unique (case-insensitive)".into())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DodSummary {
    pub confirmed: i64,
    pub total: i64,
    pub missing: Vec<String>,
}

// ---------------------------------------------------------------------------
// Agent cleanup, auto-resume
// ---------------------------------------------------------------------------

pub const AGENT_CLEANUP_IDLE_MIN: i64 = 1;
pub const AGENT_CLEANUP_IDLE_MAX: i64 = 10_080;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentCleanup {
    pub enabled: bool,
    pub idle_minutes: i64,
    pub on_task_done: bool,
}
/// The setting of a new project: on, 10 idle minutes, on task done.
pub const DEFAULT_AGENT_CLEANUP: AgentCleanup = AgentCleanup {
    enabled: true,
    idle_minutes: 10,
    on_task_done: true,
};

pub const AUTO_RESUME_DELAY_MIN: i64 = 1;
pub const AUTO_RESUME_DELAY_MAX: i64 = 10_080;
pub const AUTO_RESUME_ATTEMPTS_MIN: i64 = 1;
pub const AUTO_RESUME_ATTEMPTS_MAX: i64 = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutoResumeSettings {
    pub enabled: bool,
    pub delay_min: i64,
    pub max_attempts: i64,
}
/// A project that never set it: off, 30 minutes, 2 attempts.
pub const DEFAULT_AUTO_RESUME: AutoResumeSettings = AutoResumeSettings {
    enabled: false,
    delay_min: 30,
    max_attempts: 2,
};

/// `UpdateProjectInput.autoResume`: the fields to change.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAutoResumeInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delay_min: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_attempts: Option<i64>,
}
pub fn validate_auto_resume_settings(v: &AutoResumeSettings) -> Chk {
    n_range(v.delay_min, AUTO_RESUME_DELAY_MIN, AUTO_RESUME_DELAY_MAX)?;
    n_range(
        v.max_attempts,
        AUTO_RESUME_ATTEMPTS_MIN,
        AUTO_RESUME_ATTEMPTS_MAX,
    )
}
pub fn validate_update_auto_resume_input(v: &UpdateAutoResumeInput) -> Chk {
    if let Some(n) = v.delay_min {
        n_range(n, AUTO_RESUME_DELAY_MIN, AUTO_RESUME_DELAY_MAX)?;
    }
    if let Some(n) = v.max_attempts {
        n_range(n, AUTO_RESUME_ATTEMPTS_MIN, AUTO_RESUME_ATTEMPTS_MAX)?;
    }
    Ok(())
}
pub fn validate_agent_cleanup(v: &AgentCleanup) -> Chk {
    n_range(
        v.idle_minutes,
        AGENT_CLEANUP_IDLE_MIN,
        AGENT_CLEANUP_IDLE_MAX,
    )
}

/// `UpdateProjectInput.agentCleanup`: the fields to change.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentCleanupPatchInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_minutes: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_task_done: Option<bool>,
}
pub fn validate_agent_cleanup_patch(v: &AgentCleanupPatchInput) -> Chk {
    match v.idle_minutes {
        Some(n) => n_range(n, AGENT_CLEANUP_IDLE_MIN, AGENT_CLEANUP_IDLE_MAX),
        None => Ok(()),
    }
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

str_enum!(GateMode, GATE_MODES { Warn = "warn", Block = "block" });
str_enum!(GateStep, GATE_STEPS { Push = "push", PrCreate = "pr-create", PrMerge = "pr-merge" });
str_enum!(GateCheckStep, GATE_CHECK_STEPS { Push = "push", PrCreate = "pr-create", PrMerge = "pr-merge", Manual = "manual" });
str_enum!(GateName, GATE_NAMES { Size = "size", ProtectedPaths = "protectedPaths", TestChange = "testChange", Build = "build", Test = "test", Review = "review" });

pub const GATE_NAME_RE: &str = r"^[a-z][A-Za-z0-9]{0,39}$";
rx!(GATE_NAME_RX, GATE_NAME_RE);
fn gate_name(s: &str) -> Chk {
    if GATE_NAME_RX.is_match(s) {
        Ok(())
    } else {
        Err("gate must be a camelCase name (1-40 chars)".into())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GateLimits {
    pub glob_max: usize,
    pub globs_per_list: usize,
    pub command_max: usize,
    pub base_branch_max: usize,
    pub count_max: i64,
    pub timeout_min_sec: i64,
    pub timeout_max_sec: i64,
    pub results_max: usize,
    pub detail_max: usize,
    pub output_max: usize,
    pub note_outputs_max: usize,
}
pub const GATE_LIMITS: GateLimits = GateLimits {
    glob_max: 200,
    globs_per_list: 50,
    command_max: 1000,
    base_branch_max: 200,
    count_max: 1_000_000,
    timeout_min_sec: 10,
    timeout_max_sec: 3600,
    results_max: 20,
    detail_max: 500,
    output_max: 4000,
    note_outputs_max: 6000,
};

fn gate_globs(v: &[String]) -> Chk {
    for g in v {
        t_len(g, 1, GATE_LIMITS.glob_max)?;
    }
    arr_max(v, GATE_LIMITS.globs_per_list)
}
fn gate_count(v: Option<i64>) -> Chk {
    v.map_or(Ok(()), |n| n_range(n, 1, GATE_LIMITS.count_max))
}
fn gate_command(v: &Option<String>) -> Chk {
    v.as_deref()
        .map_or(Ok(()), |s| t_len(s, 0, GATE_LIMITS.command_max))
}

str_enum!(ReviewFocus, REVIEW_FOCUSES { Security = "security", Correctness = "correctness", Any = "any" });
str_enum!(ReviewSeverity, REVIEW_SEVERITIES { Low = "low", Medium = "medium", High = "high" });
str_enum!(ReviewSeverityLevel, REVIEW_SEVERITY_LEVELS { None = "none", Low = "low", Medium = "medium", High = "high" });
str_enum!(ReviewVerdict, REVIEW_VERDICTS { Pass = "pass", Fail = "fail" });
str_enum!(ReviewFindingStatus, REVIEW_FINDING_STATUSES { Confirmed = "confirmed", Uncertain = "uncertain", Rejected = "rejected" });
str_enum!(ReviewModel, REVIEW_MODELS { Haiku = "haiku", Sonnet = "sonnet", Opus = "opus" });
str_enum!(ReviewLevel, REVIEW_LEVELS { Low = "low", Medium = "medium", High = "high" });
pub const REVIEW_COUNT_MAX: i64 = 10_000;

/// `ProjectGates.review`: the review gate's setting (absent = off).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReviewGate {
    pub enabled: bool,
    pub focus: ReviewFocus,
    pub model: Option<ReviewModel>,
    pub max_findings_severity: ReviewSeverityLevel,
    pub steps: Vec<GateStep>,
}
/// Off, any focus, model by diff size, `low` tolerated, `pr-merge`.
pub fn default_review_gate() -> ReviewGate {
    ReviewGate {
        enabled: false,
        focus: ReviewFocus::Any,
        model: None,
        max_findings_severity: ReviewSeverityLevel::Low,
        steps: vec![GateStep::PrMerge],
    }
}
pub fn validate_review_gate(v: &ReviewGate) -> Chk {
    arr_max(&v.steps, GATE_STEPS.len())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReviewCounts {
    pub confirmed: i64,
    pub uncertain: i64,
    pub rejected: i64,
    pub filed: i64,
}
fn review_counts(c: &ReviewCounts) -> Chk {
    for n in [c.confirmed, c.uncertain, c.rejected, c.filed] {
        n_range(n, 0, REVIEW_COUNT_MAX)?;
    }
    Ok(())
}

pub const FULL_SHA_RE: &str = r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$";
rx!(FULL_SHA_RX, FULL_SHA_RE);
fn full_sha(s: &str) -> Chk {
    if FULL_SHA_RX.is_match(s) {
        Ok(())
    } else {
        Err("sha must be a full 40- or 64-char lowercase hex SHA".into())
    }
}

/// The latest second-model review of a task (`GateCheck.review`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRecord {
    pub reviewed_at: String,
    pub sha: String,
    pub dirty: bool,
    pub verdict: ReviewVerdict,
    pub focus: ReviewFocus,
    pub model: ReviewModel,
    pub level: ReviewLevel,
    pub counts: ReviewCounts,
    pub max_severity: ReviewSeverityLevel,
    pub agent_id: Option<String>,
}

/// `POST /api/tasks/:id/review-record`: a review record without `reviewedAt` / `agentId`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRecordInput {
    pub sha: String,
    pub dirty: bool,
    pub verdict: ReviewVerdict,
    pub focus: ReviewFocus,
    pub model: ReviewModel,
    pub level: ReviewLevel,
    pub counts: ReviewCounts,
    pub max_severity: ReviewSeverityLevel,
}
pub fn validate_review_record_input(v: &ReviewRecordInput) -> Chk {
    full_sha(&v.sha)?;
    review_counts(&v.counts)
}

/// A project's gate settings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGates {
    pub enabled: bool,
    pub mode: GateMode,
    pub steps: Vec<GateStep>,
    pub base_branch: Option<String>,
    pub max_lines: Option<i64>,
    pub max_files: Option<i64>,
    pub ignore_paths: Vec<String>,
    pub protected_paths: Vec<String>,
    pub require_test_change: bool,
    pub test_path_patterns: Vec<String>,
    pub build_command: Option<String>,
    pub test_command: Option<String>,
    pub command_timeout_sec: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<ReviewGate>,
}
/// The gate settings of a project that never changed them: off.
pub fn default_project_gates() -> ProjectGates {
    let s = |v: &[&str]| v.iter().map(|x| (*x).to_string()).collect::<Vec<_>>();
    ProjectGates {
        enabled: false,
        mode: GateMode::Warn,
        steps: vec![GateStep::Push, GateStep::PrCreate, GateStep::PrMerge],
        base_branch: None,
        max_lines: None,
        max_files: None,
        ignore_paths: s(&["**/pnpm-lock.yaml", "**/package-lock.json", "**/yarn.lock"]),
        protected_paths: vec![],
        require_test_change: false,
        test_path_patterns: s(&[
            "**/*.test.*",
            "**/*.spec.*",
            "**/test/**",
            "**/tests/**",
            "**/__tests__/**",
        ]),
        build_command: None,
        test_command: None,
        command_timeout_sec: 600,
        review: None,
    }
}
pub fn validate_project_gates(v: &ProjectGates) -> Chk {
    arr_max(&v.steps, GATE_STEPS.len())?;
    if let Some(b) = &v.base_branch {
        t_len(b, 0, GATE_LIMITS.base_branch_max)?;
    }
    gate_count(v.max_lines)?;
    gate_count(v.max_files)?;
    gate_globs(&v.ignore_paths)?;
    gate_globs(&v.protected_paths)?;
    gate_globs(&v.test_path_patterns)?;
    gate_command(&v.build_command)?;
    gate_command(&v.test_command)?;
    n_range(
        v.command_timeout_sec,
        GATE_LIMITS.timeout_min_sec,
        GATE_LIMITS.timeout_max_sec,
    )?;
    v.review.as_ref().map_or(Ok(()), validate_review_gate)
}

/// `UpdateProjectInput.gates`: the fields to change (arrays replace; `null` clears nullable ones).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGatesPatchInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<GateMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<GateStep>>,
    #[serde(
        default,
        deserialize_with = "dbl::de",
        skip_serializing_if = "Option::is_none"
    )]
    pub base_branch: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "dbl::de",
        skip_serializing_if = "Option::is_none"
    )]
    pub max_lines: Option<Option<i64>>,
    #[serde(
        default,
        deserialize_with = "dbl::de",
        skip_serializing_if = "Option::is_none"
    )]
    pub max_files: Option<Option<i64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ignore_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protected_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub require_test_change: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_path_patterns: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "dbl::de",
        skip_serializing_if = "Option::is_none"
    )]
    pub build_command: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "dbl::de",
        skip_serializing_if = "Option::is_none"
    )]
    pub test_command: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_timeout_sec: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<ReviewGate>,
}
pub fn validate_project_gates_patch(v: &ProjectGatesPatchInput) -> Chk {
    if let Some(s) = &v.steps {
        arr_max(s, GATE_STEPS.len())?;
    }
    if let Some(Some(b)) = &v.base_branch {
        t_len(b, 0, GATE_LIMITS.base_branch_max)?;
    }
    gate_count(v.max_lines.flatten())?;
    gate_count(v.max_files.flatten())?;
    for g in [&v.ignore_paths, &v.protected_paths, &v.test_path_patterns]
        .into_iter()
        .flatten()
    {
        gate_globs(g)?;
    }
    gate_command(v.build_command.as_ref().unwrap_or(&None))?;
    gate_command(v.test_command.as_ref().unwrap_or(&None))?;
    if let Some(n) = v.command_timeout_sec {
        n_range(n, GATE_LIMITS.timeout_min_sec, GATE_LIMITS.timeout_max_sec)?;
    }
    v.review.as_ref().map_or(Ok(()), validate_review_gate)
}

str_enum!(GateResultStatus, GATE_RESULT_STATUSES { Pass = "pass", Fail = "fail", Skip = "skip" });

/// The outcome of one gate (`gate` is an open camelCase name, `GATE_NAME_RE`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GateResult {
    pub gate: String,
    pub status: GateResultStatus,
    pub detail: String,
}
fn validate_gate_result(v: &GateResult) -> Chk {
    gate_name(&v.gate)?;
    s_len(&v.detail, 0, GATE_LIMITS.detail_max)
}

str_enum!(GateCommandGate, GATE_COMMAND_GATES { Build = "build", Test = "test" });

/// The commands a gate check ran with (`GateCheck.commands`); null = off.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GateCommands {
    pub build: Option<String>,
    pub test: Option<String>,
}
fn gate_commands(c: &GateCommands) -> Chk {
    for s in [&c.build, &c.test].into_iter().flatten() {
        s_len(s, 0, GATE_LIMITS.command_max)?;
    }
    Ok(())
}

/// The latest gate check of a task (`Task.gateCheck`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GateCheck {
    pub checked_at: String,
    pub step: GateCheckStep,
    pub sha: String,
    pub base: String,
    pub dirty: bool,
    pub mode: GateMode,
    pub ok: bool,
    pub results: Vec<GateResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<ReviewRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commands: Option<GateCommands>,
}

/// `POST /api/tasks/:id/gate-check`: a gate check without `checkedAt` / `ok` / `review`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RecordGateCheckInput {
    pub step: GateCheckStep,
    pub sha: String,
    pub base: String,
    pub dirty: bool,
    pub mode: GateMode,
    pub results: Vec<GateResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commands: Option<GateCommands>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtask_id: Option<String>,
    /// Gate name -> output tail.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outputs: Option<BTreeMap<String, String>>,
}
pub fn validate_record_gate_check_input(v: &RecordGateCheckInput) -> Chk {
    full_sha(&v.sha)?;
    s_len(&v.base, 0, GATE_LIMITS.base_branch_max)?;
    arr_max(&v.results, GATE_LIMITS.results_max)?;
    for r in &v.results {
        validate_gate_result(r)?;
    }
    if let Some(c) = &v.commands {
        gate_commands(c)?;
    }
    if let Some(id) = &v.subtask_id {
        s_len(id, 1, usize::MAX)?;
    }
    for (k, o) in v.outputs.iter().flatten() {
        gate_name(k)?;
        s_len(o, 0, GATE_LIMITS.output_max)?;
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GateSummary {
    pub passed: i64,
    pub failed: i64,
    pub skipped: i64,
    pub failed_gates: Vec<String>,
}

/// One finding as far as the verdict is concerned (`ReviewFindingLike`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFindingLike {
    pub status: ReviewFindingStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<ReviewSeverity>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFindingCounts {
    pub confirmed: i64,
    pub uncertain: i64,
    pub rejected: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFindingsSummary {
    pub verdict: ReviewVerdict,
    pub counts: ReviewFindingCounts,
    pub max_severity: ReviewSeverityLevel,
}

str_enum!(ReviewState, REVIEW_STATES { None = "none", Failed = "failed", Dirty = "dirty", Stale = "stale", OpenFindings = "open-findings", Ok = "ok" });

pub const ROOT_PATHS_MAX: usize = 20;

str_enum!(
    /// `open` = every user sees the project, `restricted` = members and admins only.
    ProjectVisibility, PROJECT_VISIBILITIES { Open = "open", Restricted = "restricted" }
);

// ---------------------------------------------------------------------------
// Pull request status
// ---------------------------------------------------------------------------

str_enum!(PrState, PR_STATES { Open = "open", Draft = "draft", Merged = "merged", Closed = "closed" });
str_enum!(PrChecks, PR_CHECKS { None = "none", Pending = "pending", Success = "success", Failure = "failure" });
str_enum!(PrMergeAction, PR_MERGE_ACTIONS { None = "none", InReview = "in_review", Done = "done" });

/// Cached status of one linked pull request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PrStatus {
    pub url: String,
    pub repo: String,
    pub number: i64,
    pub title: Option<String>,
    pub state: PrState,
    pub checks: PrChecks,
    pub merged_at: Option<String>,
    pub fetched_at: String,
    pub checked_at: Option<String>,
    pub error: Option<String>,
}

/// `POST /api/tasks/:id/prs/refresh`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RefreshPrsInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}
pub fn validate_refresh_prs_input(v: &RefreshPrsInput) -> Chk {
    v.url.as_deref().map_or(Ok(()), |u| t_len(u, 1, 500))
}

// ---------------------------------------------------------------------------
// Task keys
// ---------------------------------------------------------------------------

pub const PROJECT_KEY_RE: &str = r"^[A-Z][A-Z0-9]{1,9}$";
rx!(PROJECT_KEY_RX, PROJECT_KEY_RE);
/// `ProjectKeySchema`: trimmed and upper-cased, then checked against `PROJECT_KEY_RE`; returns the normalised key.
pub fn validate_project_key(s: &str) -> Result<String, String> {
    let k = s.trim().to_uppercase();
    if PROJECT_KEY_RX.is_match(&k) {
        Ok(k)
    } else {
        Err("Project key must be 2-10 letters/digits starting with a letter".into())
    }
}
/// A whole string is a task key `KEY-N` (case-insensitive).
pub const TASK_KEY_RE: &str = r"(?i)^([A-Z][A-Z0-9]{1,9})-([1-9][0-9]{0,8})$";
/// Free-text task key matcher source (JS lookbehind/lookahead form, kept verbatim for the plugin scripts).
pub const TASK_KEY_IN_TEXT_SOURCE: &str =
    "(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,9})-([1-9][0-9]{0,8})(?![A-Za-z0-9])";

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

/// `BudgetUsd`: positive and finite.
pub fn validate_budget_usd(n: f64) -> Chk {
    if n.is_finite() && n > 0.0 {
        Ok(())
    } else {
        Err("Too small: expected number to be >0".into())
    }
}
pub const BUDGET_WARN_THRESHOLDS: [i64; 2] = [80, 100];

/// A task's budget status.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskBudget {
    #[serde(serialize_with = "crate::js_num::f64")]
    pub limit: f64,
    #[serde(serialize_with = "crate::js_num::f64")]
    pub spent: f64,
    pub pct: i64,
}

/// A project.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    pub root_path: Option<String>,
    pub root_paths: Vec<String>,
    pub repo_url: Option<String>,
    pub github_repo: Option<String>,
    pub description: Option<String>,
    pub definition_of_done: Vec<DodItem>,
    pub agent_cleanup: AgentCleanup,
    pub auto_resume: AutoResumeSettings,
    pub wip_limit: i64,
    pub review_required: bool,
    #[serde(default)]
    pub require_criteria: bool,
    pub gates: ProjectGates,
    pub visibility: ProjectVisibility,
    #[serde(default = "pr_merge_action_none")]
    pub pr_merge_action: PrMergeAction,
    #[serde(default = "default_true")]
    pub pr_key_match: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_trace: Option<bool>,
    #[serde(default)]
    #[serde(serialize_with = "crate::js_num::opt")]
    pub budget_usd: Option<f64>,
    pub created_at: String,
    pub updated_at: String,
}
fn pr_merge_action_none() -> PrMergeAction {
    PrMergeAction::None
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

str_enum!(AgentRole, AGENT_ROLES { Planner = "planner", Implementer = "implementer", Reviewer = "reviewer", Other = "other" });
pub const AGENT_DESCRIPTION_MAX: usize = 140;
rx!(SENTENCE_END_RX, r"[.!?]+(\s|$)");
/// `AgentDescriptionSchema`: trimmed, 1..=140 chars, at most 2 sentences.
pub fn validate_agent_description(s: &str) -> Chk {
    t_len(s, 1, AGENT_DESCRIPTION_MAX)?;
    if SENTENCE_END_RX.find_iter(s.trim()).count() > 2 {
        Err("At most 2 sentences".into())
    } else {
        Ok(())
    }
}

/// `PATCH /api/agents/:id`: `role` / `description` set (value) or clear (null); `paused` pauses / resumes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAgentInput {
    #[serde(
        default,
        deserialize_with = "dbl::de",
        skip_serializing_if = "Option::is_none"
    )]
    pub role: Option<Option<AgentRole>>,
    #[serde(
        default,
        deserialize_with = "dbl::de",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<bool>,
    #[serde(
        default,
        deserialize_with = "dbl::de",
        skip_serializing_if = "Option::is_none"
    )]
    pub reason: Option<Option<String>>,
}
pub fn validate_update_agent_input(v: &UpdateAgentInput) -> Chk {
    if let Some(Some(d)) = &v.description {
        validate_agent_description(d)?;
    }
    if let Some(Some(r)) = &v.reason {
        s_len(r, 0, 500)?;
    }
    if v.role.is_none() && v.description.is_none() && v.paused.is_none() {
        return Err("At least one of role, description or paused is required".into());
    }
    Ok(())
}

/// `POST /api/agents/:id/stop`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StopAgentInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}
pub fn validate_stop_agent_input(v: &StopAgentInput) -> Chk {
    v.reason.as_deref().map_or(Ok(()), |r| s_len(r, 0, 500))
}

/// `POST /api/agents/:id/stop-ack`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StopAckInput {
    pub released_task_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub id: String,
    pub name: String,
    pub project_id: String,
    pub session_label: Option<String>,
    pub role: Option<AgentRole>,
    #[serde(default)]
    pub description: Option<String>,
    pub registered_at: String,
    pub last_seen_at: String,
    pub stale_at: Option<String>,
    pub removed_at: Option<String>,
    pub paused_at: Option<String>,
    pub pause_reason: Option<String>,
    pub paused_by: Option<String>,
    pub stop_requested_at: Option<String>,
    pub stop_reason: Option<String>,
    pub parent_agent_id: Option<String>,
}

/// An agent's pause / stop state (heartbeat body and MCP `agentControl`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentControl {
    pub paused: bool,
    pub pause_reason: Option<String>,
    pub paused_by: Option<String>,
    pub paused_at: Option<String>,
    pub stop_requested: bool,
    pub stop_reason: Option<String>,
    pub stop_requested_at: Option<String>,
}

// ---------------------------------------------------------------------------
// Subtask effort, model prices
// ---------------------------------------------------------------------------

pub const EFFORT_MODEL_MAX: usize = 100;

/// Measured effort of a subtask, as sent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EffortInput {
    pub seconds: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}
pub fn validate_effort_input(v: &EffortInput) -> Chk {
    n_range(v.seconds, 0, 30 * 24 * 3600)?;
    for n in [v.input_tokens, v.output_tokens, v.cache_read_tokens]
        .into_iter()
        .flatten()
    {
        n_range(n, 0, i64::MAX)?;
    }
    v.model
        .as_deref()
        .map_or(Ok(()), |m| t_len(m, 1, EFFORT_MODEL_MAX))
}

/// Stored effort: the input plus when it was measured and by whom.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Effort {
    #[serde(flatten)]
    pub input: EffortInput,
    pub measured_at: String,
    pub agent_id: Option<String>,
}

/// USD price of a model per 1M tokens; `cacheRead` absent = 0.1 x `input`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelPrice {
    #[serde(serialize_with = "crate::js_num::f64")]
    pub input: f64,
    #[serde(serialize_with = "crate::js_num::f64")]
    pub output: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "crate::js_num::opt")]
    pub cache_read: Option<f64>,
}
/// Price table keyed by a model-id PREFIX (lower-case); the longest matching key wins.
pub type ModelPrices = BTreeMap<String, ModelPrice>;
/// Built-in USD per 1M tokens (key, input, output, cache read).
pub const DEFAULT_MODEL_PRICES: [(&str, f64, f64, f64); 17] = [
    ("claude-fable-5-1", 10.0, 50.0, 0.25),
    ("claude-fable-5", 10.0, 50.0, 1.0),
    ("claude-mythos-5", 10.0, 50.0, 1.0),
    ("claude-opus-5-5", 4.0, 20.0, 0.2),
    ("claude-opus-5", 5.0, 25.0, 0.5),
    ("claude-opus-4-8", 5.0, 25.0, 0.5),
    ("claude-opus-4-7", 5.0, 25.0, 0.5),
    ("claude-opus-4-6", 5.0, 25.0, 0.5),
    ("claude-opus-4-5", 5.0, 25.0, 0.5),
    ("claude-opus-4", 15.0, 75.0, 1.5),
    ("claude-sonnet-5-5", 2.0, 10.0, 0.2),
    ("claude-sonnet-5", 2.0, 10.0, 0.2),
    ("claude-sonnet-4", 3.0, 15.0, 0.3),
    ("claude-3-7-sonnet", 3.0, 15.0, 0.3),
    ("claude-haiku-5-5", 0.1, 0.5, 0.01),
    ("claude-haiku-4-5", 1.0, 5.0, 0.1),
    ("claude-3-5-haiku", 0.8, 4.0, 0.08),
];
/// `DEFAULT_MODEL_PRICES` as a `ModelPrices` table.
pub fn default_model_prices() -> ModelPrices {
    DEFAULT_MODEL_PRICES
        .iter()
        .map(|(k, i, o, c)| {
            (
                (*k).to_string(),
                ModelPrice {
                    input: *i,
                    output: *o,
                    cache_read: Some(*c),
                },
            )
        })
        .collect()
}

/// `TaskDetail.effort`: sums over the task's live subtasks with effort.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EffortTotals {
    pub seconds: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub measured: i64,
    pub with_tokens: i64,
    #[serde(
        default,
        deserialize_with = "dbl::de",
        skip_serializing_if = "Option::is_none"
    )]
    #[serde(serialize_with = "crate::js_num::dopt::serialize")]
    pub cost_usd: Option<Option<f64>>,
}

str_enum!(
    /// Model that should execute a subtask.
    SubtaskModel, SUBTASK_MODELS { Opus = "opus", Sonnet = "sonnet", Haiku = "haiku" }
);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Subtask {
    pub id: String,
    pub task_id: String,
    pub title: String,
    pub status: SubtaskStatus,
    pub notes: Option<String>,
    pub position: i64,
    pub created_at: String,
    pub updated_at: String,
    pub files: Vec<String>,
    pub commits: Vec<String>,
    pub deleted_at: Option<String>,
    pub effort: Option<Effort>,
    pub estimate: Option<Estimate>,
    pub model: Option<SubtaskModel>,
}

// ---------------------------------------------------------------------------
// Acceptance criteria
// ---------------------------------------------------------------------------

pub const CRITERION_TEXT_MAX: usize = 500;
pub const MAX_CRITERIA_PER_TASK: usize = 50;
/// `CriterionText`: trimmed, 1..=500.
pub fn validate_criterion_text(s: &str) -> Chk {
    t_len(s, 1, CRITERION_TEXT_MAX)
}
/// `CriteriaTexts`: at most `MAX_CRITERIA_PER_TASK` criterion texts.
pub fn validate_criteria_texts(v: &[String]) -> Chk {
    for t in v {
        validate_criterion_text(t)?;
    }
    arr_max(v, MAX_CRITERIA_PER_TASK)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Criterion {
    pub id: String,
    pub task_id: String,
    pub text: String,
    pub done: bool,
    pub position: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CriteriaCounts {
    pub total: i64,
    pub done: i64,
}

/// `POST /api/tasks/:id/criteria`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AddCriteriaInput {
    pub texts: Vec<String>,
}
pub fn validate_add_criteria_input(v: &AddCriteriaInput) -> Chk {
    validate_criteria_texts(&v.texts)?;
    if v.texts.is_empty() {
        Err("Too small: expected array to have >=1 items".into())
    } else {
        Ok(())
    }
}

/// `PATCH /api/criteria/:id`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCriterionInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done: Option<bool>,
}
pub fn validate_update_criterion_input(v: &UpdateCriterionInput) -> Chk {
    if let Some(t) = &v.text {
        validate_criterion_text(t)?;
    }
    if v.text.is_none() && v.done.is_none() {
        return Err("Nothing to update: pass text and / or done".into());
    }
    Ok(())
}

/// `POST /api/criteria/:id/move`: `beforeId` null / omitted / stale = end.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MoveCriterionInput {
    #[serde(
        default,
        deserialize_with = "dbl::de",
        skip_serializing_if = "Option::is_none"
    )]
    pub before_id: Option<Option<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SubtaskCounts {
    pub total: i64,
    pub todo: i64,
    #[serde(rename = "in_progress")]
    pub in_progress: i64,
    pub done: i64,
    pub blocked: i64,
}

/// Model mix of a task's subtasks (`none` = subtasks without a model).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SubtaskModelCounts {
    pub opus: i64,
    pub sonnet: i64,
    pub haiku: i64,
    pub none: i64,
}

/// Progress of an epic.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChildCounts {
    pub total: i64,
    pub done: i64,
}

/// Task counts per status: the subtask counts plus `in_review`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskCounts {
    pub total: i64,
    pub todo: i64,
    #[serde(rename = "in_progress")]
    pub in_progress: i64,
    pub done: i64,
    pub blocked: i64,
    #[serde(rename = "in_review")]
    pub in_review: i64,
}

/// A task is "due soon" when open and `today <= dueDate <= today + DUE_SOON_DAYS`.
pub const DUE_SOON_DAYS: i64 = 2;
pub const DUE_OVERDUE_NOTIFY_LOOKBACK_DAYS: i64 = 7;
str_enum!(DueNotifyState, DUE_NOTIFY_STATES { Soon = "soon", Overdue = "overdue" });

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub description: Option<String>,
    pub status: Status,
    pub assigned_agent_id: Option<String>,
    pub notes: Option<String>,
    pub position: i64,
    pub created_at: String,
    pub updated_at: String,
    pub dod_check: Option<DodCheck>,
    pub archived_at: Option<String>,
    pub external_ref: Option<String>,
    pub deleted_at: Option<String>,
    pub milestone_id: Option<String>,
    pub priority: Priority,
    pub estimate: Option<Estimate>,
    pub gate_check: Option<GateCheck>,
    /// Per-project task number (`12` in `AWM-12`). Serialised after `gateCheck`: the order of Node's task row
    /// (the MCP text of a result is compared as text).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<i64>,
    pub parent_id: Option<String>,
    /// `YYYY-MM-DD`.
    pub due_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "crate::js_num::opt")]
    pub budget_usd: Option<f64>,
    pub sprint_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_type_id: Option<String>,
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

str_enum!(
    /// Label palette: stored as the key so each theme renders its own shade.
    LabelColor, LABEL_COLORS {
        Gray = "gray", Red = "red", Orange = "orange", Amber = "amber", Yellow = "yellow", Lime = "lime",
        Green = "green", Teal = "teal", Cyan = "cyan", Blue = "blue", Violet = "violet", Pink = "pink",
    }
);
pub const MAX_LABELS_PER_PROJECT: usize = 50;
pub const MAX_LABELS_PER_TASK: usize = 10;
/// `LabelName`: trimmed, 1..=40.
pub fn validate_label_name(s: &str) -> Chk {
    t_len(s, 1, 40)
}
/// Name of a label being created / renamed: `none` is reserved.
pub fn validate_new_label_name(s: &str) -> Chk {
    validate_label_name(s)?;
    if s.trim().eq_ignore_ascii_case("none") {
        return Err(
            "The label name \"none\" is reserved (it means \"no labels\" in filters)".into(),
        );
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Label {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub color: LabelColor,
    pub created_at: String,
    pub updated_at: String,
}

/// Label as listed: with the number of live tasks carrying it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LabelWithCount {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub color: LabelColor,
    pub created_at: String,
    pub updated_at: String,
    pub task_count: i64,
}

/// A label on a task (`TaskWithCounts.labels`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskLabelRef {
    pub id: String,
    pub name: String,
    pub color: LabelColor,
}

/// `POST /api/projects/:id/labels`; `color` omitted = the first unused palette colour.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateLabelInput {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<LabelColor>,
}
pub fn validate_create_label_input(v: &CreateLabelInput) -> Chk {
    validate_new_label_name(&v.name)
}

/// `PATCH /api/labels/:id`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateLabelInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<LabelColor>,
}
pub fn validate_update_label_input(v: &UpdateLabelInput) -> Chk {
    v.name.as_deref().map_or(Ok(()), validate_new_label_name)
}

/// MCP `set_label` (upsert by name).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetLabelInput {
    pub project_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<LabelColor>,
}
pub fn validate_set_label_input(v: &SetLabelInput) -> Chk {
    s_len(&v.project_id, 1, usize::MAX)?;
    validate_new_label_name(&v.name)
}

// ---------------------------------------------------------------------------
// App types
// ---------------------------------------------------------------------------

pub const MAX_APP_TYPES_PER_PROJECT: usize = 30;
/// `AppTypeName`: trimmed, 1..=40.
pub fn validate_app_type_name(s: &str) -> Chk {
    t_len(s, 1, 40)
}
/// Name of an app type being created / renamed: `none` is reserved.
pub fn validate_new_app_type_name(s: &str) -> Chk {
    validate_app_type_name(s)?;
    if s.trim().eq_ignore_ascii_case("none") {
        return Err(
            "The app type name \"none\" is reserved (it means \"no app type\" in filters)".into(),
        );
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppType {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub color: LabelColor,
    pub created_at: String,
    pub updated_at: String,
}

/// App type as listed, with the live tasks and milestones carrying it directly.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppTypeWithCount {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub color: LabelColor,
    pub created_at: String,
    pub updated_at: String,
    pub task_count: i64,
    pub milestone_count: i64,
}

str_enum!(AppTypeSource, APP_TYPE_SOURCES { Epic = "epic", Milestone = "milestone" });

/// The effective app type of a task (`TaskWithCounts.appType`); `inheritedFrom` null = its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskAppTypeRef {
    pub id: String,
    pub name: String,
    pub color: LabelColor,
    pub inherited_from: Option<AppTypeSource>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateAppTypeInput {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<LabelColor>,
}
pub fn validate_create_app_type_input(v: &CreateAppTypeInput) -> Chk {
    validate_new_app_type_name(&v.name)
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAppTypeInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<LabelColor>,
}
pub fn validate_update_app_type_input(v: &UpdateAppTypeInput) -> Chk {
    v.name.as_deref().map_or(Ok(()), validate_new_app_type_name)
}

/// MCP `set_app_type` (upsert by name).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetAppTypeInput {
    pub project_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<LabelColor>,
}
pub fn validate_set_app_type_input(v: &SetAppTypeInput) -> Chk {
    s_len(&v.project_id, 1, usize::MAX)?;
    validate_new_app_type_name(&v.name)
}

// ---------------------------------------------------------------------------
// Custom fields
// ---------------------------------------------------------------------------

str_enum!(FieldType, FIELD_TYPES { Text = "text", Number = "number", Date = "date", Choice = "choice", MultiChoice = "multi_choice", Boolean = "boolean" });
/// Field types whose values are option ids.
pub const CHOICE_FIELD_TYPES: &[&str] = &["choice", "multi_choice"];
/// Field types without options.
pub const PLAIN_FIELD_TYPES: &[&str] = &["text", "number", "date", "boolean"];
impl FieldType {
    pub fn is_choice(self) -> bool {
        matches!(self, Self::Choice | Self::MultiChoice)
    }
    pub fn is_sortable(self) -> bool {
        !matches!(self, Self::MultiChoice)
    }
    pub fn is_groupable(self) -> bool {
        matches!(self, Self::Choice | Self::Boolean)
    }
}
pub const MAX_FIELDS_PER_PROJECT: usize = 30;
pub const MAX_FIELD_OPTIONS: usize = 50;
pub const FIELD_TEXT_MAX: usize = 2000;
pub const MAX_MULTI_CHOICE: usize = 20;
/// Field types the paged list can sort by.
pub const SORTABLE_FIELD_TYPES: &[&str] = &["text", "number", "date", "choice", "boolean"];
/// Field types the board can group by.
pub const GROUPABLE_FIELD_TYPES: &[&str] = &["choice", "boolean"];
pub const FIELD_FILTER_MAX: usize = 5;

pub fn validate_field_name(s: &str) -> Chk {
    t_len(s, 1, 40)
}
/// `FieldOptionName`: trimmed, 1..=40; `none` is reserved.
pub fn validate_field_option_name(s: &str) -> Chk {
    t_len(s, 1, 40)?;
    if s.trim().eq_ignore_ascii_case("none") {
        return Err(
            "The option name \"none\" is reserved (it means \"no value\" in filters)".into(),
        );
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FieldOption {
    pub id: String,
    pub name: String,
    pub color: LabelColor,
}

/// A custom field definition. zod models two shapes (plain types with `options: []`, choice types with 1..=50 options);
/// here one struct, see `validate_custom_field`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CustomField {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub on_card: bool,
    pub in_list: bool,
    pub filterable: bool,
    pub required: bool,
    pub position: i64,
    pub archived_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(rename = "type")]
    pub field_type: FieldType,
    pub options: Vec<FieldOption>,
}
fn arr_max_n(n: usize, max: usize) -> Chk {
    if n > max {
        Err(format!("Too big: expected array to have <={max} items"))
    } else {
        Ok(())
    }
}
fn field_options_shape(t: FieldType, n: usize) -> Chk {
    if t.is_choice() {
        if n == 0 {
            return Err("Too small: expected array to have >=1 items".into());
        }
        arr_max_n(n, MAX_FIELD_OPTIONS)
    } else {
        arr_max_n(n, 0)
    }
}
pub fn validate_custom_field(v: &CustomField) -> Chk {
    field_options_shape(v.field_type, v.options.len())
}

/// A field as listed: with `taskCount` and `optionCounts` (option id -> live tasks; `{}` for non-choice types).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CustomFieldWithCount {
    #[serde(flatten)]
    pub field: CustomField,
    pub task_count: i64,
    pub option_counts: BTreeMap<String, i64>,
}

/// What value parsing / formatting needs of a field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FieldDef {
    pub field_type: FieldType,
    pub options: Vec<FieldOption>,
    pub name: Option<String>,
}

/// An option of a new field; `color` omitted = the next palette colour.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NewFieldOption {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<LabelColor>,
}

fn unique_ci<'a>(names: impl Iterator<Item = &'a str>) -> bool {
    let mut seen = std::collections::HashSet::new();
    names.map(str::to_lowercase).all(|n| seen.insert(n))
}

/// `POST /api/projects/:id/fields`: `options` only (and at least one) for choice types; option names unique.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateFieldInput {
    pub name: String,
    #[serde(rename = "type")]
    pub field_type: FieldType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<NewFieldOption>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_card: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_list: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filterable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
}
pub fn validate_create_field_input(v: &CreateFieldInput) -> Chk {
    validate_field_name(&v.name)?;
    let opts = v.options.as_deref().unwrap_or(&[]);
    for o in opts {
        validate_field_option_name(&o.name)?;
    }
    if v.field_type.is_choice() {
        if v.options.is_none() {
            return Err("Invalid input: expected array, received undefined".into());
        }
        field_options_shape(v.field_type, opts.len())?;
        if !unique_ci(opts.iter().map(|o| o.name.as_str())) {
            return Err("option names must be unique (any case)".into());
        }
        Ok(())
    } else {
        arr_max_n(opts.len(), 0)
    }
}

/// An option of `UpdateFieldInput.options`: an `id` keeps / renames / recolours, no `id` adds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateFieldOption {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<LabelColor>,
}

/// `PATCH /api/fields/:id` (strict: `type` cannot change, unknown keys are rejected).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateFieldInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<UpdateFieldOption>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_card: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_list: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filterable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<i64>,
}
pub fn validate_update_field_input(v: &UpdateFieldInput) -> Chk {
    if let Some(n) = &v.name {
        validate_field_name(n)?;
    }
    if let Some(opts) = &v.options {
        for o in opts {
            validate_field_option_name(&o.name)?;
        }
        if opts.is_empty() {
            return Err("Too small: expected array to have >=1 items".into());
        }
        arr_max(opts, MAX_FIELD_OPTIONS)?;
        if !unique_ci(opts.iter().map(|o| o.name.as_str())) {
            return Err("option names must be unique (any case)".into());
        }
        let ids: Vec<&str> = opts.iter().filter_map(|o| o.id.as_deref()).collect();
        if ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len() {
            return Err("option ids must be unique".into());
        }
    }
    v.position.map_or(Ok(()), |p| n_range(p, 1, i64::MAX))
}

/// MCP `define_field` (upsert by name, any case).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DefineFieldInput {
    pub project_id: String,
    pub name: String,
    #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
    pub field_type: Option<FieldType>,
    /// zod drops duplicate names (case-insensitive) on parse: see `normalize_define_field_options`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_card: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_list: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filterable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
}
pub fn validate_define_field_input(v: &DefineFieldInput) -> Chk {
    s_len(&v.project_id, 1, usize::MAX)?;
    validate_field_name(&v.name)?;
    for o in v.options.iter().flatten() {
        validate_field_option_name(o)?;
    }
    v.options
        .as_ref()
        .map_or(Ok(()), |o| arr_max(o, MAX_FIELD_OPTIONS))
}
/// The zod `transform` of `DefineFieldInput.options`: drop later duplicates (case-insensitive).
pub fn normalize_define_field_options(names: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    names
        .iter()
        .filter(|n| seen.insert(n.to_lowercase()))
        .cloned()
        .collect()
}

/// MCP `set_field`: sets (or with `null` clears) one field value on one task, by field name.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetFieldValueInput {
    pub task_id: String,
    pub name: String,
    /// Required (an absent key is rejected), `null` clears.
    pub value: Value,
}
pub fn validate_set_field_value_input(v: &SetFieldValueInput) -> Chk {
    s_len(&v.task_id, 1, usize::MAX)?;
    validate_field_name(&v.name)
}

/// A stored / output field value: string (text, date, choice id / name), number, boolean or a list of strings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum FieldValue {
    Text(String),
    Number(#[serde(serialize_with = "crate::js_num::f64")] f64),
    Boolean(bool),
    List(Vec<String>),
}

/// Outcome of parsing one raw field value (the parser itself lives in `helpers`).
#[derive(Debug, Clone, PartialEq)]
pub enum ParseFieldValueResult {
    Ok {
        value: Option<FieldValue>,
    },
    Err {
        reason: ParseFieldValueFailure,
        error: String,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParseFieldValueFailure {
    Invalid,
    UnknownOption,
}

/// Task input values by field id / name (MERGE; `null` clears), at most `MAX_FIELDS_PER_PROJECT` keys.
pub type FieldValuesInput = BTreeMap<String, Value>;
fn field_values_max(v: &FieldValuesInput) -> Chk {
    if v.len() <= MAX_FIELDS_PER_PROJECT {
        Ok(())
    } else {
        Err(format!("at most {MAX_FIELDS_PER_PROJECT} field values"))
    }
}
pub fn validate_field_values_by_id(v: &FieldValuesInput) -> Chk {
    for k in v.keys() {
        s_len(k, 1, usize::MAX)?;
    }
    field_values_max(v)
}
pub fn validate_field_values_by_name(v: &FieldValuesInput) -> Chk {
    for k in v.keys() {
        validate_field_name(k)?;
    }
    field_values_max(v)
}

// ---------------------------------------------------------------------------
// Saved views
// ---------------------------------------------------------------------------

str_enum!(ViewTab, VIEW_TABS { Board = "board", List = "list" });
/// The URL params a view may store.
pub const VIEW_QUERY_KEYS: &[&str] = &[
    "status",
    "q",
    "agent",
    "milestone",
    "sprint",
    "priority",
    "label",
    "appType",
    "role",
    "from",
    "to",
    "orphaned",
    "needsInput",
    "archived",
    "parent",
    "epic",
    "due",
    "sort",
    "group",
    "fields",
];
str_enum!(BoardGroup, BOARD_GROUPS { None = "none", Agent = "agent", Priority = "priority", Label = "label", Milestone = "milestone", Sprint = "sprint" });

/// A `group` URL value: a built-in grouping or `field:<fieldId>`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum BoardGrouping {
    Builtin(BoardGroup),
    Field(FieldRef),
}
impl BoardGrouping {
    pub fn validate(&self) -> Chk {
        match self {
            Self::Field(f) if !is_field_ref(f) => Err("expected field:<fieldId>".into()),
            _ => Ok(()),
        }
    }
}

/// Flat object of URL params (string values); unknown keys are rejected (`validate_view_query`).
pub type ViewQuery = BTreeMap<String, String>;
pub fn validate_view_query(q: &ViewQuery) -> Chk {
    for (k, v) in q {
        if !VIEW_QUERY_KEYS.contains(&k.as_str()) {
            return Err(format!("Invalid key in record: \"{k}\""));
        }
        s_len(v, 0, 500)?;
    }
    Ok(())
}

pub const MAX_VIEWS_PER_PROJECT: usize = 50;
/// `ViewName`: trimmed, 1..=60.
pub fn validate_view_name(s: &str) -> Chk {
    t_len(s, 1, 60)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SavedView {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub tab: ViewTab,
    pub query: ViewQuery,
    pub is_default: bool,
    pub created_at: String,
    pub updated_at: String,
}

/// `POST /api/projects/:id/views`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateViewInput {
    pub name: String,
    pub tab: ViewTab,
    pub query: ViewQuery,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_default: Option<bool>,
}
pub fn validate_create_view_input(v: &CreateViewInput) -> Chk {
    validate_view_name(&v.name)?;
    validate_view_query(&v.query)
}

/// `PATCH /api/projects/:id/views/:viewId`; `query` replaces the stored params.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateViewInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab: Option<ViewTab>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<ViewQuery>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_default: Option<bool>,
}
pub fn validate_update_view_input(v: &UpdateViewInput) -> Chk {
    if let Some(n) = &v.name {
        validate_view_name(n)?;
    }
    v.query.as_ref().map_or(Ok(()), validate_view_query)
}

/// Label names (case-insensitive) on task / template inputs: at most `MAX_LABELS_PER_TASK`.
pub fn validate_label_names(v: &[String]) -> Chk {
    for n in v {
        validate_label_name(n)?;
    }
    arr_max(v, MAX_LABELS_PER_TASK)
}
/// Label ids on task inputs.
pub fn validate_label_ids(v: &[String]) -> Chk {
    for n in v {
        s_len(n, 1, usize::MAX)?;
    }
    arr_max(v, MAX_LABELS_PER_TASK)
}

pub const MAX_DEPENDENCIES: usize = 20;
/// Max nesting of parent tasks, in levels (a top-level task is level 1).
pub const MAX_TASK_DEPTH: i64 = 5;

str_enum!(TaskRelationKind, TASK_RELATION_KINDS { Relates = "relates", Duplicates = "duplicates" });
str_enum!(TaskRelationSide, TASK_RELATION_SIDES { Relates = "relates", Duplicates = "duplicates", DuplicatedBy = "duplicatedBy" });
pub const MAX_RELATIONS_PER_TASK: usize = 50;
pub const MAX_RELATION_TARGETS: usize = 20;

/// A file overlap with another open task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskOverlapRef {
    pub other_task_id: String,
    pub other_key: String,
    pub other_status: Status,
}

fn default_subtask_models() -> SubtaskModelCounts {
    SubtaskModelCounts {
        opus: 0,
        sonnet: 0,
        haiku: 0,
        none: 0,
    }
}

macro_rules! task_item {
    ($(#[$m:meta])* $name:ident { $($desc:tt)* } { $($agent:tt)* }) => {
        $(#[$m])*
        #[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
        #[serde(rename_all = "camelCase")]
        pub struct $name {
            pub id: String,
            pub project_id: String,
            pub title: String,
            $($desc)*
            pub status: Status,
            pub assigned_agent_id: Option<String>,
            pub position: i64,
            pub created_at: String,
            pub updated_at: String,
            pub dod_check: Option<DodCheck>,
            pub archived_at: Option<String>,
            pub external_ref: Option<String>,
            pub deleted_at: Option<String>,
            pub milestone_id: Option<String>,
            pub priority: Priority,
            pub estimate: Option<Estimate>,
            pub gate_check: Option<GateCheck>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            pub number: Option<i64>,
            pub parent_id: Option<String>,
            pub due_date: Option<String>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            #[serde(serialize_with = "crate::js_num::opt")]
            pub budget_usd: Option<f64>,
            pub sprint_id: Option<String>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            pub app_type_id: Option<String>,
            /// Task key (`AWM-12`); absent while the task has no number yet.
            #[serde(default, skip_serializing_if = "Option::is_none")]
            pub key: Option<String>,
            pub has_notes: bool,
            #[serde(default)]
            pub has_handoff: bool,
            pub subtask_counts: SubtaskCounts,
            #[serde(default = "default_subtask_models")]
            pub subtask_models: SubtaskModelCounts,
            $($agent)*
            pub blocked_by: Vec<String>,
            pub is_ready: bool,
            pub orphaned: bool,
            pub open_questions: i64,
            pub pr_count: i64,
            #[serde(default)]
            pub pr_state: Option<PrState>,
            #[serde(default)]
            pub pr_checks: Option<PrChecks>,
            pub labels: Vec<TaskLabelRef>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            pub app_type: Option<TaskAppTypeRef>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            pub fields: Option<BTreeMap<String, FieldValue>>,
            pub actual_minutes: Option<i64>,
            pub criteria_counts: CriteriaCounts,
            pub child_counts: ChildCounts,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            pub overlaps: Option<Vec<TaskOverlapRef>>,
        }
    };
}

task_item!(
    /// A task list item (REST task lists, the trash, MCP `list_tasks`): the task without its `notes` text.
    TaskWithCounts {
        pub description: Option<String>,
    } {
        pub assigned_agent: Option<Agent>,
    }
);

task_item!(
    /// `TaskWithCounts` without `description` (zod `.omit({ description: true })`; base of `OverviewTask`).
    TaskWithoutDescription {
    } {
        pub assigned_agent: Option<Agent>,
    }
);

/// The assignee on a slim task list item (`view=card`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskAgentRef {
    pub id: String,
    pub name: String,
    pub last_seen_at: String,
    pub stale_at: Option<String>,
}

task_item!(
    /// A task list item for the web Board / List / Sprint planning (`view=card`): no `description`, slim assignee.
    TaskCard {
    } {
        pub assigned_agent: Option<TaskAgentRef>,
    }
);

/// A task list item for the web Graph tab (`view=graph`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskGraphNode {
    pub id: String,
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    pub title: String,
    pub status: Status,
    pub priority: Priority,
    pub position: i64,
    pub blocked_by: Vec<String>,
    pub milestone_id: Option<String>,
    pub parent_id: Option<String>,
    pub open_questions: i64,
    pub orphaned: bool,
    #[serde(default)]
    pub has_handoff: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub id: String,
    pub project_id: String,
    pub task_id: Option<String>,
    pub subtask_id: Option<String>,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub user_id: Option<String>,
    pub user_name: Option<String>,
    #[serde(rename = "type")]
    pub activity_type: ActivityType,
    pub payload: serde_json::Map<String, Value>,
    pub created_at: String,
}

/// Max length of a user name.
pub const USER_NAME_MAX: usize = 40;

// ---------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------

str_enum!(QuestionStatus, QUESTION_STATUSES { Open = "open", Answered = "answered", Cancelled = "cancelled" });
pub const MAX_OPEN_QUESTIONS_PER_TASK: usize = 5;
/// Longest an MCP long-poll may block (seconds); the server clamps to this.
pub const MCP_LONG_POLL_MAX_SEC: i64 = 50;
pub const WAIT_FOR_ANSWER_MAX_SEC: i64 = MCP_LONG_POLL_MAX_SEC;
pub const WAIT_FOR_ANSWER_DEFAULT_SEC: i64 = 45;
pub const MAX_QUESTION_OPTIONS: usize = 6;
pub const MAX_QUESTION_OPTION_LENGTH: usize = 80;
str_enum!(
    /// What a question needs from the human.
    QuestionKind, QUESTION_KINDS { Decision = "decision", Approval = "approval", Info = "info", Blocker = "blocker" }
);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub id: String,
    pub project_id: String,
    pub task_id: String,
    pub subtask_id: Option<String>,
    pub asked_by_agent_id: Option<String>,
    pub asked_by_name: Option<String>,
    pub question: String,
    pub options: Option<Vec<String>>,
    #[serde(default)]
    pub kind: Option<QuestionKind>,
    pub status: QuestionStatus,
    pub answer: Option<String>,
    pub to_user_id: Option<String>,
    pub to_user_name: Option<String>,
    pub answered_by_agent_id: Option<String>,
    pub answered_by_user_id: Option<String>,
    pub answered_by_user_name: Option<String>,
    pub answered_at: Option<String>,
    #[serde(default)]
    pub cancel_reason: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

// ---------------------------------------------------------------------------
// Messages and reactions
// ---------------------------------------------------------------------------

pub const MESSAGE_TEXT_MAX: usize = 2000;
/// Retention, applied to a project each time a message is posted there.
pub const MESSAGE_RETENTION_MAX_PER_PROJECT: i64 = 1000;
pub const MESSAGE_RETENTION_MAX_AGE_DAYS: i64 = 14;
pub const READ_MESSAGES_DEFAULT_LIMIT: i64 = 20;
pub const READ_MESSAGES_MAX_LIMIT: i64 = 100;

str_enum!(ReactionEmoji, REACTION_EMOJIS { ThumbsUp = "👍", ThumbsDown = "👎", CheckMark = "✅", Eyes = "👀" });
str_enum!(ReactionTargetKind, REACTION_TARGET_KINDS { Comment = "comment", Message = "message" });
pub const REACTION_NAMES_MAX: usize = 10;

/// One emoji's reactions on a comment or message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReactionSummary {
    pub emoji: ReactionEmoji,
    pub count: i64,
    pub mine: bool,
    pub by: Vec<String>,
}

/// `POST /api/comments/:id/reactions` / `POST /api/messages/:id/reactions`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToggleReactionInput {
    pub emoji: ReactionEmoji,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReactResult {
    pub target_kind: ReactionTargetKind,
    pub target_id: String,
    pub emoji: ReactionEmoji,
    pub added: bool,
    pub reactions: Vec<ReactionSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub project_id: String,
    pub from_agent_id: Option<String>,
    pub from_user_id: Option<String>,
    pub from_name: Option<String>,
    pub to_agent_id: Option<String>,
    pub to_name: Option<String>,
    pub text: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reactions: Option<Vec<ReactionSummary>>,
}

/// Message as returned by MCP `read_messages` (the project is implied).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageBrief {
    pub id: String,
    pub from_agent_id: Option<String>,
    pub from_user_id: Option<String>,
    pub from_name: Option<String>,
    pub to_agent_id: Option<String>,
    pub to_name: Option<String>,
    pub text: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reactions: Option<Vec<ReactionSummary>>,
}

/// Small agent reference (`register_agent` liveAgents).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentRef {
    pub id: String,
    pub name: String,
}

/// `GET /api/agents/:id/inbox`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InboxSummary {
    pub unread: i64,
    pub latest: Option<Message>,
    pub unread_direct: i64,
    pub unread_human: i64,
    pub latest_direct: Option<Message>,
    pub latest_broadcast: Option<Message>,
}

/// `read_messages` result: one page, oldest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReadMessagesResult {
    pub messages: Vec<MessageBrief>,
    pub skipped: i64,
    pub next_cursor: Option<String>,
}

/// Small task reference used for dependency lists.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskRef {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    pub title: String,
    pub status: Status,
}

/// A related task on the detail: the other task plus the relation seen from this task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskRelationRef {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    pub title: String,
    pub status: Status,
    pub relation: TaskRelationSide,
    pub created_at: String,
}

// ---------------------------------------------------------------------------
// Project notes
// ---------------------------------------------------------------------------

pub const PROJECT_NOTES_MAX: usize = 10_000;
pub const PROJECT_NOTES_SHORT_MAX: usize = 1_500;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectNotes {
    pub project_id: String,
    pub notes: Option<String>,
    pub version: i64,
    pub updated_at: Option<String>,
    pub updated_by_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectNotesShort {
    pub text: String,
    pub truncated: bool,
    pub version: i64,
}

str_enum!(NotesMode, NOTES_MODES { Replace = "replace", Append = "append" });

/// `set_project_notes` / `PUT /api/projects/:id/notes`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetProjectNotesInput {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<NotesMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_version: Option<i64>,
}
/// zod `max` counts UTF-16 code units; this counts chars (identical outside the astral planes).
pub fn validate_set_project_notes_input(v: &SetProjectNotesInput) -> Chk {
    s_len(&v.text, 0, PROJECT_NOTES_MAX)?;
    v.base_version.map_or(Ok(()), |n| n_range(n, 0, i64::MAX))
}

str_enum!(
    /// Activity log entry types (`<entity>.<event>`).
    ActivityType, ACTIVITY_TYPES {
        ProjectCreated = "project.created",
        ProjectUpdated = "project.updated",
        ProjectDodSeeded = "project.dod_seeded",
        AgentRegistered = "agent.registered",
        TaskCreated = "task.created",
        TaskUpdated = "task.updated",
        TaskStatusChanged = "task.status_changed",
        TaskDeleted = "task.deleted",
        SubtaskCreated = "subtask.created",
        SubtaskUpdated = "subtask.updated",
        SubtaskStatusChanged = "subtask.status_changed",
        SubtaskDeleted = "subtask.deleted",
        NoteAdded = "note.added",
        TaskClaimed = "task.claimed",
        TaskReleased = "task.released",
        TaskDependenciesChanged = "task.dependencies_changed",
        AgentStale = "agent.stale",
        AgentResumed = "agent.resumed",
        AgentRemoved = "agent.removed",
        AgentRestored = "agent.restored",
        AgentRoleChanged = "agent.role_changed",
        AgentDescriptionChanged = "agent.description_changed",
        AgentPaused = "agent.paused",
        AgentUnpaused = "agent.unpaused",
        AgentStopRequested = "agent.stop_requested",
        AgentStopCancelled = "agent.stop_cancelled",
        AgentStopAcknowledged = "agent.stop_acknowledged",
        TaskOrphaned = "task.orphaned",
        QuestionAsked = "question.asked",
        QuestionAnswered = "question.answered",
        QuestionCancelled = "question.cancelled",
        MessagePosted = "message.posted",
        TaskHandoff = "task.handoff",
        LinksChanged = "links.changed",
        ProjectNotesUpdated = "project.notes_updated",
        TemplateCreated = "template.created",
        TemplateUpdated = "template.updated",
        TemplateDeleted = "template.deleted",
        MilestoneCreated = "milestone.created",
        MilestoneUpdated = "milestone.updated",
        MilestoneDeleted = "milestone.deleted",
        TaskArchived = "task.archived",
        TaskUnarchived = "task.unarchived",
        WebhookCreated = "webhook.created",
        WebhookUpdated = "webhook.updated",
        WebhookDeleted = "webhook.deleted",
        WebhookDisabled = "webhook.disabled",
        TaskLinked = "task.linked",
        TaskUnlinked = "task.unlinked",
        TaskRestored = "task.restored",
        SubtaskRestored = "subtask.restored",
        TrashPurged = "trash.purged",
        DocumentAttached = "document.attached",
        DocumentDeleted = "document.deleted",
        ScheduleCreated = "schedule.created",
        ScheduleUpdated = "schedule.updated",
        ScheduleDeleted = "schedule.deleted",
        ScheduleDisabled = "schedule.disabled",
        DigestDisabled = "digest.disabled",
        ReviewRun = "review.run",
        ReviewDisabled = "review.disabled",
        DecisionProposed = "decision.proposed",
        DecisionAccepted = "decision.accepted",
        DecisionRejected = "decision.rejected",
        DecisionSuperseded = "decision.superseded",
        DecisionUpdated = "decision.updated",
        DecisionVoted = "decision.voted",
        LeaseAcquired = "lease.acquired",
        LeaseReleased = "lease.released",
        LeaseQueued = "lease.queued",
        ReservationCreated = "reservation.created",
        ReservationReleased = "reservation.released",
        ProjectRestored = "project.restored",
        LabelCreated = "label.created",
        LabelUpdated = "label.updated",
        LabelDeleted = "label.deleted",
        AppTypeCreated = "app_type.created",
        AppTypeUpdated = "app_type.updated",
        AppTypeDeleted = "app_type.deleted",
        ViewCreated = "view.created",
        ViewUpdated = "view.updated",
        ViewDeleted = "view.deleted",
        TaskReturned = "task.returned",
        CriterionAdded = "criterion.added",
        CriterionUpdated = "criterion.updated",
        CriterionRemoved = "criterion.removed",
        FieldCreated = "field.created",
        FieldUpdated = "field.updated",
        FieldDeleted = "field.deleted",
        ProjectMemberAdded = "project.member_added",
        ProjectMemberRemoved = "project.member_removed",
        ProjectMemberRoleChanged = "project.member_role_changed",
        ProjectVisibilityChanged = "project.visibility_changed",
        TaskRelationsChanged = "task.relations_changed",
        SprintCreated = "sprint.created",
        SprintUpdated = "sprint.updated",
        SprintStarted = "sprint.started",
        SprintCompleted = "sprint.completed",
        SprintDeleted = "sprint.deleted",
        UserInvited = "user.invited",
        InviteAccepted = "invite.accepted",
        CommentAdded = "comment.added",
        CommentEdited = "comment.edited",
        CommentDeleted = "comment.deleted",
        CommentMentioned = "comment.mentioned",
        ReactionToggled = "reaction.toggled",
        PrMerged = "pr.merged",
        ProjectImported = "project.imported",
        TaskDueSoon = "task.due_soon",
        TaskOverdue = "task.overdue",
        BackupCompleted = "backup.completed",
        BackupFailed = "backup.failed",
        WorkerStarted = "worker.started",
        WorkerStopped = "worker.stopped",
        WorkerPhase = "worker.phase",
        WorkerRunFinished = "worker.run_finished",
        TaskGateChecked = "task.gate_checked",
        TaskReviewRecorded = "task.review_recorded",
        PrLinked = "pr.linked",
        TaskCheckReported = "task.check_reported",
        TaskBudgetWarned = "task.budget_warned",
        TaskAutoResumed = "task.auto_resumed",
        TaskAutoResumeGaveUp = "task.auto_resume_gave_up",
        TaskOverlapWarned = "task.overlap_warned",
        TaskPathsReserved = "task.paths_reserved",
        TaskPathsReleased = "task.paths_released",
        TaskPathConflict = "task.path_conflict",
    }
);

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rt<T: Serialize + for<'de> Deserialize<'de> + PartialEq + std::fmt::Debug>(v: Value) -> T {
        let t: T = serde_json::from_value(v.clone()).unwrap();
        assert_eq!(serde_json::to_value(&t).unwrap(), v);
        t
    }

    #[test]
    fn meta_health_round_trip() {
        let h: Health = rt(
            json!({"name":"awm","serverVersion":"1.2.3","protocolVersion":52,
            "features":{"ws":true,"agentAuth":"warn"},"embeddings":{"enabled":true,"ready":false},"status":"ok"}),
        );
        assert_eq!(h.protocol_version, AWM_PROTOCOL_VERSION);
        assert!(
            serde_json::from_value::<Health>(
                json!({"name":"x","serverVersion":"1","protocolVersion":1,"status":"ok"})
            )
            .is_err()
        );
    }

    #[test]
    fn estimate_and_enums() {
        let a: Estimate = rt(json!("XL"));
        assert_eq!(a, Estimate::Size(EstimateSize::Xl));
        let b: Estimate = rt(json!(90));
        assert!(b.validate().is_ok());
        assert!(Estimate::Minutes(0).validate().is_err());
        assert!(
            Estimate::Minutes(ESTIMATE_MAX_MINUTES + 1)
                .validate()
                .is_err()
        );
        assert_eq!(
            serde_json::to_value(Status::InReview).unwrap(),
            json!("in_review")
        );
        assert_eq!(STATUSES.len(), 5);
        assert_eq!(ACTIVITY_TYPES.len(), 127);
        assert_eq!(
            serde_json::to_value(ActivityType::TaskDueSoon).unwrap(),
            json!("task.due_soon")
        );
        assert!(TaskPageSort::Field("field:abc".into()).validate().is_ok());
        assert!(TaskPageSort::Field("nope".into()).validate().is_err());
    }

    #[test]
    fn commit_and_links_limits() {
        let ok = CommitMetaInput {
            sha: "abc1234".into(),
            subject: Some("x".into()),
            author: None,
            committed_at: Some("2026-01-02T03:04:05+01:00".into()),
        };
        assert!(validate_commit_meta_input(&ok).is_ok());
        let bad = CommitMetaInput {
            sha: "xyz".into(),
            ..ok.clone()
        };
        assert_eq!(
            validate_commit_meta_input(&bad).unwrap_err(),
            "commit must be a 7-40 char hex SHA"
        );
        let long = CommitMetaInput {
            subject: Some("x".repeat(301)),
            ..ok
        };
        assert!(
            validate_commit_meta_input(&long)
                .unwrap_err()
                .starts_with("Too big")
        );
        assert!(validate_pr_url("https://github.com/a/b/pull/1").is_ok());
        assert!(validate_pr_url("ftp://x").is_err());
        assert!(validate_github_repo("owner/repo").is_ok());
        assert!(validate_github_repo("owner/..").is_err());
    }

    #[test]
    fn dod_and_agent_settings() {
        assert!(validate_dod_texts(&["a".into(), "b".into()]).is_ok());
        assert!(validate_dod_texts(&["a".into(), "A".into()]).is_err());
        assert!(
            validate_agent_cleanup_patch(&AgentCleanupPatchInput {
                idle_minutes: Some(0),
                ..Default::default()
            })
            .is_err()
        );
        let p: UpdateAutoResumeInput = rt(json!({"delayMin": 5}));
        assert!(validate_update_auto_resume_input(&p).is_ok());
        assert!(
            validate_update_auto_resume_input(&UpdateAutoResumeInput {
                max_attempts: Some(11),
                ..Default::default()
            })
            .is_err()
        );
        assert_eq!(DEFAULT_AUTO_RESUME.delay_min, 30);
    }

    #[test]
    fn gates_patch_null_vs_missing() {
        let p: ProjectGatesPatchInput = rt(json!({"baseBranch": null, "maxLines": 10}));
        assert_eq!(p.base_branch, Some(None));
        assert_eq!(p.max_lines, Some(Some(10)));
        assert_eq!(p.max_files, None);
        assert!(validate_project_gates_patch(&p).is_ok());
        let bad: ProjectGatesPatchInput =
            serde_json::from_value(json!({"commandTimeoutSec": 5})).unwrap();
        assert_eq!(
            validate_project_gates_patch(&bad).unwrap_err(),
            "Too small: expected number to be >=10"
        );
        assert!(validate_project_gates(&default_project_gates()).is_ok());
        assert_eq!(default_review_gate().steps, vec![GateStep::PrMerge]);
    }

    #[test]
    fn gate_check_input() {
        let sha = "a".repeat(40);
        let v: RecordGateCheckInput = rt(
            json!({"step":"push","sha":sha,"base":"origin/main","dirty":false,"mode":"warn",
            "results":[{"gate":"size","status":"pass","detail":"ok"}],"outputs":{"build":"tail"}}),
        );
        assert!(validate_record_gate_check_input(&v).is_ok());
        let mut bad = v.clone();
        bad.results[0].gate = "Bad_Name".into();
        assert!(validate_record_gate_check_input(&bad).is_err());
        bad = v;
        bad.sha = "abc".into();
        assert!(validate_record_gate_check_input(&bad).is_err());
    }

    #[test]
    fn project_defaults() {
        let p: Project = serde_json::from_value(json!({"id":"p1","name":"P","rootPath":null,"rootPaths":[],"repoUrl":null,
            "githubRepo":null,"description":null,"definitionOfDone":[],"agentCleanup":{"enabled":true,"idleMinutes":10,"onTaskDone":true},
            "autoResume":{"enabled":false,"delayMin":30,"maxAttempts":2},"wipLimit":0,"reviewRequired":false,
            "gates": default_project_gates(),"visibility":"open","createdAt":"t","updatedAt":"t"})).unwrap();
        assert!(!p.require_criteria);
        assert!(p.pr_key_match);
        assert_eq!(p.pr_merge_action, PrMergeAction::None);
        assert_eq!(validate_project_key(" awm ").unwrap(), "AWM");
        assert!(validate_project_key("1a").is_err());
    }

    #[test]
    fn agent_requests() {
        let ok: UpdateAgentInput = rt(json!({"role": null, "reason": "x"}));
        assert!(validate_update_agent_input(&ok).is_ok());
        assert_eq!(
            validate_update_agent_input(&UpdateAgentInput::default()).unwrap_err(),
            "At least one of role, description or paused is required"
        );
        assert!(validate_agent_description("One. Two. Three.").is_err());
        assert!(validate_agent_description("Fixing the board.").is_ok());
        let e: Effort =
            rt(json!({"seconds": 5, "inputTokens": 1, "measuredAt": "t", "agentId": null}));
        assert!(validate_effort_input(&e.input).is_ok());
        assert!(
            validate_effort_input(&EffortInput {
                seconds: 30 * 24 * 3600 + 1,
                ..e.input
            })
            .is_err()
        );
    }

    #[test]
    fn criteria_inputs() {
        assert!(validate_add_criteria_input(&AddCriteriaInput { texts: vec![] }).is_err());
        assert!(
            validate_add_criteria_input(&AddCriteriaInput {
                texts: vec!["ok".into()]
            })
            .is_ok()
        );
        assert!(
            validate_add_criteria_input(&AddCriteriaInput {
                texts: vec!["x".repeat(501)]
            })
            .is_err()
        );
        assert!(validate_update_criterion_input(&UpdateCriterionInput::default()).is_err());
        let m: MoveCriterionInput = rt(json!({"beforeId": null}));
        assert_eq!(m.before_id, Some(None));
    }

    #[test]
    fn labels_fields_views() {
        assert!(validate_new_label_name("None").is_err());
        assert!(
            validate_create_label_input(&CreateLabelInput {
                name: "bug".into(),
                color: Some(LabelColor::Red)
            })
            .is_ok()
        );
        let f: CreateFieldInput =
            rt(json!({"name":"Kind","type":"choice","options":[{"name":"a"},{"name":"A"}]}));
        assert_eq!(
            validate_create_field_input(&f).unwrap_err(),
            "option names must be unique (any case)"
        );
        let plain: CreateFieldInput = rt(json!({"name":"Note","type":"text"}));
        assert!(validate_create_field_input(&plain).is_ok());
        assert!(serde_json::from_value::<UpdateFieldInput>(json!({"type":"text"})).is_err());
        assert_eq!(
            normalize_define_field_options(&["a".into(), "A".into(), "b".into()]),
            vec!["a", "b"]
        );
        let v: CreateViewInput = rt(json!({"name":"v","tab":"board","query":{"status":"todo"}}));
        assert!(validate_create_view_input(&v).is_ok());
        let mut bad = v;
        bad.query.insert("bogus".into(), "x".into());
        assert!(validate_create_view_input(&bad).is_err());
        assert_eq!(
            serde_json::to_value(BoardGrouping::Field("field:x".into())).unwrap(),
            json!("field:x")
        );
        let sf: SetFieldValueInput = rt(json!({"taskId":"t","name":"Kind","value":null}));
        assert_eq!(sf.value, Value::Null);
        assert!(
            serde_json::from_value::<SetFieldValueInput>(json!({"taskId":"t","name":"Kind"}))
                .is_err()
        );
    }

    #[test]
    fn task_list_item_defaults() {
        let base = |extra: Value| {
            let mut v = json!({"id":"t","projectId":"p","title":"T","status":"todo","assignedAgentId":null,"position":1,
                "createdAt":"c","updatedAt":"u","dodCheck":null,"archivedAt":null,"externalRef":null,"deletedAt":null,
                "milestoneId":null,"priority":"p2","estimate":null,"gateCheck":null,"parentId":null,"dueDate":null,
                "sprintId":null,"hasNotes":false,"subtaskCounts":{"total":0,"todo":0,"in_progress":0,"done":0,"blocked":0},
                "blockedBy":[],"isReady":true,"orphaned":false,"openQuestions":0,"prCount":0,"labels":[],"actualMinutes":null,
                "criteriaCounts":{"total":0,"done":0},"childCounts":{"total":0,"done":0}});
            v.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            v
        };
        let t: TaskWithCounts =
            serde_json::from_value(base(json!({"description":null,"assignedAgent":null}))).unwrap();
        assert!(!t.has_handoff);
        assert_eq!(
            t.subtask_models,
            SubtaskModelCounts {
                opus: 0,
                sonnet: 0,
                haiku: 0,
                none: 0
            }
        );
        assert_eq!(t.pr_state, None);
        let c: TaskCard = serde_json::from_value(base(
            json!({"assignedAgent":{"id":"a","name":"n","lastSeenAt":"l","staleAt":null}}),
        ))
        .unwrap();
        assert_eq!(c.assigned_agent.unwrap().name, "n");
    }

    #[test]
    fn question_messages_notes() {
        let q: Question = serde_json::from_value(json!({"id":"q","projectId":"p","taskId":"t","subtaskId":null,"askedByAgentId":null,
            "askedByName":null,"question":"?","options":["a"],"status":"open","answer":null,"toUserId":null,"toUserName":null,
            "answeredByAgentId":null,"answeredByUserId":null,"answeredByUserName":null,"answeredAt":null,"createdAt":"c","updatedAt":"u"})).unwrap();
        assert_eq!(q.kind, None);
        assert_eq!(q.cancel_reason, None);
        assert_eq!(
            serde_json::to_value(ReactionEmoji::ThumbsUp).unwrap(),
            json!("👍")
        );
        let n = SetProjectNotesInput {
            text: "x".repeat(PROJECT_NOTES_MAX + 1),
            mode: Some(NotesMode::Append),
            base_version: None,
        };
        assert!(validate_set_project_notes_input(&n).is_err());
        assert!(
            validate_set_project_notes_input(&SetProjectNotesInput {
                text: "ok".into(),
                mode: None,
                base_version: Some(-1)
            })
            .is_err()
        );
    }
}
