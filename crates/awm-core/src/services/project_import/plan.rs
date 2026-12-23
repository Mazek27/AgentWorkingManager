//! Phase 1b of the import (`prepare` of `project-import.ts`): the rules every source shares (caps, truncation,
//! duplicate titles, refs, labels / milestones / fields / sprints / app types to create) applied to an
//! [`ImportDraft`], plus the row errors. Pure apart from reading the target project's current titles, labels,
//! milestones, sprints, app types, fields and agents.

use super::draft::{DraftTask, ImportDraft, RelationKind};
use super::value_maps::{Parsed, parse_bool, parse_timestamp};
use crate::errors::AwmError;
use crate::services::agents::AgentsService;
use crate::services::context::ServiceContext;
use crate::services::csv::split_list;
use crate::services::labels::{first_unused_color, parse_color};
use crate::services::task_fields::{By, format_field_value, parse_field_value};
use awm_db::repo::project_import as repo;
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::{
    CRITERION_TEXT_MAX, CreateFieldInput, CustomField, FIELD_TYPES, FieldDef, FieldOption,
    FieldType, FieldValue, LINK_LIMITS, LabelColor, MAX_APP_TYPES_PER_PROJECT,
    MAX_CRITERIA_PER_TASK, MAX_DEPENDENCIES, MAX_FIELD_OPTIONS, MAX_FIELDS_PER_PROJECT,
    MAX_LABELS_PER_TASK, NewFieldOption, ParseFieldValueResult, Status, validate_app_type_name,
    validate_commit_sha, validate_field_name, validate_field_option_name, validate_pr_url,
};
use awm_shared::model_b::{
    COMMENT_BODY_MAX, DOCUMENT_MAX_BYTES, MAX_SPRINTS_PER_PROJECT, validate_document_name,
    validate_milestone_due_date, validate_sprint_date, validate_sprint_name,
};
use awm_shared::model_d::{IMPORT_MAX_TASKS, ImportIssue, ImportRequest};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// Limits of one imported task (plan 3.2); over them the value is cut with a warning.
pub struct ImportLimits {
    pub title: usize,
    pub description: usize,
    pub notes: usize,
    pub subtasks: usize,
    pub subtask_title: usize,
    pub note_entry: usize,
    pub summary_text: usize,
    pub label_name: usize,
    pub milestone_name: usize,
    pub milestone_description: usize,
}
pub const IMPORT_LIMITS: ImportLimits = ImportLimits {
    title: 300,
    description: 10_000,
    notes: 20_000,
    subtasks: 100,
    subtask_title: 300,
    note_entry: 20_000,
    summary_text: 2_000,
    label_name: 40,
    milestone_name: 80,
    milestone_description: 2_000,
};

// ---------------------------------------------------------------------------
// JS string helpers (`length`, `slice`, `trim`, `toLowerCase`)
// ---------------------------------------------------------------------------

pub(super) fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// JS `String.length`.
pub(super) fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// JS `s.length > max ? s.slice(0, max) : s` (a surrogate pair is never split: Rust strings hold no lone ones).
pub(super) fn cut(s: &str, max: usize) -> String {
    if js_len(s) <= max {
        return s.to_string();
    }
    let mut units = 0;
    let mut out = String::new();
    for c in s.chars() {
        units += c.len_utf16();
        if units > max {
            break;
        }
        out.push(c);
    }
    out
}

fn lower(s: &str) -> String {
    js_trim(s).to_lowercase()
}

