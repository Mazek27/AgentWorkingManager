//! Port of `services/tips.ts`: the daily Features tips. `collect` aggregates reported checks, flaky retries, handoff
//! retros and the warning activity (overlaps, path conflicts, budget, auto-resume) of a window into ranked sections;
//! `generate` stores one report per project (None = all projects) and day, replacing a rerun of the same day. SQL lives
//! in `awm_db::repo::tips`; the Markdown is `tips_markdown`.

use super::container::{Service, Services};
use super::context::ServiceContext;
use super::tips_markdown::{flat, is_js_space, render_tips_markdown};
use crate::errors::AwmError;
use crate::services::changelog_markdown::to_fixed;
use crate::util::{new_id, now};
use awm_db::repo::projects as projects_repo;
use awm_db::repo::tips as repo;
use awm_db::rows::TipsReportsRow;
use awm_db::sqlx::{Connection, SqliteConnection};
use awm_shared::model_b::{
    CheckFailure, RetriedPass, TipsItem, TipsReport, TipsReportData, TipsSection, TipsSectionId,
    TipsTotals,
};
use awm_shared::model_d::{BOARD_EVENT_PROJECT_ID, ServerEvent, ServerEventType};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde_json::{Map, Value};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// Items per section at most (the most significant first).
pub const TIPS_SECTION_MAX: usize = 10;
/// The report window `generate` covers: the 24 h ending at `now`.
pub const TIPS_WINDOW_MS: i64 = 86_400_000;
/// `list` default / max number of reports (one per day).
pub const TIPS_LIST_DEFAULT_DAYS: i64 = 14;
pub const TIPS_LIST_MAX_DAYS: i64 = 90;
/// Default window of the friction view (days).
pub const FRICTION_DEFAULT_DAYS: i64 = 30;

type Clock = Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>;

/// Settings of the service (`Services::with_config`).
#[derive(Clone, Default)]
pub struct TipsConfig {
    /// Clock (default now); injectable for tests.
    pub clock: Option<Clock>,
}

fn section_title(id: TipsSectionId) -> &'static str {
    match id {
        TipsSectionId::Friction => "Recurring friction",
        TipsSectionId::Checks => "Failing checks",
        TipsSectionId::Flaky => "Flaky tests",
        TipsSectionId::Budget => "Tasks over budget",
        TipsSectionId::Overlaps => "Repeated file overlaps",
        TipsSectionId::PathConflicts => "Path conflicts",
        TipsSectionId::AutoResume => "Auto-resumed tasks",
    }
}

/// Friction grouping key: case-folded, whitespace collapsed, trailing punctuation dropped.
pub fn normalize_friction(text: &str) -> String {
    flat(&text.to_lowercase())
        .trim_end_matches(|c: char| is_js_space(c) || ".,;:!".contains(c))
        .to_string()
}

/// Words of 3+ characters, for comparing two friction lines.
fn words(text: &str) -> HashSet<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.chars().count() >= 3)
        .map(String::from)
        .collect()
}

/// Same line after normalisation, or at least half of their words (Jaccard) shared.
fn similar(a: &(String, HashSet<String>), b: &(String, HashSet<String>)) -> bool {
    let shared = a.1.intersection(&b.1).count();
    a.0 == b.0 || (shared > 0 && shared * 2 >= a.1.len() + b.1.len() - shared)
}

/// Groups the retro lines of the handoff rows (newest first) by similarity, most handoffs first. `label` is the newest
/// wording of the group, `detail` up to three other wordings.
fn group_friction(rows: &[repo::ActRow]) -> Vec<TipsItem> {
    struct Line {
        key: (String, HashSet<String>),
        label: String,
        others: Vec<String>,
        handoffs: Vec<usize>,
        task_ids: Vec<String>,
    }
    let mut groups: Vec<Line> = Vec::new();
    for (n, r) in rows
        .iter()
        .enumerate()
        .filter(|(_, r)| r.2 == "task.handoff")
    {
        let payload: Value = serde_json::from_str(&r.3).unwrap_or_default();
        for text in strings_of(payload.get("retro").and_then(|r| r.get("friction"))) {
            let key = (normalize_friction(&text), words(&text));
            if key.0.is_empty() {
                continue;
            }
            let text = flat(&text);
            // shortcut: greedy match against each group's first line, O(lines x groups); index by word if a window
            // ever holds thousands of lines.
            let i = match groups.iter().position(|g| similar(&g.key, &key)) {
                Some(i) => i,
                None => {
                    groups.push(Line {
                        key,
                        label: text.clone(),
                        others: Vec::new(),
                        handoffs: Vec::new(),
                        task_ids: Vec::new(),
                    });
                    groups.len() - 1
                }
            };
            let g = &mut groups[i];
            if text != g.label {
                add(&mut g.others, &text);
            }
            if !g.handoffs.contains(&n) {
                g.handoffs.push(n);
            }
            if let Some(t) = r.1.as_deref().filter(|t| !t.is_empty()) {
                add(&mut g.task_ids, t);
            }
        }
    }
    // Stable: equal counts keep the newest first.
    groups.sort_by_key(|g| std::cmp::Reverse(g.handoffs.len()));
    groups
        .into_iter()
        .map(|g| TipsItem {
            label: g.label,
            count: g.handoffs.len() as i64,
            detail: (!g.others.is_empty())
                .then(|| g.others.into_iter().take(3).collect::<Vec<_>>().join("; ")),
            task_ids: (!g.task_ids.is_empty()).then_some(g.task_ids),
            project_id: None,
        })
        .collect()
}

fn is_day(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b.iter().enumerate().all(|(i, c)| {
            if i == 4 || i == 7 {
                *c == b'-'
            } else {
                c.is_ascii_digit()
            }
        })
}

fn str_of(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).filter(|s| !s.is_empty())
}
fn num_of(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64).filter(|n| n.is_finite())
}
/// The non-blank strings of an array (anything else gives none).
fn strings_of(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(Value::as_str)
            .filter(|s| !s.trim_matches(is_js_space).is_empty())
            .map(String::from)
            .collect(),
        _ => Vec::new(),
    }
}

/// JS `a.localeCompare(b)` for report labels. shortcut: ICU root order approximated (whitespace and punctuation <
/// digits < letters, letters case-insensitively, lower case first on a tie, accents by code point); exact for the ASCII
/// labels the report builds, upgrade with a collation crate if non-ASCII labels must sort like Node.
fn locale_compare(a: &str, b: &str) -> Ordering {
    fn primary(c: char) -> (u8, u32) {
        match c {
            _ if is_js_space(c) => (0, c as u32),
            '_' => (1, 0),
            '-' => (1, 1),
            '0'..='9' => (3, c as u32),
            _ if c.is_alphabetic() => (4, c.to_lowercase().next().map_or(c as u32, |l| l as u32)),
            _ => (2, c as u32),
        }
    }
    a.chars()
        .map(primary)
        .cmp(b.chars().map(primary))
        .then_with(|| {
            a.chars()
                .zip(b.chars())
                .find(|(x, y)| x != y)
                .map_or(Ordering::Equal, |(x, y)| {
                    y.is_lowercase().cmp(&x.is_lowercase())
                })
        })
}

fn add(list: &mut Vec<String>, id: &str) {
    if !list.iter().any(|x| x == id) {
        list.push(id.to_string());
    }
}

/// A group of occurrences that becomes one `TipsItem`.
#[derive(Default)]
struct Group {
    label: String,
    count: i64,
    /// Secondary rank (higher first) after `count`.
    weight: f64,
    task_ids: Vec<String>,
    project_ids: Vec<String>,
    detail: Option<String>,
    /// Checks: failing test names with their counts, first seen first.
    failures: Vec<(String, i64)>,
    /// Overlaps / path conflicts: the files named, first seen first.
    files: Vec<String>,
    /// Overlaps: warning rows of the pair (one per side).
    rows: i64,
    gave_up: bool,
    /// Flaky: `(project, file, name)`.
    test: (String, String, String),
}

/// Groups in first-seen order (a JS `Map`), found by key.
#[derive(Default)]
struct Groups {
    index: HashMap<String, usize>,
    list: Vec<Group>,
}