fn plural(n: usize, word: &str) -> String {
    format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

fn quoted_names(names: &[String]) -> String {
    names
        .iter()
        .map(|n| format!("\"{n}\""))
        .collect::<Vec<_>>()
        .join(", ")
}

/// A wire enum read from its string name (awm-core has no direct `serde` dependency, so no generic bound).
pub(super) trait Wire: Sized {
    fn from_wire(s: &str) -> Option<Self>;
}
macro_rules! wire {
    ($($t:ty),* $(,)?) => {$(
        impl Wire for $t {
            fn from_wire(s: &str) -> Option<Self> {
                serde_json::from_value(Value::String(s.to_string())).ok()
            }
        }
    )*};
}
wire!(
    awm_shared::model_a::Status,
    awm_shared::model_a::Priority,
    awm_shared::model_a::SubtaskStatus,
    awm_shared::model_a::SubtaskModel,
    awm_shared::model_a::EstimateSize,
    awm_shared::model_a::LabelColor,
    awm_shared::model_a::FieldType,
    awm_shared::model_d::ExportScope,
);

pub(super) fn parse_enum<T: Wire>(s: &str) -> Option<T> {
    T::from_wire(s)
}

/// An insertion-ordered map (JS `Map`): re-setting a key keeps its first position.
#[derive(Debug, Clone)]
struct OMap<V> {
    keys: Vec<String>,
    map: HashMap<String, V>,
}

impl<V> OMap<V> {
    fn new() -> Self {
        Self {
            keys: Vec::new(),
            map: HashMap::new(),
        }
    }

    fn has(&self, k: &str) -> bool {
        self.map.contains_key(k)
    }

    fn set(&mut self, k: String, v: V) {
        if self.map.insert(k.clone(), v).is_none() {
            self.keys.push(k);
        }
    }

    fn iter(&self) -> impl Iterator<Item = (&String, &V)> {
        self.keys.iter().map(|k| (k, &self.map[k]))
    }

    fn len(&self) -> usize {
        self.keys.len()
    }
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

/// A draft task after `prepare`: values within the limits, `blocked_by` as batch keys.
#[derive(Debug, Clone)]
pub struct PlannedTask {
    pub key: String,
    pub task: DraftTask,
    pub blocked_by_keys: Vec<String>,
    /// Batch key of the parent task; None = none.
    pub parent_key: Option<String>,
    /// Custom field values by field name, option NAMES (checked against the field's type / options), in order.
    pub fields: Vec<(String, FieldValue)>,
    /// Canonical name of the sprint to plan it into (existing, or created by the import); None = backlog.
    pub sprint: Option<String>,
    /// `mapAssignees`: the project agent (by name) to assign; None = unassigned.
    pub agent_id: Option<String>,
}

/// A sprint to create from the file (always `planned`).
#[derive(Debug, Clone, PartialEq)]
pub struct PlannedSprint {
    pub name: String,
    pub goal: Option<String>,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
}

/// A custom field definition to create from the file.
#[derive(Debug, Clone)]
pub struct PlannedField {
    pub input: CreateFieldInput,
    /// Archive it after the tasks are written (an archived field accepts no values).
    pub archive: bool,
}

/// A relation edge between two planned tasks, by batch key.
#[derive(Debug, Clone)]
pub struct PlannedRelation {
    pub from: String,
    pub to: String,
    pub kind: RelationKind,
}

#[derive(Debug, Clone)]
pub struct NewLabel {
    pub name: String,
    pub color: LabelColor,
}

#[derive(Debug, Clone, Default)]
pub struct NewMilestone {
    pub name: String,
    pub description: Option<String>,
    pub due_date: Option<String>,
    pub app_type: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NewAppType {
    pub name: String,
    pub color: LabelColor,
}

#[derive(Debug, Clone)]
pub struct Plan {
    pub tasks: Vec<PlannedTask>,
    pub relations: Vec<PlannedRelation>,
    /// Label names to create (first-use order) with the colour to use.
    pub labels_new: Vec<NewLabel>,
    pub labels_existing: usize,
    pub milestones_new: Vec<NewMilestone>,
    /// App types to create (file order, then first use), before the milestones and tasks (CONTRACT "App types").
    pub app_types_new: Vec<NewAppType>,
    pub milestones_existing: usize,
    /// Fields to create (file order), before the tasks.
    pub fields_new: Vec<PlannedField>,
    /// Sprints to create (planned), before the tasks.
    pub sprints_new: Vec<PlannedSprint>,
    pub duplicate_titles: usize,
    pub skipped: usize,
    /// Tasks assigned to a project agent by name (`mapAssignees`).
    pub assignees_mapped: usize,
    pub warnings: Vec<ImportIssue>,
    pub errors: Vec<ImportIssue>,
}

type Warnings = Vec<ImportIssue>;

fn warn_at(w: &mut Warnings, row: i64, message: impl Into<String>) {
    w.push(ImportIssue {
        row: Some(row),
        message: message.into(),
    });
}

fn warn_plain(w: &mut Warnings, message: impl Into<String>) {
    w.push(ImportIssue {
        row: None,
        message: message.into(),
    });
}

/// `preserveTimestamps`: a file time as a stored ISO string, or None when it is not a date.
fn iso_time(raw: &str) -> Option<String> {
    match parse_timestamp(raw) {
        Parsed::Value(v) => Some(v),
        _ => None,
    }
}

/// Stored body of an imported comment: `**<author>, <YYYY-MM-DD>:**\n\n<body>` (UTC date). No author: `**<date>:**`;
/// no / invalid date: `**<author>:**`; neither: the body as is. Cut to COMMENT_BODY_MAX. The flag tells it was cut.
pub fn imported_comment_body(
    body: &str,
    author: Option<&str>,
    created_at: Option<&str>,
) -> (String, bool) {
    let date = created_at
        .filter(|c| !c.is_empty())
        .and_then(iso_time)
        .map(|iso| iso.chars().take(10).collect::<String>());
    let author = author.map(js_trim).filter(|a| !a.is_empty());
    let label = [author.map(str::to_string), date]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(", ");
    let full = if label.is_empty() {
        body.to_string()
    } else {
        format!("**{label}:**\n\n{body}")
    };
    (
        cut(&full, COMMENT_BODY_MAX),
        js_len(&full) > COMMENT_BODY_MAX,
    )
}

/// The reads `prepare` needs on the target project, loaded once.
struct Existing {
    titles: HashSet<String>,
    labels: Vec<(String, String)>,
    milestones: HashSet<String>,
    sprints: Vec<(String, String)>,
    app_types: Vec<(String, String)>,
    fields: Vec<CustomField>,
}

async fn load_existing(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> Result<Existing, AwmError> {
    let titles = repo::live_titles(conn, project_id)
        .await?
        .iter()
        .map(|t| lower(t))
        .collect();
    let labels = repo::labels(conn, project_id).await?;
    let milestones = repo::milestone_names(conn, project_id)
        .await?
        .iter()
        .map(|n| lower(n))
        .collect();
    let sprints = repo::sprints(conn, project_id).await?;
    let app_types = repo::app_types(conn, project_id).await?;
    let mut fields = Vec::new();
    for r in repo::fields(conn, project_id).await? {
        fields.push(CustomField {
            id: r.id,
            project_id: r.project_id,
            name: r.name,
            on_card: r.on_card,
            in_list: r.in_list,
            filterable: r.filterable,
            required: r.required,
            position: r.position,
            archived_at: r.archived_at,
            created_at: r.created_at,
            updated_at: r.updated_at,
            field_type: parse_enum(&r.r#type).ok_or_else(|| {
                AwmError::Internal(format!("bad field type in the database: {}", r.r#type))
            })?,
            options: serde_json::from_str(&r.options)
                .map_err(|e| AwmError::Internal(format!("bad field options: {e}")))?,
        });
    }
    Ok(Existing {
        titles,
        labels,
        milestones,
        sprints,
        app_types,
        fields,
    })
}

fn colors_of(rows: &[(String, String)]) -> Result<Vec<LabelColor>, AwmError> {
    rows.iter().map(|(_, c)| parse_color(c)).collect()
}

/// Phase 1b: the rules every source shares. InvalidInput for more than `IMPORT_MAX_TASKS` tasks; everything else
/// is a warning or a row error in the plan.
pub async fn prepare(
    ctx: &ServiceContext,
    agents: &AgentsService,
    project_id: &str,
    review_required: bool,
    draft: &ImportDraft,
    req: &ImportRequest,
) -> Result<Plan, AwmError> {
    let default_options = super::no_options();
    let options = req.options.as_ref().unwrap_or(&default_options);
    if draft.tasks.len() > IMPORT_MAX_TASKS {
        return Err(AwmError::InvalidInput(format!(
            "Too many rows (max {IMPORT_MAX_TASKS})"
        )));
    }
    let mut warnings: Warnings = draft.warnings.clone();
    let mut errors: Warnings = draft.errors.clone();

    if !draft.ignored_fields.is_empty() {
        warnings.insert(
            0,
            ImportIssue {
                row: None,
                message: format!(
                    "Ignored fields: {}",
                    draft
                        .ignored_fields
                        .iter()
                        .map(|(name, n)| format!("{name} ({})", plural(*n, "task")))
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            },
        );
    }

    let existing = {
        let mut conn = ctx.db.pool().acquire().await?;
        load_existing(&mut conn, project_id).await?
    };
    let mut duplicate_titles = 0;
    let mut skipped = draft.skipped;
    let mut review_mapped = 0;
    let mut archived_ignored = 0;
    let mut skipped_refs: HashSet<String> = HashSet::new();
    let mut kept: Vec<DraftTask> = Vec::new();

    for src in &draft.tasks {
        let mut t = src.clone();
        t.title = js_trim(&t.title).to_string();
        if t.title.is_empty() {
            skipped += 1;
            warn_at(&mut warnings, t.row, "Empty title, row skipped");
            if let Some(r) = &t.r#ref {
                skipped_refs.insert(r.clone());
            }
            continue;
        }
        if js_len(&t.title) > IMPORT_LIMITS.title {
            t.title = cut(&t.title, IMPORT_LIMITS.title);
            warn_at(
                &mut warnings,
                t.row,
                format!("Title cut to {} characters", IMPORT_LIMITS.title),
            );
        }
        if existing.titles.contains(&lower(&t.title)) {
            duplicate_titles += 1;
            if options.skip_duplicate_titles == Some(true) {
                skipped += 1;
                if let Some(r) = &t.r#ref {
                    skipped_refs.insert(r.clone());
                }
                continue;
            }
        }
        if let Some(d) = &t.description
            && js_len(d) > IMPORT_LIMITS.description
        {
            t.description = Some(cut(d, IMPORT_LIMITS.description));
            warn_at(
                &mut warnings,
                t.row,
                format!(
                    "Description cut to {} characters",
                    IMPORT_LIMITS.description
                ),
            );
        }
        if let Some(n) = &t.notes
            && js_len(n) > IMPORT_LIMITS.notes
        {
            t.notes = Some(cut(n, IMPORT_LIMITS.notes));
            warn_at(
                &mut warnings,
                t.row,
                format!("Notes cut to {} characters", IMPORT_LIMITS.notes),
            );
        }
        if t.status == Status::InReview && !review_required {
            t.status = Status::Done;
            review_mapped += 1;
        }
        if t.archived && t.status != Status::Done {
            t.archived = false;
            archived_ignored += 1;
        }
        t.labels = clean_labels(&t, &mut warnings);
        if let Some(m) = &t.milestone {
            let m = js_trim(m);
            t.milestone = if m.is_empty() {
                None
            } else {
                Some(cut(m, IMPORT_LIMITS.milestone_name))
            };
        }
        clean_subtasks(&mut t, &mut warnings);
        clean_criteria(&mut t, &mut warnings);
        clean_links(&mut t, &mut warnings);
        clean_documents(&mut t, &mut warnings);
        if let Some(s) = &t.summary {
            let changed = cut(js_trim(&s.changed), IMPORT_LIMITS.summary_text);
            t.summary = if changed.is_empty() {
                None
            } else {
                Some(super::draft::DraftSummary {
                    changed,
                    remaining: cut(js_trim(&s.remaining), IMPORT_LIMITS.summary_text),
                    lists: s.lists.clone(),
                })
            };
        }
        if options.preserve_timestamps == Some(true) {
            clean_timestamps(&mut t, &mut warnings);
        }
        kept.push(t);
    }
    if review_mapped > 0 {
        warn_plain(
            &mut warnings,
            format!(
                "{} in_review imported as done (the project has no review gate)",
                plural(review_mapped, "task")
            ),
        );
    }
    if archived_ignored > 0 {
        warn_plain(
            &mut warnings,
            format!(
                "{} marked archived but not done: imported unarchived",
                plural(archived_ignored, "task")
            ),
        );
    }

    // Refs -> batch keys; blockedBy checked against the refs of the file.
    let mut key_of_ref: HashMap<String, String> = HashMap::new();
    let mut planned: Vec<PlannedTask> = Vec::with_capacity(kept.len());
    for (i, task) in kept.into_iter().enumerate() {
        let key = format!("t{}", i + 1);
        if let Some(r) = &task.r#ref {
            if key_of_ref.contains_key(r) || skipped_refs.contains(r) {
                errors.push(ImportIssue {
                    row: Some(task.row),
                    message: format!("Duplicate ref \"{r}\""),
                });
            } else {
                key_of_ref.insert(r.clone(), key.clone());
            }
        }
        planned.push(PlannedTask {
            key,
            task,
            blocked_by_keys: vec![],
            parent_key: None,
            fields: vec![],
            sprint: None,
            agent_id: None,
        });
    }
    let assignees_mapped = if options.map_assignees == Some(true) {
        map_assignees(agents, project_id, &mut planned, &mut warnings).await?
    } else {
        0
    };
    for p in &mut planned {
        let mut keys: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        for r in &p.task.blocked_by {
            let r = js_trim(r);
            if r.is_empty() || !seen.insert(r.to_string()) {
                continue;
            }
            if p.task.r#ref.as_deref() == Some(r) {
                warn_at(
                    &mut warnings,
                    p.task.row,
                    "A task cannot depend on itself: dropped",
                );
                continue;
            }
            if skipped_refs.contains(r) {
                warn_at(
                    &mut warnings,
                    p.task.row,
                    format!("Blocked by \"{r}\", which is skipped: dropped"),
                );
                continue;
            }
            let Some(key) = key_of_ref.get(r) else {
                errors.push(ImportIssue {
                    row: Some(p.task.row),
                    message: format!("Unknown blocked_by ref \"{r}\""),
                });
                continue;
            };
            keys.push(key.clone());
        }
        if keys.len() > MAX_DEPENDENCIES {
            warn_at(
                &mut warnings,
                p.task.row,
                format!(
                    "Blocked by more than {MAX_DEPENDENCIES} tasks: only the first {MAX_DEPENDENCIES} kept"
                ),
            );
        }
        keys.truncate(MAX_DEPENDENCIES);
        p.blocked_by_keys = keys;
    }

    // Parents: `parentRef` -> batch key; a ref the file does not hold (or that was skipped) is dropped with a
    // warning. Cycles and the depth limit are the service's rules (409 / error of the dry run).
    for p in &mut planned {
        let Some(r) = p.task.parent_ref.as_deref().map(js_trim) else {
            continue;
        };
        if r.is_empty() {
            continue;
        }
        if p.task.r#ref.as_deref() == Some(r) {
            warn_at(
                &mut warnings,
                p.task.row,
                "A task cannot be its own parent: dropped",
            );
        } else if skipped_refs.contains(r) {
            warn_at(
                &mut warnings,
                p.task.row,
                format!("Parent \"{r}\" is skipped: dropped"),
            );
        } else {
            match key_of_ref.get(r) {
                None => warn_at(
                    &mut warnings,
                    p.task.row,
                    format!("Unknown parent ref \"{r}\": dropped"),
                ),
                Some(key) => p.parent_key = Some(key.clone()),
            }
        }
    }

    // Relations (awm-json): edges to unknown / skipped refs, self edges, repeated pairs and a second original are dropped.
    let mut relations: Vec<PlannedRelation> = Vec::new();
    let mut pairs: HashSet<String> = HashSet::new();
    let mut has_original: HashSet<String> = HashSet::new();
    let mut relations_dropped = 0;
    for r in &draft.relations {
        let from = key_of_ref.get(js_trim(&r.from));
        let to = key_of_ref.get(js_trim(&r.to));
        let (Some(from), Some(to)) = (from, to) else {
            relations_dropped += 1;
            continue;
        };
        if from == to {
            relations_dropped += 1;
            continue;
        }
        let pair = if from < to {
            format!("{from}|{to}")
        } else {
            format!("{to}|{from}")
        };
        if pairs.contains(&pair)
            || (r.kind == RelationKind::Duplicates && has_original.contains(from))
        {
            relations_dropped += 1;
            continue;
        }
        pairs.insert(pair);
        if r.kind == RelationKind::Duplicates {
            has_original.insert(from.clone());
        }
        relations.push(PlannedRelation {
            from: from.clone(),
            to: to.clone(),
            kind: r.kind,
        });
    }
    if relations_dropped > 0 {
        warn_plain(
            &mut warnings,
            format!(
                "{} dropped (unknown or skipped task, self or repeated pair, second original)",
                plural(relations_dropped, "relation")
            ),
        );
    }

    // Labels: existing (case-insensitive) or new (draft colour, else the next unused palette colour).
    let existing_label_names: HashSet<String> =
        existing.labels.iter().map(|(n, _)| lower(n)).collect();
    let mut draft_colors: HashMap<String, Option<LabelColor>> = HashMap::new();
    for l in &draft.labels {
        draft_colors.insert(lower(&l.name), l.color);
    }
    let mut used_labels: OMap<String> = OMap::new();
    for p in &planned {
        for name in &p.task.labels {
            if !used_labels.has(&lower(name)) {
                used_labels.set(lower(name), name.clone());
            }
        }
    }
    let mut labels_new: Vec<NewLabel> = Vec::new();
    let mut labels_existing = 0;
    let mut drop_labels: HashSet<String> = HashSet::new();
    let mut palette = colors_of(&existing.labels)?;
    for (key, name) in used_labels.iter() {
        if existing_label_names.contains(key) {
            labels_existing += 1;
        } else if options.create_labels == Some(false) {
            drop_labels.insert(key.clone());
            warn_plain(
                &mut warnings,
                format!(
                    "Label \"{name}\" does not exist in the project: dropped (creating labels is off)"
                ),
            );
        } else {
            let color = draft_colors
                .get(key)
                .copied()
                .flatten()
                .unwrap_or_else(|| first_unused_color(palette.clone()));
            palette.push(color);
            labels_new.push(NewLabel {
                name: name.clone(),
                color,
            });
        }
    }
    if !drop_labels.is_empty() {
        for p in &mut planned {
            p.task.labels.retain(|n| !drop_labels.contains(&lower(n)));
        }
    }

    // Milestones: same, with the file's description / due date for new ones.
    let mut draft_milestones: HashMap<String, &super::draft::DraftMilestone> = HashMap::new();
    for m in &draft.milestones {
        draft_milestones.insert(lower(&m.name), m);
    }
    let mut used_milestones: OMap<String> = OMap::new();
    for p in &planned {
        if let Some(m) = &p.task.milestone
            && !used_milestones.has(&lower(m))
        {
            used_milestones.set(lower(m), m.clone());
        }
    }
    let mut milestones_new: Vec<NewMilestone> = Vec::new();
    let mut milestones_existing = 0;
    let mut drop_milestones: HashSet<String> = HashSet::new();
    for (key, name) in used_milestones.iter() {
        if existing.milestones.contains(key) {
            milestones_existing += 1;
        } else if options.create_milestones == Some(false) {
            drop_milestones.insert(key.clone());
            warn_plain(
                &mut warnings,
                format!(
                    "Milestone \"{name}\" does not exist in the project: dropped (creating milestones is off)"
                ),
            );
        } else {
            let m = draft_milestones.get(key);
            let mut due_date = m.and_then(|m| m.due_date.clone()).filter(|d| !d.is_empty());
            if let Some(d) = &due_date
                && validate_milestone_due_date(d).is_err()
            {
                warn_plain(
                    &mut warnings,
                    format!("Milestone \"{name}\": due date \"{d}\" is not YYYY-MM-DD: dropped"),
                );
                due_date = None;
            }
            let description = m
                .and_then(|m| m.description.clone())
                .filter(|d| !d.is_empty())
                .map(|d| cut(&d, IMPORT_LIMITS.milestone_description));
            milestones_new.push(NewMilestone {
                name: name.clone(),
                description,
                due_date,
                app_type: m.and_then(|m| m.app_type.clone()).filter(|a| !a.is_empty()),
            });
        }
    }
    if !drop_milestones.is_empty() {
        for p in &mut planned {
            if let Some(m) = &p.task.milestone
                && drop_milestones.contains(&lower(m))
            {
                p.task.milestone = None;
            }
        }
    }

    let fields_new = plan_fields(&existing, draft, &mut planned, &mut warnings);
    let sprints_new = plan_sprints(&existing, draft, &mut planned, &mut warnings);
    let app_types_new = plan_app_types(
        &existing,
        draft,
        &mut planned,
        &mut milestones_new,
        &mut warnings,
    )?;

    Ok(Plan {
        tasks: planned,
        relations,
        labels_new,
        labels_existing,
        milestones_new,
        milestones_existing,
        fields_new,
        sprints_new,
        app_types_new,
        duplicate_titles,
        skipped,
        assignees_mapped,
        warnings,
        errors,
    })
}

/// App types (CONTRACT "App types"): the file's `appTypes` and every name a task or a new milestone uses, matched
/// case-insensitively against the project's; missing ones are planned (file colour, else the next unused one). A name
/// that is not valid or over MAX_APP_TYPES_PER_PROJECT is dropped from its tasks / milestones with a warning.
fn plan_app_types(
    existing: &Existing,
    draft: &ImportDraft,
    planned: &mut [PlannedTask],
    milestones_new: &mut [NewMilestone],
    warnings: &mut Warnings,
) -> Result<Vec<NewAppType>, AwmError> {
    let mut wanted: OMap<String> = OMap::new();
    let mut want = |name: Option<&str>| {
        if let Some(n) = name.filter(|n| !n.is_empty())
            && !wanted.has(&lower(n))
        {
            wanted.set(lower(n), js_trim(n).to_string());
        }
    };
    for t in draft.app_types.iter().flatten() {
        want(Some(&t.name));
    }
    for p in planned.iter() {
        want(p.task.app_type.as_deref());
    }
    for m in milestones_new.iter() {
        want(m.app_type.as_deref());
    }
    if wanted.len() == 0 {
        return Ok(vec![]);
    }
    let known: HashSet<String> = existing.app_types.iter().map(|(n, _)| lower(n)).collect();
    let mut file_colors: HashMap<String, Option<LabelColor>> = HashMap::new();
    for t in draft.app_types.iter().flatten() {
        file_colors.insert(lower(&t.name), t.color);
    }
    let mut palette = colors_of(&existing.app_types)?;
    let mut out: Vec<NewAppType> = Vec::new();
    let mut drop: HashSet<String> = HashSet::new();
    for (key, name) in wanted.iter() {
        if known.contains(key) {
            continue;
        }
        let ok = validate_app_type_name(name).is_ok() && key != "none";
        if !ok || existing.app_types.len() + out.len() >= MAX_APP_TYPES_PER_PROJECT {
            drop.insert(key.clone());
            warn_plain(
                warnings,
                format!("App type \"{name}\" cannot be created: dropped"),
            );
            continue;
        }
        let color = file_colors
            .get(key)
            .copied()
            .flatten()
            .unwrap_or_else(|| first_unused_color(palette.clone()));
        palette.push(color);
        out.push(NewAppType {
            name: name.clone(),
            color,
        });
    }
    if !drop.is_empty() {
        for p in planned.iter_mut() {
            if p.task
                .app_type
                .as_deref()
                .is_some_and(|a| !a.is_empty() && drop.contains(&lower(a)))
            {
                p.task.app_type = None;
            }
        }
        for m in milestones_new.iter_mut() {
            if m.app_type
                .as_deref()
                .is_some_and(|a| !a.is_empty() && drop.contains(&lower(a)))
            {
                m.app_type = None;
            }
        }
    }
    Ok(out)
}

/// Marker for a CSV boolean cell that is neither true nor false.
enum Typed {
    Invalid,
    Value(Value),
}

/// The raw value of a CSV cell in the shape `parse_field_value` expects for `field_type` (multi-choice cells are
/// lists, boolean cells true / false). Typed values (awm-json) and cells of other types pass through unchanged.
fn type_value(
    field_type: FieldType,
    raw: &Value,
    cells: Option<super::draft::FieldCells>,
) -> Typed {
    use super::draft::FieldCells;
    let (Some(cells), Value::String(s)) = (cells, raw) else {
        return Typed::Value(raw.clone());
    };
    match field_type {
        FieldType::MultiChoice => Typed::Value(Value::Array(
            match cells {
                FieldCells::Awm => split_list(s),
                FieldCells::Loose => s
                    .split([',', ';'])
                    .map(|x| js_trim(x).to_string())
                    .filter(|x| !x.is_empty())
                    .collect(),
            }
            .into_iter()
            .map(Value::String)
            .collect(),
        )),
        FieldType::Boolean => {
            if js_trim(s).is_empty() {
                return Typed::Value(Value::Null);
            }
            match parse_bool(s) {
                None => Typed::Invalid,
                Some(b) => Typed::Value(Value::Bool(b)),
            }
        }
        _ => Typed::Value(raw.clone()),
    }
}

fn type_str(t: FieldType) -> String {
    serde_json::to_value(t)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

/// Custom fields (CONTRACT "Export and import"): resolves the file's definitions against the project's (case-insensitive
/// name), plans the missing ones (30-field cap, archived fields count) and checks every task's raw values with
/// `parse_field_value(field, raw, By::Name)` into `PlannedTask.fields` (option names). A value that does not fit, a
/// field without a definition, a type mismatch, an archived field or a field over the cap is a warning and the value
/// is dropped (once per field for the field-level cases).
fn plan_fields(
    existing: &Existing,
    draft: &ImportDraft,
    planned: &mut [PlannedTask],
    warnings: &mut Warnings,
) -> Vec<PlannedField> {
    let mut used_names: OMap<String> = OMap::new();
    for p in planned.iter() {
        for name in p.task.fields.keys() {
            if !used_names.has(&lower(name)) {
                used_names.set(lower(name), name.clone());
            }
        }
    }
    if draft.field_defs.is_empty() && used_names.len() == 0 {
        return vec![];
    }
    let mut existing_map: HashMap<String, &CustomField> = HashMap::new();
    for f in &existing.fields {
        existing_map.insert(lower(&f.name), f);
    }
    let mut total = existing_map.len();
    // Usable fields by lower-case name: the definition values are parsed against (options keyed by name).
    let mut usable: HashMap<String, FieldDef> = HashMap::new();
    // Lower-case names whose values are dropped (warned once).
    let mut not_usable: HashSet<String> = HashSet::new();
    let mut fields_new: Vec<PlannedField> = Vec::new();

    let usable_of = |cur: &CustomField| FieldDef {
        field_type: cur.field_type,
        options: cur.options.clone(),
        name: Some(cur.name.clone()),
    };
    for def in &draft.field_defs {
        let key = lower(&def.name);
        let name = js_trim(&def.name).to_string();
        if usable.contains_key(&key) || not_usable.contains(&key) {
            continue;
        }
        if let Some(cur) = existing_map.get(&key) {
            if type_str(cur.field_type) != def.kind {
                warn_plain(
                    warnings,
                    format!(
                        "Custom field \"{}\" is {} in the project but {} in the file: values dropped",
                        cur.name,
                        type_str(cur.field_type),
                        def.kind
                    ),
                );
            } else if cur.archived_at.is_some() {
                warn_plain(
                    warnings,
                    format!(
                        "Custom field \"{}\" is archived in the project: values dropped",
                        cur.name
                    ),
                );
            } else {
                usable.insert(key.clone(), usable_of(cur));
            }
            if !usable.contains_key(&key) {
                not_usable.insert(key);
            }
            continue;
        }
        let Some(new_one) = new_field(def, &name, total, warnings) else {
            not_usable.insert(key);
            continue;
        };
        total += 1;
        usable.insert(
            key,
            FieldDef {
                field_type: new_one.input.field_type,
                name: Some(new_one.input.name.clone()),
                options: new_one
                    .input
                    .options
                    .iter()
                    .flatten()
                    .map(|o| FieldOption {
                        id: o.name.clone(),
                        name: o.name.clone(),
                        color: o.color.unwrap_or(LabelColor::Gray),
                    })
                    .collect(),
            },
        );
        fields_new.push(new_one);
    }
    // Fields the tasks use without a definition in the file: an existing live field, else a warning.
    for (key, name) in used_names.iter() {
        if usable.contains_key(key) || not_usable.contains(key) {
            continue;
        }
        match existing_map.get(key) {
            None => warn_plain(
                warnings,
                format!("Custom field \"{name}\" is not defined in the project: values dropped"),
            ),
            Some(cur) if cur.archived_at.is_some() => warn_plain(
                warnings,
                format!(
                    "Custom field \"{}\" is archived in the project: values dropped",
                    cur.name
                ),
            ),
            Some(cur) => {
                usable.insert(key.clone(), usable_of(cur));
                continue;
            }
        }
        not_usable.insert(key.clone());
    }

    for p in planned.iter_mut() {
        for (raw_name, raw0) in &p.task.fields {
            let Some(field) = usable.get(&lower(raw_name)) else {
                continue;
            };
            let fname = field.name.clone().unwrap_or_default();
            let parsed = match type_value(field.field_type, raw0, draft.field_cells) {
                Typed::Invalid => ParseFieldValueResult::Err {
                    reason: awm_shared::model_a::ParseFieldValueFailure::Invalid,
                    error: format!(
                        "Field {fname} ({}): expected true or false",
                        type_str(field.field_type)
                    ),
                },
                Typed::Value(raw) => parse_field_value(field, &raw, By::Name),
            };
            match parsed {
                ParseFieldValueResult::Err { error, .. } => {
                    warn_at(warnings, p.task.row, format!("{error}: dropped"));
                }
                ParseFieldValueResult::Ok { value: None } => {}
                ParseFieldValueResult::Ok { value } => {
                    if let Some(shown) = format_field_value(field, value.as_ref()) {
                        p.fields.push((fname, shown));
                    }
                }
            }
        }
    }
    fields_new
}

/// The creation input for a custom field of the file, or None (with a warning) when it cannot be created.
fn new_field(
    def: &super::draft::DraftFieldDef,
    name: &str,
    total: usize,
    warnings: &mut Warnings,
) -> Option<PlannedField> {
    let label = format!("Custom field \"{name}\"");
    if validate_field_name(name).is_err() {
        warn_plain(
            warnings,
            format!("{label}: invalid name (1-40 characters): values dropped"),
        );
        return None;
    }
    if !FIELD_TYPES.contains(&def.kind.as_str()) {
        return None;
    }
    if total >= MAX_FIELDS_PER_PROJECT {
        warn_plain(
            warnings,
            format!(
                "Too many custom fields in the project (max {MAX_FIELDS_PER_PROJECT}): \"{name}\" not created, values dropped"
            ),
        );
        return None;
    }
    let field_type: FieldType = parse_enum(&def.kind)?;
    let mut input = CreateFieldInput {
        name: name.to_string(),
        field_type,
        options: None,
        on_card: Some(def.on_card),
        in_list: Some(def.in_list),
        filterable: Some(def.filterable),
        required: Some(def.required),
    };
    if !field_type.is_choice() {
        return Some(PlannedField {
            input,
            archive: def.archived,
        });
    }
    let mut seen: HashSet<String> = HashSet::new();
    let mut options: Vec<NewFieldOption> = Vec::new();
    for o in &def.options {
        let option_name = js_trim(&o.name).to_string();
        if validate_field_option_name(&option_name).is_err()
            || !seen.insert(option_name.to_lowercase())
        {
            continue;
        }
        options.push(NewFieldOption {
            name: option_name,
            color: o.color,
        });
    }
    if options.is_empty() {
        warn_plain(
            warnings,
            format!(
                "{label} ({}) has no usable options: not created, values dropped",
                type_str(field_type)
            ),
        );
        return None;
    }
    if options.len() > MAX_FIELD_OPTIONS {
        warn_plain(
            warnings,
            format!("{label}: only the first {MAX_FIELD_OPTIONS} options kept"),
        );
    }
    options.truncate(MAX_FIELD_OPTIONS);
    input.options = Some(options);
    Some(PlannedField {
        input,
        archive: def.archived,
    })
}

/// Sprints (CONTRACT "Export and import"): a task's `sprint` is matched by name (case-insensitive) against the
/// project's sprints, then the file's `sprints`. Missing ones are planned for creation as `planned` (the file's goal /
/// dates kept; a sprint the file had `active` / `completed` is still created planned, one warning). A sprint that is
/// completed in the project is read-only: its tasks go to the backlog (one counted warning). A name without a sprint
/// anywhere (CSV) is created planned with default dates (one warning). An invalid name, the 200-sprint cap or bad
/// dates drop the sprint (row warning per task) and the task goes to the backlog.
fn plan_sprints(
    existing: &Existing,
    draft: &ImportDraft,
    planned: &mut [PlannedTask],
    warnings: &mut Warnings,
) -> Vec<PlannedSprint> {
    let mut used: OMap<String> = OMap::new();
    for p in planned.iter() {
        let name = p.task.sprint.as_deref().map_or("", js_trim);
        if !name.is_empty() && !used.has(&lower(name)) {
            used.set(lower(name), name.to_string());
        }
    }
    if used.len() == 0 && draft.sprints.is_empty() {
        return vec![];
    }
    let mut existing_map: HashMap<String, &(String, String)> = HashMap::new();
    for x in &existing.sprints {
        existing_map.insert(lower(&x.0), x);
    }
    let mut total = existing_map.len();
    let mut in_file: HashMap<String, &super::draft::DraftSprint> = HashMap::new();
    for x in &draft.sprints {
        in_file.entry(lower(&x.name)).or_insert(x);
    }

    // Lower-case name -> canonical name to plan tasks into.
    let mut usable: HashMap<String, String> = HashMap::new();
    // Lower-case name -> why its tasks go to the backlog (row warning per task).
    let mut unusable: HashMap<String, String> = HashMap::new();
    let mut completed_names: Vec<String> = Vec::new();
    let mut sprints_new: Vec<PlannedSprint> = Vec::new();
    let mut reopened: Vec<String> = Vec::new();
    let mut defaulted: Vec<String> = Vec::new();

    let mut plan = |key: &str,
                    name: &str,
                    def: Option<&&super::draft::DraftSprint>,
                    total: &mut usize,
                    usable: &mut HashMap<String, String>,
                    unusable: &mut HashMap<String, String>| {
        let label = format!("Sprint \"{name}\"");
        if validate_sprint_name(name).is_err() {
            unusable.insert(
                key.to_string(),
                format!("{label}: invalid name (1-80 characters, not none / active / backlog)"),
            );
            return;
        }
        if *total >= MAX_SPRINTS_PER_PROJECT {
            unusable.insert(
                key.to_string(),
                format!(
                    "Too many sprints in the project (max {MAX_SPRINTS_PER_PROJECT}): \"{name}\" not created"
                ),
            );
            return;
        }
        let mut item = PlannedSprint {
            name: js_trim(name).to_string(),
            goal: None,
            start_date: None,
            end_date: None,
        };
        if let Some(def) = def {
            let goal = def.goal.as_deref().map_or("", js_trim);
            if !goal.is_empty() {
                item.goal = Some(cut(goal, 2000));
            }
            if validate_sprint_date(&def.start_date).is_err()
                || validate_sprint_date(&def.end_date).is_err()
                || def.end_date < def.start_date
            {
                unusable.insert(
                    key.to_string(),
                    format!(
                        "{label}: dates \"{}\" - \"{}\" are not valid YYYY-MM-DD dates in order",
                        def.start_date, def.end_date
                    ),
                );
                return;
            }
            item.start_date = Some(def.start_date.clone());
            item.end_date = Some(def.end_date.clone());
            if def.state != "planned" {
                reopened.push(name.to_string());
            }
        } else {
            defaulted.push(name.to_string());
        }
        *total += 1;
        usable.insert(key.to_string(), item.name.clone());
        sprints_new.push(item);
    };

    // The file's own sprints first (file order), used by a task or not, then names only tasks mention.
    for x in &draft.sprints {
        let key = lower(&x.name);
        if let Some(cur) = existing_map.get(&key) {
            if cur.1 == "completed" {
                if !completed_names.contains(&key) {
                    completed_names.push(key);
                }
            } else {
                usable.insert(key, cur.0.clone());
            }
            continue;
        }
        if usable.contains_key(&key) || unusable.contains_key(&key) {
            continue;
        }
        plan(
            &key,
            js_trim(&x.name),
            Some(&x),
            &mut total,
            &mut usable,
            &mut unusable,
        );
        // A file sprint nobody uses that cannot be created is one general warning.
        if !used.has(&key)
            && let Some(why) = unusable.get(&key)
        {
            warn_plain(warnings, format!("{why}: dropped"));
        }
    }
    for (key, name) in used.iter() {
        if usable.contains_key(key) || unusable.contains_key(key) || completed_names.contains(key) {
            continue;
        }
        if let Some(cur) = existing_map.get(key) {
            if cur.1 == "completed" {
                completed_names.push(key.clone());
            } else {
                usable.insert(key.clone(), cur.0.clone());
            }
            continue;
        }
        plan(
            key,
            name,
            in_file.get(key),
            &mut total,
            &mut usable,
            &mut unusable,
        );
    }

    let shown = |names: &[String]| quoted_names(names);
    if !reopened.is_empty() {
        let one = reopened.len() == 1;
        warn_plain(
            warnings,
            format!(
                "Sprint{} {} {} active or completed in the file: created as planned",
                if one { "" } else { "s" },
                shown(&reopened),
                if one { "was" } else { "were" }
            ),
        );
    }
    if !defaulted.is_empty() {
        warn_plain(
            warnings,
            format!(
                "Sprint{} {} not found in the project or the file: created as planned with default dates",
                if defaulted.len() == 1 { "" } else { "s" },
                shown(&defaulted)
            ),
        );
    }

    let mut in_completed = 0;
    for p in planned.iter_mut() {
        let raw = p.task.sprint.as_deref().map_or("", js_trim);
        if raw.is_empty() {
            continue;
        }
        let key = lower(raw);
        if completed_names.contains(&key) {
            in_completed += 1;
            continue;
        }
        match usable.get(&key) {
            Some(name) => p.sprint = Some(name.clone()),
            None => {
                let why = unusable
                    .get(&key)
                    .cloned()
                    .unwrap_or_else(|| format!("Sprint \"{raw}\" is not usable"));
                warn_at(
                    warnings,
                    p.task.row,
                    format!("{why}: imported into the backlog"),
                );
            }
        }
    }
    if in_completed > 0 {
        let names: Vec<String> = completed_names
            .iter()
            .map(|k| existing_map[k].0.clone())
            .collect();
        warn_plain(
            warnings,
            format!(
                "{} in the completed sprint{} {} (read-only) imported into the backlog",
                plural(in_completed, "task"),
                if names.len() == 1 { "" } else { "s" },
                shown(&names)
            ),
        );
    }
    sprints_new
}

/// `mapAssignees`: an open task whose file `assignee` is the name of a live agent of the project (case-insensitive;
/// the most recently seen one wins) is assigned to it. Done tasks stay unassigned (the name stays in `imported`).
/// Returns the number of tasks assigned; unmatched names give one warning.
async fn map_assignees(
    agents: &AgentsService,
    project_id: &str,
    planned: &mut [PlannedTask],
    warnings: &mut Warnings,
) -> Result<usize, AwmError> {
    let mut by_name: HashMap<String, String> = HashMap::new();
    for a in agents.list(Some(project_id), false).await? {
        by_name.entry(lower(&a.name)).or_insert(a.id);
    }
    let mut unmatched: OMap<String> = OMap::new();
    let mut mapped = 0;
    for p in planned.iter_mut() {
        let Some(name) = p.task.original.assignee.as_deref().map(js_trim) else {
            continue;
        };
        if name.is_empty() || p.task.status == Status::Done {
            continue;
        }
        match by_name.get(&lower(name)) {
            None => {
                if !unmatched.has(&lower(name)) {
                    unmatched.set(lower(name), name.to_string());
                }
            }
            Some(id) => {
                p.agent_id = Some(id.clone());
                mapped += 1;
            }
        }
    }
    if unmatched.len() > 0 {
        let names: Vec<String> = unmatched.iter().map(|(_, n)| n.clone()).collect();
        warn_plain(
            warnings,
            format!(
                "{} not found in the project: {} (tasks imported unassigned)",
                plural(unmatched.len(), "assignee"),
                quoted_names(&names)
            ),
        );
    }
    Ok(mapped)
}

// ---------------------------------------------------------------------------
// The cleanXxx helpers
// ---------------------------------------------------------------------------

/// `preserveTimestamps`: normalises the file's `createdAt` / `completedAt` to ISO. A value that is not a date is
/// dropped with a warning (the import time is used); a completion before the creation, or without a creation, is
/// dropped too.
fn clean_timestamps(t: &mut DraftTask, warnings: &mut Warnings) {
    let row = t.row;
    let o = &mut t.original;
    if let Some(c) = o.created_at.clone() {
        match iso_time(&c) {
            None => {
                warn_at(
                    warnings,
                    row,
                    format!("created_at \"{c}\" is not a date: import time used"),
                );
                o.created_at = None;
            }
            Some(iso) => o.created_at = Some(iso),
        }
    }
    if let Some(c) = o.completed_at.clone() {
        match iso_time(&c) {
            None => {
                warn_at(
                    warnings,
                    row,
                    format!("completed_at \"{c}\" is not a date: import time used"),
                );
                o.completed_at = None;
            }
            Some(iso) => match &o.created_at {
                None => {
                    warn_at(
                        warnings,
                        row,
                        "completed_at without a created_at: import time used",
                    );
                    o.completed_at = None;
                }
                Some(created) if iso < *created => {
                    warn_at(
                        warnings,
                        row,
                        format!("completed_at \"{c}\" is before created_at: import time used"),
                    );
                    o.completed_at = None;
                }
                Some(_) => o.completed_at = Some(iso),
            },
        }
    }
}

/// Labels of a draft task: trimmed, deduplicated (case-insensitive), within the name and per-task limits.
fn clean_labels(t: &DraftTask, warnings: &mut Warnings) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut names: Vec<String> = Vec::new();
    for raw in &t.labels {
        let mut name = js_trim(raw).to_string();
        if name.is_empty() {
            continue;
        }
        if name.to_lowercase() == "none" {
            warn_at(
                warnings,
                t.row,
                "The label name \"none\" is reserved: dropped",
            );
            continue;
        }
        if js_len(&name) > IMPORT_LIMITS.label_name {
            name = js_trim(&cut(&name, IMPORT_LIMITS.label_name)).to_string();
            warn_at(
                warnings,
                t.row,
                format!(
                    "Label name cut to {} characters: {name}",
                    IMPORT_LIMITS.label_name
                ),
            );
        }
        if seen.insert(name.to_lowercase()) {
            names.push(name);
        }
    }
    if names.len() > MAX_LABELS_PER_TASK {
        warn_at(
            warnings,
            t.row,
            format!(
                "More than {MAX_LABELS_PER_TASK} labels: only the first {MAX_LABELS_PER_TASK} kept"
            ),
        );
        names.truncate(MAX_LABELS_PER_TASK);
    }
    names
}

/// Subtasks within the limits; note entries of dropped subtasks move to the task.
fn clean_subtasks(t: &mut DraftTask, warnings: &mut Warnings) {
    let mut index_map: HashMap<usize, usize> = HashMap::new();
    let mut subs: Vec<super::draft::DraftSubtask> = Vec::new();
    for (i, s) in t.subtasks.iter().enumerate() {
        let title = js_trim(&s.title);
        if title.is_empty() || subs.len() >= IMPORT_LIMITS.subtasks {
            continue;
        }
        index_map.insert(i, subs.len());
        let mut s2 = s.clone();
        s2.title = cut(title, IMPORT_LIMITS.subtask_title);
        s2.notes = s.notes.as_ref().map(|n| cut(n, IMPORT_LIMITS.notes));
        s2.files = s
            .files
            .iter()
            .filter(|f| !js_trim(f).is_empty())
            .take(LINK_LIMITS.files_per_entity)
            .cloned()
            .collect();
        s2.commits = s
            .commits
            .iter()
            .filter(|c| validate_commit_sha(c).is_ok())
            .take(LINK_LIMITS.commits_per_entity)
            .cloned()
            .collect();
        subs.push(s2);
    }
    if t.subtasks
        .iter()
        .filter(|s| !js_trim(&s.title).is_empty())
        .count()
        > IMPORT_LIMITS.subtasks
    {
        warn_at(
            warnings,
            t.row,
            format!(
                "More than {} subtasks: only the first {} kept",
                IMPORT_LIMITS.subtasks, IMPORT_LIMITS.subtasks
            ),
        );
    }
    t.subtasks = subs;
    let total = t.comments.len();
    let non_empty: Vec<_> = t
        .comments
        .iter()
        .filter(|c| !js_trim(&c.body).is_empty())
        .cloned()
        .collect();
    if non_empty.len() < total {
        warn_at(
            warnings,
            t.row,
            format!(
                "{} dropped",
                plural(total - non_empty.len(), "empty comment")
            ),
        );
    }
    t.comments = non_empty
        .into_iter()
        .map(|mut c| {
            let (body, was_cut) =
                imported_comment_body(&c.body, c.author.as_deref(), c.created_at.as_deref());
            if was_cut {
                warn_at(
                    warnings,
                    t.row,
                    format!("Comment cut to {COMMENT_BODY_MAX} characters"),
                );
            }
            c.body = body;
            c
        })
        .collect();
    t.note_entries = t
        .note_entries
        .iter()
        .filter(|e| !js_trim(&e.body).is_empty())
        .map(|e| super::draft::DraftNoteEntry {
            body: cut(&e.body, IMPORT_LIMITS.note_entry),
            author: e.author.clone(),
            subtask_index: e.subtask_index.and_then(|i| index_map.get(&i).copied()),
        })
        .collect();
}

/// Acceptance criteria within the limits: empty ones dropped, long ones cut, over the cap the rest is dropped (warnings).
fn clean_criteria(t: &mut DraftTask, warnings: &mut Warnings) {
    let mut out: Vec<super::draft::DraftCriterion> = Vec::new();
    let (mut empty, mut cut_n, mut over) = (0usize, 0usize, 0usize);
    for c in &t.criteria {
        let mut text = js_trim(&c.text).to_string();
        if text.is_empty() {
            empty += 1;
            continue;
        }
        if out.len() >= MAX_CRITERIA_PER_TASK {
            over += 1;
            continue;
        }
        if js_len(&text) > CRITERION_TEXT_MAX {
            text = js_trim(&cut(&text, CRITERION_TEXT_MAX)).to_string();
            cut_n += 1;
        }
        out.push(super::draft::DraftCriterion { text, done: c.done });
    }
    if empty > 0 {
        warn_at(
            warnings,
            t.row,
            format!(
                "{empty} empty {} dropped",
                if empty == 1 { "criterion" } else { "criteria" }
            ),
        );
    }
    if cut_n > 0 {
        warn_at(
            warnings,
            t.row,
            format!(
                "{} cut to {CRITERION_TEXT_MAX} characters",
                plural(cut_n, "criterion text")
            ),
        );
    }
    if over > 0 {
        warn_at(
            warnings,
            t.row,
            format!(
                "More than {MAX_CRITERIA_PER_TASK} criteria: only the first {MAX_CRITERIA_PER_TASK} kept"
            ),
        );
    }
    t.criteria = out;
}

/// Task links: invalid commit SHAs / PR URLs dropped with a warning, lists capped.
fn clean_links(t: &mut DraftTask, warnings: &mut Warnings) {
    let commits: Vec<String> = t
        .links
        .commits
        .iter()
        .filter(|c| validate_commit_sha(c).is_ok())
        .cloned()
        .collect();
    let prs: Vec<String> = t
        .links
        .prs
        .iter()
        .filter(|u| validate_pr_url(u).is_ok())
        .cloned()
        .collect();
    let dropped = (t.links.commits.len() - commits.len()) + (t.links.prs.len() - prs.len());
    if dropped > 0 {
        warn_at(
            warnings,
            t.row,
            format!("{} dropped", plural(dropped, "invalid commit / PR link")),
        );
    }
    t.links = super::draft::DraftLinks {
        files: t
            .links
            .files
            .iter()
            .filter(|f| !js_trim(f).is_empty() && js_len(f) <= LINK_LIMITS.path_max)
            .take(LINK_LIMITS.files_per_entity)
            .cloned()
            .collect(),
        commits: commits
            .into_iter()
            .take(LINK_LIMITS.commits_per_entity)
            .collect(),
        prs: prs.into_iter().take(LINK_LIMITS.prs_per_entity).collect(),
    };
}

/// Documents with a valid `.md` name and content within DOCUMENT_MAX_BYTES; the first of a name wins.
fn clean_documents(t: &mut DraftTask, warnings: &mut Warnings) {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for d in &t.documents {
        let name = js_trim(&d.name).to_string();
        if validate_document_name(&d.name).is_err()
            || d.content.is_empty()
            || d.content.len() > DOCUMENT_MAX_BYTES
            || seen.contains(&name)
        {
            warn_at(
                warnings,
                t.row,
                format!(
                    "Document \"{}\" dropped (invalid name, empty, duplicate or over {DOCUMENT_MAX_BYTES} bytes)",
                    d.name
                ),
            );
            continue;
        }
        seen.insert(name.clone());
        out.push(super::draft::DraftDocument {
            name,
            content: d.content.clone(),
        });
    }
    t.documents = out;
}