impl Groups {
    fn group(&mut self, key: &str, label: String) -> &mut Group {
        let i = *self.index.entry(key.to_string()).or_insert_with(|| {
            self.list.push(Group {
                label,
                ..Group::default()
            });
            self.list.len() - 1
        });
        &mut self.list[i]
    }

    fn len(&self) -> usize {
        self.list.len()
    }
}

#[derive(Clone, Copy, PartialEq)]
enum By {
    Count,
    Weight,
}

/// Ranked, capped items: count desc, then weight desc (`By::Weight`: weight first, then count), then label (stable,
/// deterministic).
fn rank(groups: &Groups, global: bool, by: By) -> Vec<TipsItem> {
    let desc = |a: f64, b: f64| b.partial_cmp(&a).unwrap_or(Ordering::Equal);
    let mut sorted: Vec<&Group> = groups.list.iter().collect();
    sorted.sort_by(|a, b| {
        let (count, weight) = (
            desc(a.count as f64, b.count as f64),
            desc(a.weight, b.weight),
        );
        let primary = if by == By::Count {
            count.then(weight)
        } else {
            weight.then(count)
        };
        primary.then_with(|| locale_compare(&a.label, &b.label))
    });
    sorted
        .into_iter()
        .take(TIPS_SECTION_MAX)
        .map(|g| TipsItem {
            label: g.label.clone(),
            count: g.count,
            detail: g.detail.clone().filter(|d| !d.is_empty()),
            task_ids: (!g.task_ids.is_empty()).then(|| g.task_ids.clone()),
            // The all-projects report names the item's project when it comes from exactly one.
            project_id: (global && g.project_ids.len() == 1).then(|| g.project_ids[0].clone()),
        })
        .collect()
}

/// `files` as the detail of an overlap / path conflict: the first five and a count of the rest.
fn files_detail(files: &[String]) -> Option<String> {
    if files.is_empty() {
        return None;
    }
    let more = if files.len() > 5 {
        format!(" and {} more", files.len() - 5)
    } else {
        String::new()
    };
    Some(format!(
        "{}{more}",
        files.iter().take(5).cloned().collect::<Vec<_>>().join(", ")
    ))
}

fn iso(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn to_report(row: TipsReportsRow) -> Result<TipsReport, AwmError> {
    Ok(TipsReport {
        id: row.id,
        project_id: row.project_id,
        day: row.day,
        data: serde_json::from_str(&row.json)
            .map_err(|e| AwmError::Internal(format!("tips report {}: {e}", row.json.len())))?,
        markdown: row.markdown,
        created_at: row.created_at,
        updated_at: row.updated_at,
    })
}

#[derive(Clone)]
pub struct TipsService {
    ctx: ServiceContext,
    clock: Clock,
}

impl Service for TipsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            clock: svc
                .config::<TipsConfig>()
                .clock
                .clone()
                .unwrap_or_else(|| Arc::new(Utc::now)),
        }
    }
}

/// `projects.mustGet` on the caller's connection.
async fn must_get_project(
    conn: &mut SqliteConnection,
    id: &str,
) -> Result<awm_db::rows::ProjectsRow, AwmError> {
    projects_repo::get(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Project", id, None))
}

/// `collect` on `conn` (callers give it a transaction for a consistent snapshot).
async fn collect_in(
    conn: &mut SqliteConnection,
    project_id: Option<&str>,
    window_start: &str,
    window_end: &str,
) -> Result<TipsReportData, AwmError> {
    if let Some(p) = project_id {
        must_get_project(conn, p).await?;
    }
    if window_start > window_end {
        return Err(AwmError::InvalidInput(
            "windowStart must not be after windowEnd".into(),
        ));
    }
    let global = project_id.is_none();

    // --- checks + flaky retries (task_checks rows of the window)
    let check_rows = repo::check_rows(conn, project_id, window_start, window_end).await?;
    // --- activity of the window: handoffs (retros) and warnings
    let act_rows = repo::warning_rows(conn, project_id, window_start, window_end).await?;
    let payloads: Vec<Map<String, Value>> = act_rows
        .iter()
        .map(|r| match serde_json::from_str(&r.3) {
            Ok(Value::Object(m)) => m,
            _ => Map::new(),
        })
        .collect();

    let mut seen: Vec<String> = Vec::new();
    for r in &check_rows {
        add(&mut seen, &r.0);
    }
    for (r, p) in act_rows.iter().zip(&payloads) {
        if let Some(t) = r.1.as_deref().filter(|t| !t.is_empty()) {
            add(&mut seen, t);
        }
        if let Some(other) = str_of(p.get("otherTaskId")) {
            add(&mut seen, other);
        }
    }
    // Key + title of the tasks (deleted ones too: the report names what happened).
    let mut refs: HashMap<String, (Option<String>, String)> = HashMap::new();
    for (id, key, title, _) in repo::task_refs(
        conn,
        &serde_json::to_string(&seen).expect("a list of strings"),
    )
    .await?
    {
        refs.insert(id, (key, title));
    }
    let task_label = |id: &str| match refs.get(id) {
        None => id.to_string(),
        Some((Some(key), title)) if !key.is_empty() => format!("{key} {title}"),
        Some((_, title)) => title.clone(),
    };
    let task_key = |id: &str| match refs.get(id) {
        Some((Some(key), _)) => key.clone(),
        _ => id.to_string(),
    };

    let mut sections: Vec<TipsSection> = Vec::new();
    let mut push = |id: TipsSectionId, items: Vec<TipsItem>| {
        if !items.is_empty() {
            sections.push(TipsSection {
                id,
                title: section_title(id).to_string(),
                items,
            });
        }
    };

    // Friction: retro.friction strings of the window's handoffs, normalised and grouped, most frequent first.
    let mut friction = Groups::default();
    let mut retros = 0i64;
    for (r, p) in act_rows.iter().zip(&payloads) {
        if r.2 != "task.handoff" {
            continue;
        }
        let items = strings_of(p.get("retro").and_then(|r| r.get("friction")));
        if items.is_empty() {
            continue;
        }
        retros += 1;
        // One handoff counts each distinct friction point once.
        let mut keys: Vec<String> = Vec::new();
        for it in &items {
            add(&mut keys, &normalize_friction(it));
        }
        for key in keys {
            if key.is_empty() {
                continue;
            }
            let original = items
                .iter()
                .find(|f| normalize_friction(f) == key)
                .unwrap_or(&key);
            let g = friction.group(&key, flat(original));
            g.count += 1;
            if let Some(t) = r.1.as_deref().filter(|t| !t.is_empty()) {
                add(&mut g.task_ids, t);
            }
            add(&mut g.project_ids, &r.0);
        }
    }
    push(TipsSectionId::Friction, rank(&friction, global, By::Count));

    // Checks: failed runs grouped by (project in the global report,) kind; detail = failed/total + top failures.
    let mut checks = Groups::default();
    let mut check_failures = 0i64;
    let mut runs_by_kind: HashMap<String, i64> = HashMap::new();
    let parsed: Vec<(Vec<CheckFailure>, Vec<RetriedPass>)> = check_rows
        .iter()
        .map(|r| {
            (
                serde_json::from_str(&r.4).unwrap_or_default(),
                serde_json::from_str(&r.5).unwrap_or_default(),
            )
        })
        .collect();
    for (r, (failures, _)) in check_rows.iter().zip(&parsed) {
        let key = format!("{}\0{}", if global { r.1.as_str() } else { "" }, r.2);
        *runs_by_kind.entry(key.clone()).or_insert(0) += 1;
        if r.3 != "failed" {
            continue;
        }
        check_failures += 1;
        let g = checks.group(&key, format!("{} runs failed", r.2));
        g.count += 1;
        add(&mut g.task_ids, &r.0);
        add(&mut g.project_ids, &r.1);
        for f in failures {
            let name = match f.file.as_deref().filter(|x| !x.is_empty()) {
                Some(file) => format!("{file} > {}", f.name),
                None => f.name.clone(),
            };
            match g.failures.iter_mut().find(|(n, _)| *n == name) {
                Some((_, n)) => *n += 1,
                None => g.failures.push((name, 1)),
            }
        }
    }
    let keys: Vec<(String, usize)> = checks.index.iter().map(|(k, i)| (k.clone(), *i)).collect();
    for (key, i) in keys {
        let g = &mut checks.list[i];
        let total = runs_by_kind.get(&key).copied().unwrap_or(g.count);
        let mut by_name = g.failures.clone();
        by_name.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| locale_compare(&a.0, &b.0)));
        let top: Vec<String> = by_name
            .iter()
            .take(3)
            .map(|(name, n)| format!("{name} ({n})"))
            .collect();
        g.weight = total as f64;
        g.detail = Some(format!(
            "{} of {total} runs failed{}",
            g.count,
            if top.is_empty() {
                String::new()
            } else {
                format!("; most failing: {}", top.join(", "))
            }
        ));
    }
    push(TipsSectionId::Checks, rank(&checks, global, By::Count));

    // Flaky: tests that passed only on a retry in the window, most retried first; detail = all-time count.
    let mut flaky = Groups::default();
    for (r, (_, retried)) in check_rows.iter().zip(&parsed) {
        let mut seen_here: Vec<(&str, &str)> = Vec::new();
        for p in retried {
            if seen_here.contains(&(p.file.as_str(), p.name.as_str())) {
                continue;
            }
            seen_here.push((&p.file, &p.name));
            let key = format!("{}\0{}\0{}", r.1, p.file, p.name);
            let g = flaky.group(&key, format!("{} > {}", p.file, p.name));
            g.count += 1;
            add(&mut g.task_ids, &r.0);
            add(&mut g.project_ids, &r.1);
            g.test = (r.1.clone(), p.file.clone(), p.name.clone());
        }
    }
    for g in &mut flaky.list {
        if let Some(count) = repo::flaky_count(conn, &g.test.0, &g.test.1, &g.test.2).await? {
            g.weight = count as f64;
            g.detail = Some(format!(
                "{count} retried {} in total",
                if count == 1 { "pass" } else { "passes" }
            ));
        }
    }
    push(TipsSectionId::Flaky, rank(&flaky, global, By::Count));

    // Budget: tasks with a budget warning in the window, highest threshold reached first.
    let mut budget = Groups::default();
    // Overlaps: unordered task pairs, most warnings first (each warning writes one row per side).
    let mut overlaps = Groups::default();
    let mut path_conflicts = Groups::default();
    let mut auto_resume = Groups::default();
    let mut warnings = 0i64;
    for (r, p) in act_rows.iter().zip(&payloads) {
        let Some(task_id) = r.1.as_deref().filter(|t| !t.is_empty()) else {
            continue;
        };
        match r.2.as_str() {
            "task.budget_warned" => {
                warnings += 1;
                let g = budget.group(task_id, task_label(task_id));
                g.count += 1;
                add(&mut g.task_ids, task_id);
                add(&mut g.project_ids, &r.0);
                let pct = num_of(p.get("pct"))
                    .or_else(|| num_of(p.get("threshold")))
                    .unwrap_or(0.0);
                if pct >= g.weight {
                    g.weight = pct;
                    g.detail = Some(
                        match (num_of(p.get("spentUsd")), num_of(p.get("budgetUsd"))) {
                            (Some(spent), Some(limit)) => format!(
                                "{pct}% of ${} used (${} spent)",
                                to_fixed(limit, 2),
                                to_fixed(spent, 2)
                            ),
                            _ => format!("{pct}% of the budget used"),
                        },
                    );
                }
            }
            "task.overlap_warned" => {
                let Some(other) = str_of(p.get("otherTaskId")) else {
                    continue;
                };
                let (a, b) = if task_id <= other {
                    (task_id, other)
                } else {
                    (other, task_id)
                };
                let g = overlaps.group(
                    &format!("{a}\0{b}"),
                    format!("{} ↔ {}", task_key(a), task_key(b)),
                );
                // One warning writes a row on each side: count the rows of the pair's first task.
                g.rows += 1;
                if task_id == a {
                    g.count += 1;
                }
                add(&mut g.task_ids, a);
                add(&mut g.task_ids, b);
                add(&mut g.project_ids, &r.0);
                for f in strings_of(p.get("files")) {
                    add(&mut g.files, &f);
                }
            }
            "task.path_conflict" => {
                warnings += 1;
                let g = path_conflicts.group(task_id, task_label(task_id));
                g.count += 1;
                add(&mut g.task_ids, task_id);
                if let Some(other) = str_of(p.get("otherTaskId")) {
                    add(&mut g.task_ids, other);
                }
                add(&mut g.project_ids, &r.0);
                let single = Value::Array(
                    [p.get("path"), p.get("file")]
                        .into_iter()
                        .flatten()
                        .cloned()
                        .collect(),
                );
                for f in strings_of(p.get("files"))
                    .into_iter()
                    .chain(strings_of(p.get("paths")))
                    .chain(strings_of(Some(&single)))
                {
                    add(&mut g.files, &f);
                }
            }
            "task.auto_resumed" | "task.auto_resume_gave_up" => {
                warnings += 1;
                let g = auto_resume.group(task_id, task_label(task_id));
                g.count += 1;
                add(&mut g.task_ids, task_id);
                add(&mut g.project_ids, &r.0);
                if r.2 == "task.auto_resume_gave_up" {
                    g.weight = 1.0;
                    g.gave_up = true;
                }
            }
            _ => {}
        }
    }
    for g in &mut overlaps.list {
        // A side whose sorted-first row is missing (e.g. the other task is in a project out of scope) still counts.
        g.count = g.count.max((g.rows + 1) / 2);
        warnings += g.count;
        g.detail = files_detail(&g.files);
    }
    for g in &mut path_conflicts.list {
        g.detail = files_detail(&g.files);
    }
    for g in &mut auto_resume.list {
        g.detail = Some(
            if g.gave_up {
                "gave up: the task stays orphaned"
            } else {
                "resumed by a worker"
            }
            .into(),
        );
    }
    // Budget ranks by the share used; auto-resume puts the tasks it gave up on first.
    push(TipsSectionId::Budget, rank(&budget, global, By::Weight));
    push(TipsSectionId::Overlaps, rank(&overlaps, global, By::Count));
    push(
        TipsSectionId::PathConflicts,
        rank(&path_conflicts, global, By::Count),
    );
    push(
        TipsSectionId::AutoResume,
        rank(&auto_resume, global, By::Weight),
    );

    Ok(TipsReportData {
        window_start: window_start.to_string(),
        window_end: window_end.to_string(),
        totals: TipsTotals {
            checks: check_rows.len() as i64,
            check_failures,
            flaky_tests: flaky.len() as i64,
            retros,
            warnings,
        },
        sections,
    })
}

impl TipsService {
    /// Aggregates the window `[window_start, window_end)` (ISO strings) of the project (None = all projects) in one
    /// read transaction.
    pub async fn collect(
        &self,
        project_id: Option<&str>,
        window_start: &str,
        window_end: &str,
    ) -> Result<TipsReportData, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let mut tx = c.begin().await?;
        let data = collect_in(&mut tx, project_id, window_start, window_end).await?;
        tx.commit().await?;
        Ok(data)
    }

    /// The retro friction lines of the project's handoffs of the last `days` days, grouped by similarity.
    pub async fn friction(
        &self,
        project_id: &str,
        days: Option<i64>,
    ) -> Result<Vec<TipsItem>, AwmError> {
        let now_at = (self.clock)();
        let start = iso(now_at - Duration::days(days.unwrap_or(FRICTION_DEFAULT_DAYS)));
        let end = iso(now_at + Duration::milliseconds(1));
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_project(&mut c, project_id).await?;
        let mut rows = repo::warning_rows(&mut c, Some(project_id), &start, &end).await?;
        rows.reverse();
        Ok(group_friction(&rows))
    }

    /// Whether the window has anything to report for the project (None = any project): any activity row in
    /// `[window_start, window_end)` (reported checks, handoffs and warnings all write one).
    pub async fn has_activity(
        &self,
        project_id: Option<&str>,
        window_start: &str,
        window_end: &str,
    ) -> Result<bool, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(repo::has_activity(&mut c, project_id, window_start, window_end).await?)
    }

    /// Ids of the projects with any activity row in `[window_start, window_end)` (the projects the daily job reports
    /// on), sorted by id.
    pub async fn active_project_ids(
        &self,
        window_start: &str,
        window_end: &str,
    ) -> Result<Vec<String>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(
            repo::active_project_ids(&mut c, window_start, window_end, BOARD_EVENT_PROJECT_ID)
                .await?,
        )
    }

    /// Builds the report of the 24 h ending at `now` (default: the clock) and stores it as the project's (None = all
    /// projects) report of `day` (`YYYY-MM-DD`, computed by the caller in the project's timezone). A rerun of the same
    /// day replaces data and Markdown, keeps id and createdAt and bumps updatedAt. Emits `tips.changed`
    /// `{projectId | BOARD_EVENT_PROJECT_ID, day}`.
    pub async fn generate(
        &self,
        project_id: Option<&str>,
        day: &str,
        now_at: Option<DateTime<Utc>>,
    ) -> Result<TipsReport, AwmError> {
        if !is_day(day) {
            return Err(AwmError::InvalidInput(format!(
                "day must be YYYY-MM-DD: {day}"
            )));
        }
        let end = now_at.unwrap_or_else(|| (self.clock)());
        let window_end = iso(end);
        let window_start = iso(end - Duration::milliseconds(TIPS_WINDOW_MS));
        let (project_id, day) = (project_id.map(String::from), day.to_string());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let pid = project_id.as_deref();
                    let data = collect_in(tx.conn(), pid, &window_start, &window_end).await?;
                    let title = match pid {
                        None => format!("Tips for {day}: all projects"),
                        Some(p) => format!(
                            "Tips for {day}: {}",
                            must_get_project(tx.conn(), p).await?.name
                        ),
                    };
                    let markdown = render_tips_markdown(&data, &title);
                    let json = serde_json::to_string(&data).expect("serializable report");
                    let existing = repo::find_report(tx.conn(), pid, &day).await?;
                    let mut ts = now();
                    let row = match existing {
                        Some(mut row) => {
                            // A rerun always moves updatedAt forward, even within the same millisecond.
                            if ts <= row.updated_at
                                && let Ok(at) = DateTime::parse_from_rfc3339(&row.updated_at)
                            {
                                ts = iso(at.with_timezone(&Utc) + Duration::milliseconds(1));
                            }
                            repo::update_report(tx.conn(), &row.id, &json, &markdown, &ts).await?;
                            row.json = json;
                            row.markdown = markdown;
                            row.updated_at = ts;
                            row
                        }
                        None => {
                            let row = TipsReportsRow {
                                id: new_id(),
                                project_id: project_id.clone(),
                                day: day.clone(),
                                json,
                                markdown,
                                created_at: ts.clone(),
                                updated_at: ts,
                            };
                            repo::insert_report(tx.conn(), &row).await?;
                            row
                        }
                    };
                    tx.emit(ServerEvent {
                        day: Some(day.clone()),
                        ..ServerEvent::new(
                            ServerEventType::TipsChanged,
                            project_id.as_deref().unwrap_or(BOARD_EVENT_PROJECT_ID),
                        )
                    });
                    to_report(row)
                })
            })
            .await
    }

    /// The project's (None = all projects) reports, newest day first; `days` reports at most (default 14, max 90).
    pub async fn list(
        &self,
        project_id: Option<&str>,
        days: Option<i64>,
    ) -> Result<Vec<TipsReport>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        if let Some(p) = project_id {
            must_get_project(&mut c, p).await?;
        }
        let limit = days
            .unwrap_or(TIPS_LIST_DEFAULT_DAYS)
            .clamp(1, TIPS_LIST_MAX_DAYS);
        repo::list_reports(&mut c, project_id, limit)
            .await?
            .into_iter()
            .map(to_report)
            .collect()
    }

    /// The newest report of the project (None = all projects); None when none was generated yet.
    pub async fn latest(&self, project_id: Option<&str>) -> Result<Option<TipsReport>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        if let Some(p) = project_id {
            must_get_project(&mut c, p).await?;
        }
        repo::list_reports(&mut c, project_id, 1)
            .await?
            .into_iter()
            .next()
            .map(to_report)
            .transpose()
    }
}

#[cfg(test)]
mod tests;
