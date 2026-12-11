//! Port of `packages/shared/src/index.ts` lines 2697-4992 (Task templates .. Pagination start).
//! Cross-range types (model_a) are local aliases below; each carries a `TODO(link)` for the orchestrator.
#![allow(clippy::too_many_arguments)]
use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

// ---------------------------------------------------------------------------
// References to types owned by other ranges (replace the alias by `pub use crate::model_a::X as X`)
// ---------------------------------------------------------------------------
type Id = String;
type Timestamp = String;
type Estimate = Value; // TODO(link): crate::model_a::Estimate (size string or minutes)
type Priority = String; // TODO(link): crate::model_a::Priority
type SubtaskModel = String; // TODO(link): crate::model_a::SubtaskModel
type Status = String; // TODO(link): crate::model_a::Status
type AgentRole = String; // TODO(link): crate::model_a::AgentRole
type FieldType = String; // TODO(link): crate::model_a::FieldType
type TaskRelationKind = String; // TODO(link): crate::model_a::TaskRelationKind
type TaskRelationSide = String; // TODO(link): crate::model_a::TaskRelationSide
type ActualSource = String; // TODO(link): crate::model_a::ActualSource
type PrMergeAction = String; // TODO(link): crate::model_a::PrMergeAction
type ReactionSummary = Value; // TODO(link): crate::model_a::ReactionSummary
type TaskWithCounts = Value; // TODO(link): crate::model_a::TaskWithCounts
type Subtask = Value; // TODO(link): crate::model_a::Subtask
type Criterion = Value; // TODO(link): crate::model_a::Criterion
type Activity = Value; // TODO(link): crate::model_a::Activity
type TaskRef = Value; // TODO(link): crate::model_a::TaskRef
type TaskRelationRef = Value; // TODO(link): crate::model_a::TaskRelationRef
type Question = Value; // TODO(link): crate::model_a::Question
type EffortTotals = Value; // TODO(link): crate::model_a::EffortTotals
type TaskBudget = Value; // TODO(link): crate::model_a::TaskBudget
type PrStatus = Value; // TODO(link): crate::model_a::PrStatus
type CommitMeta = Value; // TODO(link): crate::model_a::CommitMeta
type Project = Value; // TODO(link): crate::model_a::Project
type TaskCounts = Value; // TODO(link): crate::model_a::TaskCounts
type AgentRef = Value; // TODO(link): crate::model_a::AgentRef
type DodItem = Value; // TODO(link): crate::model_a::DodItem
type ProjectNotesShort = Value; // TODO(link): crate::model_a::ProjectNotesShort
type ProjectGates = Value; // TODO(link): crate::model_a::ProjectGates
type ProjectGatesPatchInput = Value; // TODO(link): crate::model_a::ProjectGatesPatchInput
type AgentCleanupPatchInput = Value; // TODO(link): crate::model_a::AgentCleanupPatchInput
type UpdateAutoResumeInput = Value; // TODO(link): crate::model_a::UpdateAutoResumeInput

// Limits owned by other ranges, needed by the validators here (TODO(link): crate::model_a::*).
const MAX_LABELS_PER_TASK: usize = 10;
const MAX_CRITERIA_PER_TASK: usize = 50;
const CRITERION_TEXT_MAX: usize = 500;
const MAX_APP_TYPES_PER_PROJECT: usize = 30;
const MAX_FIELD_OPTIONS: usize = 50;
const FIELD_FILTER_MAX: usize = 5;
const MAX_RELATION_TARGETS: usize = 20;
const ROOT_PATHS_MAX: usize = 20;
const WIP_LIMIT_MAX: i64 = 100;
const MAX_DOD_ITEMS: usize = 20;
const DOD_ITEM_TEXT_MAX: usize = 200;

// ---------------------------------------------------------------------------
// Private validation helpers (zod 4 messages; lengths in UTF-16 units like JS)
// ---------------------------------------------------------------------------
type V = Result<(), String>;
/// `null` vs omitted for `.nullable().optional()`: `None` = omitted, `Some(None)` = null.
pub type Patch<T> = Option<Option<T>>;

fn double_option<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(d).map(Some)
}

fn chk(s: &str, min: usize, max: usize, trim: bool) -> V {
    let n = if trim { s.trim() } else { s }.encode_utf16().count();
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
fn chk_o(s: &Option<String>, min: usize, max: usize, trim: bool) -> V {
    s.as_deref().map_or(Ok(()), |s| chk(s, min, max, trim))
}
fn chk_p(s: &Patch<String>, min: usize, max: usize, trim: bool) -> V {
    s.as_ref()
        .and_then(|s| s.as_deref())
        .map_or(Ok(()), |s| chk(s, min, max, trim))
}
fn chk_n(n: i64, min: i64, max: i64) -> V {
    if n < min {
        Err(format!("Too small: expected number to be >={min}"))
    } else if n > max {
        Err(format!("Too big: expected number to be <={max}"))
    } else {
        Ok(())
    }
}
fn chk_arr(len: usize, min: usize, max: usize) -> V {
    if len < min {
        Err(format!("Too small: expected array to have >={min} items"))
    } else if len > max {
        Err(format!("Too big: expected array to have <={max} items"))
    } else {
        Ok(())
    }
}
fn chk_texts(v: &[String], max_items: usize, max_len: usize) -> V {
    chk_arr(v.len(), 0, max_items)?;
    v.iter().try_for_each(|t| chk(t, 1, max_len, true))
}
/// `z.iso.date()`: `YYYY-MM-DD` that is a real calendar date.
fn chk_date(s: &str) -> V {
    let bad = || Err("Invalid ISO date".to_string());
    let b = s.as_bytes();
    if b.len() != 10
        || b[4] != b'-'
        || b[7] != b'-'
        || !b
            .iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
    {
        return bad();
    }
    let (y, m, d): (i64, i64, i64) = (
        s[0..4].parse().unwrap_or(0),
        s[5..7].parse().unwrap_or(0),
        s[8..10].parse().unwrap_or(0),
    );
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let dim = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if leap {
                29
            } else {
                28
            }
        }
        _ => return bad(),
    };
    if d < 1 || d > dim { bad() } else { Ok(()) }
}
fn chk_date_o(s: &Option<String>) -> V {
    s.as_deref().map_or(Ok(()), chk_date)
}
fn chk_date_p(s: &Patch<String>) -> V {
    s.as_ref()
        .and_then(|s| s.as_deref())
        .map_or(Ok(()), chk_date)
}
fn chk_labels(v: &Option<Vec<String>>) -> V {
    let Some(v) = v else { return Ok(()) };
    chk_arr(v.len(), 0, MAX_LABELS_PER_TASK)?;
    v.iter().try_for_each(|t| chk(t, 1, 40, true))
}
fn chk_criteria(v: &Option<Vec<String>>) -> V {
    v.as_ref().map_or(Ok(()), |v| {
        chk_texts(v, MAX_CRITERIA_PER_TASK, CRITERION_TEXT_MAX)
    })
}

// ---------------------------------------------------------------------------
// Task templates
// ---------------------------------------------------------------------------

/// Max steps per template.
pub const TEMPLATE_STEPS_MAX: usize = 50;
/// Max template names listed by the plugin's SessionStart line.
pub const TEMPLATE_NAMES_SHOWN_MAX: usize = 10;
/// Max parameters per template.
pub const MAX_TEMPLATE_PARAMS: usize = 20;
/// Max verification items per template.
pub const MAX_TEMPLATE_VERIFICATION: usize = 20;
/// Max entries / value length of `templateParams` in create_task.
pub const MAX_TEMPLATE_PARAM_VALUES: usize = 50;
pub const MAX_TEMPLATE_PARAM_VALUE_LENGTH: usize = 2000;

/// `TemplateName`: trimmed, 1..50.
pub fn validate_template_name(s: &str) -> V {
    chk(s, 1, 50, true)
}
/// `TemplateStepTitle`: trimmed, 1..300.
pub fn validate_template_step_title(s: &str) -> V {
    chk(s, 1, 300, true)
}

/// A stored template step.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TemplateStep {
    pub title: String,
    pub estimate: Option<Estimate>,
    pub model: Option<SubtaskModel>,
}

/// Object form of a template step input (`estimate` / `model` may be null or missing).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TemplateStepObject {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimate: Option<Estimate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<SubtaskModel>,
}

/// A template step in an input: a title, or `{title, estimate?, model?}`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum TemplateStepSpec {
    Title(String),
    Step(TemplateStepObject),
}

impl TemplateStepSpec {
    /// `templateStepOf`: normalises to a stored step (missing estimate / model = null).
    pub fn into_step(self) -> TemplateStep {
        match self {
            Self::Title(title) => TemplateStep {
                title,
                estimate: None,
                model: None,
            },
            Self::Step(s) => TemplateStep {
                title: s.title,
                estimate: s.estimate,
                model: s.model,
            },
        }
    }
}

/// `TemplateSteps`: 1..=TEMPLATE_STEPS_MAX steps, each title valid.
pub fn validate_template_steps(steps: &[TemplateStepSpec]) -> V {
    chk_arr(steps.len(), 1, TEMPLATE_STEPS_MAX)?;
    steps.iter().try_for_each(|s| match s {
        TemplateStepSpec::Title(t) => validate_template_step_title(t),
        TemplateStepSpec::Step(o) => validate_template_step_title(&o.title),
    })
}

/// A template parameter, substituted as `{{name}}` at create time.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TemplateParam {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
    #[serde(default)]
    pub required: bool,
}

pub const TEMPLATE_PARAM_NAME_RE: &str = r"^[A-Za-z_][A-Za-z0-9_-]{0,39}$";

pub fn validate_template_param(p: &TemplateParam) -> V {
    let re = regex::Regex::new(TEMPLATE_PARAM_NAME_RE).expect("static regex");
    if !re.is_match(&p.name) {
        return Err("identifier: letters, digits, _ and -, max 40".into());
    }
    chk_o(&p.description, 0, 500, false)?;
    chk_o(&p.default, 0, 2000, false)
}

/// `TemplateParams`: unique names, at most MAX_TEMPLATE_PARAMS.
pub fn validate_template_params(params: &[TemplateParam]) -> V {
    chk_arr(params.len(), 0, MAX_TEMPLATE_PARAMS)?;
    params.iter().try_for_each(validate_template_param)?;
    let names: std::collections::HashSet<_> = params.iter().map(|p| &p.name).collect();
    if names.len() != params.len() {
        return Err("Parameter names must be unique".into());
    }
    Ok(())
}
/// `TemplateVerification`: at most MAX_TEMPLATE_VERIFICATION step titles.
pub fn validate_template_verification(v: &[String]) -> V {
    chk_arr(v.len(), 0, MAX_TEMPLATE_VERIFICATION)?;
    v.iter().try_for_each(|t| validate_template_step_title(t))
}
/// `create_task` `templateParams`: parameter name to value.
pub type TemplateParamValues = BTreeMap<String, String>;
pub fn validate_template_param_values(r: &TemplateParamValues) -> V {
    r.values()
        .try_for_each(|v| chk(v, 0, MAX_TEMPLATE_PARAM_VALUE_LENGTH, false))?;
    if r.len() > MAX_TEMPLATE_PARAM_VALUES {
        return Err("Too many template params".into());
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskTemplate {
    pub id: Id,
    pub project_id: Id,
    pub name: String,
    pub description: Option<String>,
    pub subtasks: Vec<String>,
    pub steps: Vec<TemplateStep>,
    pub labels: Vec<String>,
    pub task_description: Option<String>,
    pub criteria: Vec<String>,
    pub params: Vec<TemplateParam>,
    pub verification: Vec<String>,
    pub priority: Option<Priority>,
    pub estimate: Option<Estimate>,
    /// Absent on servers older than app types.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_type: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// `POST /api/projects/:id/templates`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateTemplateInput {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub subtasks: Vec<TemplateStepSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub criteria: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<Priority>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimate: Option<Estimate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Vec<TemplateParam>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification: Option<Vec<String>>,
}

fn validate_template_common(
    name: Option<&str>,
    description: Option<&str>,
    steps: Option<&[TemplateStepSpec]>,
    labels: &Option<Vec<String>>,
    task_description: Option<&str>,
    criteria: &Option<Vec<String>>,
    app_type: Option<&str>,
    params: &Option<Vec<TemplateParam>>,
    verification: &Option<Vec<String>>,
) -> V {
    name.map_or(Ok(()), validate_template_name)?;
    description.map_or(Ok(()), |s| chk(s, 0, 2000, false))?;
    steps.map_or(Ok(()), validate_template_steps)?;
    chk_labels(labels)?;
    task_description.map_or(Ok(()), |s| chk(s, 0, 10000, false))?;
    chk_criteria(criteria)?;
    app_type.map_or(Ok(()), |s| chk(s, 1, 40, true))?;
    params.as_deref().map_or(Ok(()), validate_template_params)?;
    verification
        .as_deref()
        .map_or(Ok(()), validate_template_verification)
}

pub fn validate_create_template_input(v: &CreateTemplateInput) -> V {
    validate_template_common(
        Some(&v.name),
        v.description.as_deref(),
        Some(&v.subtasks),
        &v.labels,
        v.task_description.as_deref(),
        &v.criteria,
        v.app_type.as_deref(),
        &v.params,
        &v.verification,
    )
}

/// `PATCH /api/templates/:id`: `null` clears, omitted keeps.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTemplateInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Patch<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtasks: Option<Vec<TemplateStepSpec>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub task_description: Patch<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub criteria: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub priority: Patch<Priority>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub estimate: Patch<Estimate>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub app_type: Patch<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Vec<TemplateParam>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification: Option<Vec<String>>,
}

pub fn validate_update_template_input(v: &UpdateTemplateInput) -> V {
    validate_template_common(
        v.name.as_deref(),
        v.description.as_ref().and_then(|s| s.as_deref()),
        v.subtasks.as_deref(),
        &v.labels,
        v.task_description.as_ref().and_then(|s| s.as_deref()),
        &v.criteria,
        v.app_type.as_ref().and_then(|s| s.as_deref()),
        &v.params,
        &v.verification,
    )
}

/// MCP `set_template` (upsert by name).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetTemplateInput {
    pub project_id: Id,
    pub name: String,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Patch<String>,
    pub subtasks: Vec<TemplateStepSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub task_description: Patch<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub criteria: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub priority: Patch<Priority>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub estimate: Patch<Estimate>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub app_type: Patch<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Vec<TemplateParam>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification: Option<Vec<String>>,
}

pub fn validate_set_template_input(v: &SetTemplateInput) -> V {
    validate_template_common(
        Some(&v.name),
        v.description.as_ref().and_then(|s| s.as_deref()),
        Some(&v.subtasks),
        &v.labels,
        v.task_description.as_ref().and_then(|s| s.as_deref()),
        &v.criteria,
        v.app_type.as_ref().and_then(|s| s.as_deref()),
        &v.params,
        &v.verification,
    )
}

// ---------------------------------------------------------------------------
// Milestones
// ---------------------------------------------------------------------------

/// `MilestoneName`: trimmed, 1..80.
pub fn validate_milestone_name(s: &str) -> V {
    chk(s, 1, 80, true)
}
/// `MilestoneDueDate` (= `DueDate`): `YYYY-MM-DD`.
pub fn validate_milestone_due_date(s: &str) -> V {
    chk_date(s)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Milestone {
    pub id: Id,
    pub project_id: Id,
    pub name: String,
    pub description: Option<String>,
    pub due_date: Option<String>,
    /// Absent on older servers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_type_id: Option<Id>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// Live (non-deleted) tasks of the milestone, in total and by status.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct MilestoneTaskCounts {
    pub total: i64,
    pub todo: i64,
    pub in_progress: i64,
    pub in_review: i64,
    pub done: i64,
    pub blocked: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneWithCounts {
    #[serde(flatten)]
    pub milestone: Milestone,
    pub task_counts: MilestoneTaskCounts,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateMilestoneInput {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_type_id: Option<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_type: Option<String>,
}

pub fn validate_create_milestone_input(v: &CreateMilestoneInput) -> V {
    validate_milestone_name(&v.name)?;
    chk_o(&v.description, 0, 2000, false)?;
    chk_date_o(&v.due_date)?;
    chk_o(&v.app_type, 1, 40, true)
}

/// `PATCH /api/milestones/:id`; `null` clears description / dueDate / appTypeId / appType.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMilestoneInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Patch<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub due_date: Patch<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub app_type_id: Patch<Id>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub app_type: Patch<String>,
}

pub fn validate_update_milestone_input(v: &UpdateMilestoneInput) -> V {
    v.name.as_deref().map_or(Ok(()), validate_milestone_name)?;
    chk_p(&v.description, 0, 2000, false)?;
    chk_date_p(&v.due_date)?;
    chk_p(&v.app_type, 1, 40, true)
}

/// MCP `set_milestone` (upsert by name).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetMilestoneInput {
    pub project_id: Id,
    pub name: String,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Patch<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub due_date: Patch<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub app_type: Patch<String>,
}

pub fn validate_set_milestone_input(v: &SetMilestoneInput) -> V {
    validate_milestone_name(&v.name)?;
    chk_p(&v.description, 0, 2000, false)?;
    chk_date_p(&v.due_date)?;
    chk_p(&v.app_type, 1, 40, true)
}

/// Forecast risk against the due date.
pub const MILESTONE_RISKS: [&str; 3] = ["ok", "at_risk", "late"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MilestoneRisk {
    Ok,
    AtRisk,
    Late,
}

/// Fewer days of data than this make a forecast `uncertain`.
pub const FORECAST_MIN_DATA_DAYS: i64 = 3;
/// Velocity window (days).
pub const FORECAST_VELOCITY_DAYS: i64 = 7;
/// Bucket size (minutes) of the intraday burn-down.
pub const FORECAST_INTRADAY_STEP_MINUTES: i64 = 30;
/// The intraday burn-down is only returned while the drawn range is at most this many hours.
pub const FORECAST_INTRADAY_MAX_HOURS: i64 = 48;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneForecastPoint {
    pub date: String,
    pub total: i64,
    pub open: i64,
    pub done: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneForecastIntradayPoint {
    pub at: Timestamp,
    pub total: i64,
    pub open: i64,
    pub done: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForecastIdealPoint {
    pub date: String,
    pub open: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForecastIntradayIdealPoint {
    pub at: Timestamp,
    pub open: i64,
}

/// 30-minute burn-down for short milestones.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneForecastIntraday {
    pub step_minutes: i64,
    pub points: Vec<MilestoneForecastIntradayPoint>,
    pub ideal: Option<Vec<ForecastIntradayIdealPoint>>,
    pub to: Timestamp,
}

/// `GET /api/milestones/:id/forecast`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneForecast {
    pub milestone_id: Id,
    pub name: String,
    pub due_date: Option<String>,
    pub points: Vec<MilestoneForecastPoint>,
    pub ideal: Option<Vec<ForecastIdealPoint>>,
    /// null / absent when the range is longer than FORECAST_INTRADAY_MAX_HOURS.
    #[serde(default)]
    pub intraday: Option<MilestoneForecastIntraday>,
    pub velocity_per_day: f64,
    pub open: i64,
    pub eta_date: Option<String>,
    pub risk: MilestoneRisk,
    pub uncertain: bool,
    pub generated_at: Timestamp,
}

/// Compact forecast fields (MCP `list_milestones`, overview tile).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneForecastSummary {
    pub eta_date: Option<String>,
    pub risk: MilestoneRisk,
    pub uncertain: bool,
}

// ---------------------------------------------------------------------------
// Sprints
// ---------------------------------------------------------------------------

pub const SPRINT_STATES: [&str; 3] = ["planned", "active", "completed"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SprintState {
    Planned,
    Active,
    Completed,
}

/// Length of a sprint created without an end date (days, start day included).
pub const SPRINT_DEFAULT_DAYS: i64 = 14;
/// Max sprints per project (all states).
pub const MAX_SPRINTS_PER_PROJECT: usize = 200;
/// Names a sprint cannot have.
pub const SPRINT_RESERVED_NAMES: [&str; 3] = ["none", "active", "backlog"];

/// `SprintName`: trimmed 1..80, not a reserved name (case-insensitive).
pub fn validate_sprint_name(s: &str) -> V {
    chk(s, 1, 80, true)?;
    if SPRINT_RESERVED_NAMES.contains(&s.trim().to_lowercase().as_str()) {
        return Err(format!(
            "sprint name cannot be {}",
            SPRINT_RESERVED_NAMES.join(" / ")
        ));
    }
    Ok(())
}
/// `SprintDate`: `YYYY-MM-DD`.
pub fn validate_sprint_date(s: &str) -> V {
    chk_date(s)
}
/// `SprintRef`: trimmed 1..80.
pub fn validate_sprint_ref(s: &str) -> V {
    chk(s, 1, 80, true)
}

/// Task counts and estimate sums of a sprint.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SprintStats {
    pub total: i64,
    pub done: i64,
    pub open: i64,
    pub estimated_minutes: i64,
    pub done_minutes: i64,
    pub unestimated: i64,
}

pub const SPRINT_CARRY_OVER: [&str; 3] = ["backlog", "keep", "move"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SprintCarryOver {
    Backlog,
    Keep,
    Move,
}

/// Stats snapshot frozen at completion.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SprintCompletedStats {
    #[serde(flatten)]
    pub stats: SprintStats,
    pub carried_over: i64,
    pub open_tasks: SprintCarryOver,
    pub to_sprint_id: Option<Id>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Sprint {
    pub id: Id,
    pub project_id: Id,
    pub name: String,
    pub goal: Option<String>,
    pub start_date: String,
    pub end_date: String,
    pub state: SprintState,
    pub started_at: Option<Timestamp>,
    pub completed_at: Option<Timestamp>,
    /// Hours, > 0, <= 10000; null = unset. Optional for old payloads.
    #[serde(default)]
    pub capacity_hours: Option<f64>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SprintWithStats {
    #[serde(flatten)]
    pub sprint: Sprint,
    pub stats: SprintStats,
    pub completed_stats: Option<SprintCompletedStats>,
}

fn chk_capacity(c: f64) -> V {
    if c <= 0.0 {
        Err("Too small: expected number to be >0".into())
    } else if c > 10000.0 {
        Err("Too big: expected number to be <=10000".into())
    } else {
        Ok(())
    }
}

/// `POST /api/projects/:id/sprints`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateSprintInput {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capacity_hours: Option<f64>,
}

pub fn validate_create_sprint_input(v: &CreateSprintInput) -> V {
    validate_sprint_name(&v.name)?;
    chk_o(&v.goal, 0, 2000, false)?;
    chk_date_o(&v.start_date)?;
    chk_date_o(&v.end_date)?;
    v.capacity_hours.map_or(Ok(()), chk_capacity)?;
    match (&v.start_date, &v.end_date) {
        (Some(s), Some(e)) if e < s => Err("endDate must not be before startDate".into()),
        _ => Ok(()),
    }
}

/// `PATCH /api/sprints/:id`; `null` clears goal / capacityHours.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSprintInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub goal: Patch<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_date: Option<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub capacity_hours: Patch<f64>,
}

pub fn validate_update_sprint_input(v: &UpdateSprintInput) -> V {
    v.name.as_deref().map_or(Ok(()), validate_sprint_name)?;
    chk_p(&v.goal, 0, 2000, false)?;
    chk_date_o(&v.start_date)?;
    chk_date_o(&v.end_date)?;
    v.capacity_hours.flatten().map_or(Ok(()), chk_capacity)
}

/// `POST /api/sprints/:id/complete`: `move` needs `toSprintId`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompleteSprintInput {
    pub open_tasks: SprintCarryOver,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_sprint_id: Option<Id>,
}

pub fn validate_complete_sprint_input(v: &CompleteSprintInput) -> V {
    if v.open_tasks == SprintCarryOver::Move && v.to_sprint_id.is_none() {
        return Err("toSprintId is required when openTasks is move".into());
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompleteSprintResult {
    pub sprint: SprintWithStats,
    pub moved: Vec<Id>,
}

/// MCP `set_sprint` (upsert by name).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetSprintInput {
    pub project_id: Id,
    pub name: String,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub goal: Patch<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<bool>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub capacity_hours: Patch<f64>,
}

pub fn validate_set_sprint_input(v: &SetSprintInput) -> V {
    validate_sprint_name(&v.name)?;
    chk_p(&v.goal, 0, 2000, false)?;
    chk_date_o(&v.start_date)?;
    chk_date_o(&v.end_date)?;
    v.capacity_hours.flatten().map_or(Ok(()), chk_capacity)
}

// ---------------------------------------------------------------------------
// Recurring tasks (schedules)
// ---------------------------------------------------------------------------

/// Max chars of a schedule's task title.
pub const SCHEDULE_TITLE_MAX: usize = 280;
pub const DEFAULT_SCHEDULE_TIMEZONE: &str = "UTC";
pub const SCHEDULE_PREVIEW_RUNS: usize = 3;
pub const SCHEDULE_AUTO_DISABLE_AFTER: i64 = 10;
pub const SCHEDULE_RETRY_BASE_MS: i64 = 60_000;
pub const SCHEDULE_RETRY_MAX_MS: i64 = 60 * 60_000;

/// `ScheduleName`: trimmed 1..80.
pub fn validate_schedule_name(s: &str) -> V {
    chk(s, 1, 80, true)
}
/// `ScheduleTitle`: trimmed 1..SCHEDULE_TITLE_MAX.
pub fn validate_schedule_title(s: &str) -> V {
    chk(s, 1, SCHEDULE_TITLE_MAX, true)
}
/// `CronExpression` length part (trimmed 1..200).
// TODO(link): also run the helpers.rs cron check (zod `cronProblem`) at the call site.
pub fn validate_cron_expression(s: &str) -> V {
    chk(s, 1, 200, true)
}
/// `TimeZoneName` length part (trimmed 1..64).
// TODO(link): IANA check (`isValidTimeZone`, helpers.rs) at the call site.
pub fn validate_time_zone_name(s: &str) -> V {
    chk(s, 1, 64, true)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Schedule {
    pub id: Id,
    pub project_id: Id,
    pub name: String,
    pub cron: String,
    pub timezone: String,
    pub title: String,
    pub description: Option<String>,
    pub template_id: Option<Id>,
    pub template: Option<String>,
    pub milestone_id: Option<Id>,
    pub milestone: Option<String>,
    pub labels: Vec<String>,
    pub enabled: bool,
    pub consecutive_failures: i64,
    pub last_error: Option<String>,
    pub last_failed_at: Option<Timestamp>,
    pub last_run_at: Option<Timestamp>,
    pub next_run_at: Option<Timestamp>,
    pub last_task_id: Option<Id>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateScheduleInput {
    pub name: String,
    pub cron: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub milestone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

pub fn validate_create_schedule_input(v: &CreateScheduleInput) -> V {
    validate_schedule_name(&v.name)?;
    validate_cron_expression(&v.cron)?;
    v.timezone
        .as_deref()
        .map_or(Ok(()), validate_time_zone_name)?;
    validate_schedule_title(&v.title)?;
    chk_o(&v.description, 0, 10000, false)?;
    v.template
        .as_deref()
        .map_or(Ok(()), validate_template_name)?;
    v.milestone
        .as_deref()
        .map_or(Ok(()), validate_milestone_name)?;
    chk_labels(&v.labels)
}

/// `PATCH /api/schedules/:id`; `null` clears description / template / milestone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateScheduleInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Patch<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub template: Patch<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub milestone: Patch<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

pub fn validate_update_schedule_input(v: &UpdateScheduleInput) -> V {
    v.name.as_deref().map_or(Ok(()), validate_schedule_name)?;
    v.cron.as_deref().map_or(Ok(()), validate_cron_expression)?;
    v.timezone
        .as_deref()
        .map_or(Ok(()), validate_time_zone_name)?;
    v.title.as_deref().map_or(Ok(()), validate_schedule_title)?;
    chk_p(&v.description, 0, 10000, false)?;
    chk_p(&v.template, 1, 50, true)?;
    chk_p(&v.milestone, 1, 80, true)?;
    chk_labels(&v.labels)
}

/// MCP `set_schedule` (upsert by name): `UpdateScheduleInput` minus `name`, plus `projectId` and a required `name`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetScheduleInput {
    pub project_id: Id,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Patch<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub template: Patch<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub milestone: Patch<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

pub fn validate_set_schedule_input(v: &SetScheduleInput) -> V {
    validate_schedule_name(&v.name)?;
    v.cron.as_deref().map_or(Ok(()), validate_cron_expression)?;
    v.timezone
        .as_deref()
        .map_or(Ok(()), validate_time_zone_name)?;
    v.title.as_deref().map_or(Ok(()), validate_schedule_title)?;
    chk_p(&v.description, 0, 10000, false)?;
    chk_p(&v.template, 1, 50, true)?;
    chk_p(&v.milestone, 1, 80, true)?;
    chk_labels(&v.labels)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRunResult {
    pub schedule: Schedule,
    pub task_id: Id,
}

// ---------------------------------------------------------------------------
// Decision log
// ---------------------------------------------------------------------------

pub const DECISION_STATUSES: [&str; 4] = ["proposed", "accepted", "rejected", "superseded"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DecisionStatus {
    Proposed,
    Accepted,
    Rejected,
    Superseded,
}

pub const DECISION_TITLE_MAX: usize = 200;
pub const DECISION_TEXT_MAX: usize = 5000;
/// One accepted decision's line in the register_agent short form is clipped to this many chars.
pub const DECISION_LINE_MAX: usize = 240;
/// Decisions keep at least this many chars of the shared notes budget.
pub const DECISIONS_SHORT_MIN: usize = 500;

pub const DECISION_VOTES: [&str; 2] = ["for", "against"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DecisionVote {
    For,
    Against,
}

pub const DECISION_VOTER_KINDS: [&str; 2] = ["agent", "user"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DecisionVoterKind {
    Agent,
    User,
}

/// `Decision.votes`: the tally and the caller's own vote.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DecisionVoteCounts {
    #[serde(rename = "for")]
    pub for_: i64,
    pub against: i64,
    pub mine: Option<DecisionVote>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub id: Id,
    pub project_id: Id,
    pub number: i64,
    pub title: String,
    pub context: Option<String>,
    pub decision: String,
    pub consequences: Option<String>,
    pub status: DecisionStatus,
    pub supersedes_id: Option<Id>,
    pub supersedes_number: Option<i64>,
    pub superseded_by_id: Option<Id>,
    pub superseded_by_number: Option<i64>,
    pub task_id: Option<Id>,
    pub task_title: Option<String>,
    pub agent_id: Option<Id>,
    pub agent_name: Option<String>,
    pub user_id: Option<Id>,
    pub user_name: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
    pub decided_at: Option<Timestamp>,
    pub votes: DecisionVoteCounts,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DecisionVoter {
    pub voter_kind: DecisionVoterKind,
    pub voter_id: Id,
    pub voter_name: Option<String>,
    pub vote: DecisionVote,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// `PUT /api/decisions/:id/vote`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DecisionVoteInput {
    pub vote: DecisionVote,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoteChoice {
    For,
    Against,
    None,
}

/// MCP `vote_decision`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VoteDecisionInput {
    pub project_id: Id,
    pub number: i64,
    pub vote: VoteChoice,
}

pub fn validate_vote_decision_input(v: &VoteDecisionInput) -> V {
    chk_n(v.number, 1, i64::MAX)
}

fn decision_title(s: &str) -> V {
    chk(s, 1, DECISION_TITLE_MAX, true)
}
fn decision_text(s: &str) -> V {
    chk(s, 1, DECISION_TEXT_MAX, true)
}
fn decision_opt_text(s: &str) -> V {
    chk(s, 0, DECISION_TEXT_MAX, true)
}

/// MCP `propose_decision`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProposeDecisionInput {
    pub project_id: Id,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    pub decision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consequences: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supersedes: Option<i64>,
}

pub fn validate_propose_decision_input(v: &ProposeDecisionInput) -> V {
    decision_title(&v.title)?;
    v.context.as_deref().map_or(Ok(()), decision_opt_text)?;
    decision_text(&v.decision)?;
    v.consequences
        .as_deref()
        .map_or(Ok(()), decision_opt_text)?;
    v.supersedes.map_or(Ok(()), |n| chk_n(n, 1, i64::MAX))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CreateDecisionStatus {
    Proposed,
    Accepted,
}

/// `POST /api/projects/:id/decisions`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateDecisionInput {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    pub decision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consequences: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supersedes_id: Option<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<CreateDecisionStatus>,
}

pub fn validate_create_decision_input(v: &CreateDecisionInput) -> V {
    decision_title(&v.title)?;
    v.context.as_deref().map_or(Ok(()), decision_opt_text)?;
    decision_text(&v.decision)?;
    v.consequences.as_deref().map_or(Ok(()), decision_opt_text)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DecisionVerdict {
    Accepted,
    Rejected,
}

/// `PATCH /api/decisions/:id`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDecisionInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub context: Patch<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub consequences: Patch<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub task_id: Patch<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<DecisionVerdict>,
}

pub fn validate_update_decision_input(v: &UpdateDecisionInput) -> V {
    v.title.as_deref().map_or(Ok(()), decision_title)?;
    v.context
        .as_ref()
        .and_then(|s| s.as_deref())
        .map_or(Ok(()), decision_opt_text)?;
    v.decision.as_deref().map_or(Ok(()), decision_text)?;
    v.consequences
        .as_ref()
        .and_then(|s| s.as_deref())
        .map_or(Ok(()), decision_opt_text)
}

/// `GET /api/projects/:id/decisions?status=&taskId=` (empty values = absent).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListDecisionsQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<DecisionStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<Id>,
}

/// Short form of the accepted decisions (`register_agent` decisions).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDecisionsShort {
    pub text: String,
    pub truncated: bool,
    pub count: i64,
}

// ---------------------------------------------------------------------------
// Note entries and task documents
// ---------------------------------------------------------------------------

/// Max UTF-8 bytes of one document's content (REST / the plugin script).
pub const DOCUMENT_MAX_BYTES: usize = 262_144;
/// Max chars of `attach_document` content over MCP.
pub const DOCUMENT_MCP_MAX_CHARS: usize = 20_000;
/// Previous versions kept per document.
pub const DOCUMENT_VERSIONS_KEPT: usize = 20;
/// Newest note entries embedded in TaskDetail.
pub const NOTE_ENTRIES_IN_DETAIL: usize = 100;
pub const NOTE_ENTRIES_PAGE_DEFAULT: i64 = 50;
pub const NOTE_ENTRIES_PAGE_MAX: i64 = 200;
/// Max chars of document content one `get_document` call returns.
pub const DOCUMENT_GET_MAX_CHARS: i64 = 60_000;

/// Regex (case-insensitive) of a document name: a file name ending in `.md`, no path, no control characters.
pub const DOCUMENT_NAME_RE: &str = r#"(?i)^[^/\\:*?"<>|\x00-\x1f\x7f]+\.md$"#;

/// `DocumentName`: trimmed 1..120 and `DOCUMENT_NAME_RE`.
pub fn validate_document_name(s: &str) -> V {
    let t = s.trim();
    chk(t, 1, 120, false)?;
    let re = regex::Regex::new(DOCUMENT_NAME_RE).expect("static regex");
    if re.is_match(t) {
        Ok(())
    } else {
        Err("name must be a file name ending in .md (no path, no control characters)".into())
    }
}

/// One note written by add_note / a release_task note.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NoteEntry {
    pub id: Id,
    pub task_id: Id,
    pub subtask_id: Option<Id>,
    pub body: String,
    pub agent_id: Option<Id>,
    pub agent_name: Option<String>,
    pub user_id: Option<Id>,
    pub user_name: Option<String>,
    pub created_at: Timestamp,
}

// ---------------------------------------------------------------------------
// Comments
// ---------------------------------------------------------------------------

pub const COMMENT_BODY_MAX: usize = 20_000;
pub const COMMENT_MENTIONS_MAX: usize = 20;
pub const COMMENT_UNRESOLVED_MAX: usize = 10;
pub const COMMENTS_IN_DETAIL: usize = 10;
pub const COMMENTS_PAGE_DEFAULT: i64 = 50;
pub const COMMENTS_PAGE_MAX: i64 = 200;
pub const COMMENT_EXCERPT_MAX: usize = 200;

pub const MENTION_KINDS: [&str; 2] = ["user", "agent"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MentionKind {
    User,
    Agent,
}

/// One resolved `@mention`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MentionRef {
    pub kind: MentionKind,
    pub id: Id,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub id: Id,
    pub task_id: Id,
    pub parent_comment_id: Option<Id>,
    pub body: String,
    pub agent_id: Option<Id>,
    pub agent_name: Option<String>,
    pub user_id: Option<Id>,
    pub user_name: Option<String>,
    pub created_at: Timestamp,
    pub edited_at: Option<Timestamp>,
    pub deleted_at: Option<Timestamp>,
    pub mentions: Vec<MentionRef>,
    pub reactions: Vec<ReactionSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommentsPage {
    pub comments: Vec<Comment>,
    pub total: i64,
}

fn comment_body(s: &str) -> V {
    chk(s, 1, COMMENT_BODY_MAX, true)
}

/// `POST /api/tasks/:id/comments` / add_comment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AddCommentInput {
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_comment_id: Option<Id>,
}
pub fn validate_add_comment_input(v: &AddCommentInput) -> V {
    comment_body(&v.body)
}

/// `PATCH /api/comments/:id` / edit_comment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EditCommentInput {
    pub body: String,
}
pub fn validate_edit_comment_input(v: &EditCommentInput) -> V {
    comment_body(&v.body)
}

fn default_comments_limit() -> i64 {
    COMMENTS_PAGE_DEFAULT
}

/// `GET /api/tasks/:id/comments`: newest first; `beforeId` pages.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListCommentsQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_id: Option<Id>,
    #[serde(default = "default_comments_limit")]
    pub limit: i64,
}
pub fn validate_list_comments_query(v: &ListCommentsQuery) -> V {
    chk_n(v.limit, 1, COMMENTS_PAGE_MAX)
}

/// `GET /api/projects/:id/mentionables`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Mentionable {
    #[serde(flatten)]
    pub mention: MentionRef,
    pub detail: Option<String>,
}

/// add_comment result (MCP): the comment plus the `@tokens` that matched nobody.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AddCommentResult {
    #[serde(flatten)]
    pub comment: Comment,
    pub unresolved_mentions: Vec<String>,
}

/// `parseMentions` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ParsedMentions {
    pub mentions: Vec<MentionRef>,
    pub unresolved: Vec<String>,
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DocumentMeta {
    pub id: Id,
    pub task_id: Id,
    pub subtask_id: Option<Id>,
    pub name: String,
    pub size: i64,
    pub version: i64,
    pub agent_id: Option<Id>,
    pub agent_name: Option<String>,
    pub user_id: Option<Id>,
    pub user_name: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// `get_document` / `GET /api/documents/:id`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskDocument {
    #[serde(flatten)]
    pub meta: DocumentMeta,
    pub content: String,
}

fn default_doc_max_chars() -> i64 {
    DOCUMENT_GET_MAX_CHARS
}

/// MCP `get_document` input.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GetDocumentMcpInput {
    pub document_id: Id,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<i64>,
    #[serde(default)]
    pub offset: i64,
    #[serde(default = "default_doc_max_chars")]
    pub max_chars: i64,
}
pub fn validate_get_document_mcp_input(v: &GetDocumentMcpInput) -> V {
    v.version.map_or(Ok(()), |n| chk_n(n, 1, i64::MAX))?;
    chk_n(v.offset, 0, i64::MAX)?;
    chk_n(v.max_chars, 1, DOCUMENT_GET_MAX_CHARS)
}

/// MCP `get_document` result: the requested slice in `content`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DocumentChunk {
    #[serde(flatten)]
    pub document: TaskDocument,
    pub offset: i64,
    pub total_chars: i64,
    pub truncated: bool,
    pub next_offset: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DocumentVersionMeta {
    pub version: i64,
    pub size: i64,
    pub agent_id: Option<Id>,
    pub agent_name: Option<String>,
    pub user_id: Option<Id>,
    pub user_name: Option<String>,
    pub created_at: Timestamp,
}

/// `POST /api/tasks/:id/documents`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AttachDocumentInput {
    pub name: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtask_id: Option<Id>,
}
pub fn validate_attach_document_input(v: &AttachDocumentInput) -> V {
    validate_document_name(&v.name)?;
    chk(&v.content, 1, usize::MAX, false)?;
    if v.content.len() > DOCUMENT_MAX_BYTES {
        return Err(format!(
            "content must be at most {DOCUMENT_MAX_BYTES} bytes (UTF-8)"
        ));
    }
    Ok(())
}
/// MCP `attach_document`: the content is capped at DOCUMENT_MCP_MAX_CHARS (same shape as `AttachDocumentInput`).
pub fn validate_attach_document_mcp_input(v: &AttachDocumentInput) -> V {
    validate_document_name(&v.name)?;
    chk(&v.content, 1, usize::MAX, false)?;
    if v.content.encode_utf16().count() > DOCUMENT_MCP_MAX_CHARS {
        return Err(format!(
            "content over {DOCUMENT_MCP_MAX_CHARS} chars: upload the file with the plugin script awm-doc.mjs instead"
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AttachDocumentResult {
    #[serde(flatten)]
    pub meta: DocumentMeta,
    pub unchanged: bool,
}

// ---------------------------------------------------------------------------
// Handoff summaries, checks, tips
// ---------------------------------------------------------------------------

pub const SUMMARY_TEXT_MAX: usize = 2000;
pub const SUMMARY_MAX_FILES: usize = 50;
pub const SUMMARY_FILE_MAX: usize = 500;
pub const HANDOFF_BRIEF_TEXT_MAX: usize = 300;
pub const REGISTER_HANDOFF_LIMIT: usize = 3;
pub const CLAIM_DEPENDENCY_HANDOFF_LIMIT: usize = 5;
pub const SUMMARY_OVERFLOW_MAX: usize = 20_000;

/// Per-task retro written with the handoff.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Retro {
    #[serde(default)]
    pub friction: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}
pub fn validate_retro(v: &Retro) -> V {
    chk_arr(v.friction.len(), 0, 20)?;
    v.friction.iter().try_for_each(|f| chk(f, 1, 500, true))?;
    chk_o(&v.notes, 0, 5000, true)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CheckKind {
    Test,
    Lint,
    Typecheck,
    Check,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CheckStatus {
    Passed,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CheckFailure {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RetriedPass {
    pub file: String,
    pub name: String,
}

/// Body of `POST /api/tasks/:id/checks` and MCP `report_check`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReportCheckInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtask_id: Option<Id>,
    pub kind: CheckKind,
    pub status: CheckStatus,
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<i64>,
    #[serde(default)]
    pub failures: Vec<CheckFailure>,
    #[serde(default)]
    pub retried_pass: Vec<RetriedPass>,
}
pub fn validate_report_check_input(v: &ReportCheckInput) -> V {
    chk(&v.command, 1, 1000, false)?;
    v.duration_ms.map_or(Ok(()), |n| chk_n(n, 0, i64::MAX))?;
    v.total.map_or(Ok(()), |n| chk_n(n, 0, i64::MAX))?;
    chk_arr(v.failures.len(), 0, 200)?;
    for f in &v.failures {
        chk_o(&f.file, 0, 500, false)?;
        chk(&f.name, 0, 500, false)?;
        chk_o(&f.message, 0, 2000, false)?;
    }
    chk_arr(v.retried_pass.len(), 0, 200)?;
    v.retried_pass
        .iter()
        .try_for_each(|r| chk(&r.file, 0, 500, false).and(chk(&r.name, 0, 500, false)))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskCheck {
    pub id: Id,
    pub task_id: Id,
    pub subtask_id: Option<Id>,
    pub agent_id: Option<Id>,
    pub kind: CheckKind,
    pub status: CheckStatus,
    pub command: String,
    pub duration_ms: Option<i64>,
    pub total: Option<i64>,
    pub failures: Vec<CheckFailure>,
    pub retried_pass: Vec<RetriedPass>,
    pub created_at: Timestamp,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FlakyTest {
    pub id: Id,
    pub project_id: Id,
    pub file: String,
    pub name: String,
    pub count: i64,
    pub first_seen: Timestamp,
    pub last_seen: Timestamp,
    pub task_ids: Vec<Id>,
}

/// `GET /api/projects/:id/flaky-tests`: page size (default 50, max 200).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListFlakyTestsQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<i64>,
}
pub fn validate_list_flaky_tests_query(v: &ListFlakyTestsQuery) -> V {
    v.limit.map_or(Ok(()), |n| chk_n(n, 1, 200))
}

// Features tips (migration 0083)
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TipsItem {
    pub label: String,
    pub count: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_ids: Option<Vec<Id>>,
    /// Set in the all-projects report.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<Id>,
}

pub const TIPS_SECTION_IDS: [&str; 7] = [
    "friction",
    "checks",
    "flaky",
    "budget",
    "overlaps",
    "path_conflicts",
    "auto_resume",
];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TipsSectionId {
    Friction,
    Checks,
    Flaky,
    Budget,
    Overlaps,
    PathConflicts,
    AutoResume,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TipsSection {
    pub id: TipsSectionId,
    pub title: String,
    pub items: Vec<TipsItem>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TipsTotals {
    pub checks: i64,
    pub check_failures: i64,
    pub flaky_tests: i64,
    pub retros: i64,
    pub warnings: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TipsReportData {
    pub window_start: Timestamp,
    pub window_end: Timestamp,
    pub totals: TipsTotals,
    pub sections: Vec<TipsSection>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TipsReport {
    pub id: Id,
    pub project_id: Option<Id>,
    /// `YYYY-MM-DD`.
    pub day: String,
    pub data: TipsReportData,
    pub markdown: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
/// `day` must match `^\d{4}-\d{2}-\d{2}$`.
pub fn validate_tips_report(v: &TipsReport) -> V {
    let b = v.day.as_bytes();
    if b.len() == 10
        && b.iter().enumerate().all(|(i, c)| {
            if i == 4 || i == 7 {
                *c == b'-'
            } else {
                c.is_ascii_digit()
            }
        })
    {
        Ok(())
    } else {
        Err("Invalid string: must match pattern /^\\d{4}-\\d{2}-\\d{2}$/".into())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TipsReportList {
    pub reports: Vec<TipsReport>,
}

fn summary_checks(
    changed: &str,
    files: &[String],
    remaining: &str,
    retro: &Option<Retro>,
    max: usize,
) -> V {
    chk(changed, 1, max, true)?;
    chk_arr(files.len(), 0, SUMMARY_MAX_FILES)?;
    files
        .iter()
        .try_for_each(|f| chk(f, 1, SUMMARY_FILE_MAX, true))?;
    chk(remaining, 0, max, true)?;
    retro.as_ref().map_or(Ok(()), validate_retro)
}

/// Handoff written by an agent (update_task / PATCH `summary`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SummaryInput {
    pub changed: String,
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub remaining: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retro: Option<Retro>,
}
pub fn validate_summary_input(v: &SummaryInput) -> V {
    summary_checks(
        &v.changed,
        &v.files,
        &v.remaining,
        &v.retro,
        SUMMARY_TEXT_MAX,
    )
}
/// `SummaryMcpInput`: same shape, `changed` / `remaining` up to SUMMARY_OVERFLOW_MAX.
pub type SummaryMcpInput = SummaryInput;
pub fn validate_summary_mcp_input(v: &SummaryMcpInput) -> V {
    summary_checks(
        &v.changed,
        &v.files,
        &v.remaining,
        &v.retro,
        SUMMARY_OVERFLOW_MAX,
    )
}

/// `update_task` result `summaryOverflow`: the document that holds the full handoff.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SummaryOverflow {
    pub document_id: String,
    pub name: String,
}

/// Stored handoff: the input plus author and time.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskSummary {
    pub changed: String,
    pub files: Vec<String>,
    pub remaining: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retro: Option<Retro>,
    pub agent_id: Option<Id>,
    pub agent_name: Option<String>,
    #[serde(default)]
    pub user_id: Option<Id>,
    #[serde(default)]
    pub user_name: Option<String>,
    pub created_at: Timestamp,
}

// Handoff feedback
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum HandoffFeedbackKind {
    Up,
    Down,
}
pub const HANDOFF_FEEDBACK_REASONS: [&str; 4] = ["unclear", "missing_files", "too_long", "other"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum HandoffFeedbackReason {
    Unclear,
    MissingFiles,
    TooLong,
    Other,
}
pub const HANDOFF_FEEDBACK_COMMENT_MAX: usize = 500;

/// `PUT /api/tasks/:id/handoff-feedback`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetHandoffFeedbackInput {
    pub kind: HandoffFeedbackKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<HandoffFeedbackReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}
pub fn validate_set_handoff_feedback_input(v: &SetHandoffFeedbackInput) -> V {
    chk_o(&v.comment, 0, HANDOFF_FEEDBACK_COMMENT_MAX, true)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HandoffFeedback {
    pub task_id: Id,
    pub handoff_created_at: Timestamp,
    pub kind: HandoffFeedbackKind,
    pub reason: Option<HandoffFeedbackReason>,
    pub comment: Option<String>,
    pub user_id: Option<Id>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HandoffReasonCount {
    pub reason: HandoffFeedbackReason,
    pub count: i64,
}

/// `ProjectMetrics.handoffFeedback`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HandoffFeedbackStats {
    pub up: i64,
    pub down: i64,
    pub top_reasons: Vec<HandoffReasonCount>,
}

/// Compact handoff of a task (register_agent recentHandoffs, claim_task, `/handoffs`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HandoffBrief {
    pub task_id: Id,
    pub title: String,
    pub status: Status,
    pub agent_name: Option<String>,
    #[serde(default)]
    pub user_name: Option<String>,
    pub created_at: Timestamp,
    pub changed: String,
    pub remaining: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskHandoff {
    pub id: Id,
    pub agent_id: Option<Id>,
    pub agent_name: Option<String>,
    pub user_name: Option<String>,
    pub created_at: Timestamp,
    pub changed: String,
    pub files: Vec<String>,
    pub remaining: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retro: Option<Retro>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum HandoffEventType {
    Claimed,
    Released,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskHandoffEvent {
    pub id: Id,
    #[serde(rename = "type")]
    pub event_type: HandoffEventType,
    pub agent_id: Option<Id>,
    pub agent_name: Option<String>,
    pub created_at: Timestamp,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskHandoffHistory {
    pub handoffs: Vec<TaskHandoff>,
    pub events: Vec<TaskHandoffEvent>,
}

fn default_handoffs_limit() -> i64 {
    5
}
/// `GET /api/projects/:id/handoffs?limit=`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListHandoffsQuery {
    #[serde(default = "default_handoffs_limit")]
    pub limit: i64,
}
pub fn validate_list_handoffs_query(v: &ListHandoffsQuery) -> V {
    chk_n(v.limit, 1, 20)
}

// PR link sources
pub const PR_LINK_SOURCES: [&str; 3] = ["manual", "key-match", "plugin"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub enum PrLinkSource {
    #[serde(rename = "manual")]
    Manual,
    #[serde(rename = "key-match")]
    KeyMatch,
    #[serde(rename = "plugin")]
    Plugin,
}
pub const PR_MATCHED_IN: [&str; 3] = ["branch", "title", "marker"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PrMatchedIn {
    Branch,
    Title,
    Marker,
}

/// `TaskDetail.prSources[]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PrSource {
    pub url: String,
    pub source: PrLinkSource,
    pub matched_key: Option<String>,
    pub matched_in: Option<PrMatchedIn>,
    pub linked_at: Timestamp,
}

/// `TaskDetail` = `TaskWithCounts` plus the detail-only fields.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskDetail {
    #[serde(flatten)]
    pub task: TaskWithCounts,
    pub notes: Option<String>,
    pub summary: Option<TaskSummary>,
    #[serde(default)]
    pub handoff_feedback: Option<HandoffFeedback>,
    pub files: Vec<String>,
    pub commits: Vec<String>,
    pub prs: Vec<String>,
    #[serde(default)]
    pub pr_sources: Vec<PrSource>,
    #[serde(default)]
    pub pr_statuses: Vec<PrStatus>,
    #[serde(default)]
    pub commit_meta: Vec<CommitMeta>,
    pub subtasks: Vec<Subtask>,
    pub criteria: Vec<Criterion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks: Option<Vec<TaskCheck>>,
    pub activity: Vec<Activity>,
    pub blocked_by_tasks: Vec<TaskRef>,
    pub blocks: Vec<TaskRef>,
    pub relations: Vec<TaskRelationRef>,
    pub questions: Vec<Question>,
    pub note_entries: Vec<NoteEntry>,
    pub note_entries_total: i64,
    pub comments: Vec<Comment>,
    pub comments_total: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_resume_attempts: Option<i64>,
    pub documents: Vec<DocumentMeta>,
    pub effort: Option<EffortTotals>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<TaskBudget>,
    pub actual_source: Option<ActualSource>,
    pub subtask_actual_minutes: BTreeMap<String, i64>,
    pub ancestors: Vec<TaskRef>,
    pub children: Vec<TaskRef>,
}

// ---------------------------------------------------------------------------
// Task relations
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskRelationEdge {
    pub task_id: Id,
    pub related_task_id: Id,
    pub kind: TaskRelationKind,
    pub created_at: Timestamp,
}

/// `POST /api/tasks/:id/relations` / MCP `link_tasks`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LinkTasksInput {
    pub kind: TaskRelationKind,
    pub targets: Vec<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub close: Option<bool>,
}
pub fn validate_link_tasks_input(v: &LinkTasksInput) -> V {
    chk_arr(v.targets.len(), 1, MAX_RELATION_TARGETS)?;
    if v.kind == "duplicates" && v.targets.len() != 1 {
        return Err("duplicates takes exactly one target (the original)".into());
    }
    if v.close.is_some() && v.kind != "duplicates" {
        return Err("close is only allowed with kind \"duplicates\"".into());
    }
    Ok(())
}

/// MCP `unlink_tasks`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UnlinkTasksInput {
    pub targets: Vec<Id>,
}
pub fn validate_unlink_tasks_input(v: &UnlinkTasksInput) -> V {
    chk_arr(v.targets.len(), 1, MAX_RELATION_TARGETS)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LinkTasksResult {
    pub task_id: Id,
    pub relations: Vec<TaskRelationRef>,
    pub added: i64,
    pub removed: i64,
    pub closed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RelationChange {
    pub task_id: Id,
    pub title: String,
    pub relation: TaskRelationSide,
}

/// Payload of `task.relations_changed`; `mirror` is only ever `true` when present.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskRelationsChangedPayload {
    pub added: Vec<RelationChange>,
    pub removed: Vec<RelationChange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mirror: Option<bool>,
}

// ---------------------------------------------------------------------------
// Inputs (shared by MCP tools and REST)
// ---------------------------------------------------------------------------

/// Project key: trimmed + uppercased, 2-10 letters/digits starting with a letter.
fn chk_project_key(s: &str) -> V {
    let k = s.trim().to_uppercase();
    let b = k.as_bytes();
    if (2..=10).contains(&b.len())
        && b[0].is_ascii_uppercase()
        && b.iter()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    {
        Ok(())
    } else {
        Err("Project key must be 2-10 letters/digits starting with a letter".into())
    }
}
/// `owner/repo` (github.com).
fn chk_github_repo(s: &str) -> V {
    let t = s.trim();
    let re = regex::Regex::new(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})/[A-Za-z0-9._-]{1,100}$")
        .expect("static regex");
    if re.is_match(t) && !t.ends_with("/.") && !t.ends_with("/..") {
        Ok(())
    } else {
        Err("githubRepo must be \"owner/repo\"".into())
    }
}
/// `RepoUrl`: http(s) URL, max 500.
fn chk_repo_url(s: &str) -> V {
    if !(s.starts_with("http://") || s.starts_with("https://"))
        || s.len() <= 8
        || s.contains(char::is_whitespace)
    {
        return Err("Invalid URL".into());
    }
    chk(s, 0, 500, false)
}
fn chk_budget(b: f64) -> V {
    if b.is_finite() && b > 0.0 {
        Ok(())
    } else {
        Err("Too small: expected number to be >0".into())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectInput {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github_repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}
pub fn validate_create_project_input(v: &CreateProjectInput) -> V {
    chk(&v.name, 1, 200, false)?;
    v.key.as_deref().map_or(Ok(()), chk_project_key)?;
    chk_o(&v.root_path, 0, 1000, false)?;
    v.repo_url.as_deref().map_or(Ok(()), chk_repo_url)?;
    v.github_repo.as_deref().map_or(Ok(()), chk_github_repo)?;
    chk_o(&v.description, 0, 5000, false)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProjectInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub root_path: Patch<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_paths: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub repo_url: Patch<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub github_repo: Patch<String>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Patch<String>,
    /// Replaces the Definition of Done (item texts in order).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition_of_done: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_cleanup: Option<AgentCleanupPatchInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_resume: Option<UpdateAutoResumeInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wip_limit: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_required: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub require_criteria: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gates: Option<ProjectGatesPatchInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_merge_action: Option<PrMergeAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_trace: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_key_match: Option<bool>,
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub budget_usd: Patch<f64>,
}
pub fn validate_update_project_input(v: &UpdateProjectInput) -> V {
    chk_o(&v.name, 1, 200, false)?;
    v.key.as_deref().map_or(Ok(()), chk_project_key)?;
    chk_p(&v.root_path, 0, 1000, false)?;
    if let Some(r) = &v.root_paths {
        chk_arr(r.len(), 0, ROOT_PATHS_MAX)?;
        r.iter().try_for_each(|p| chk(p, 0, 1000, false))?;
    }
    if let Some(Some(u)) = &v.repo_url {
        chk_repo_url(u)?;
    }
    if let Some(Some(g)) = &v.github_repo {
        chk_github_repo(g)?;
    }
    chk_p(&v.description, 0, 5000, false)?;
    if let Some(d) = &v.definition_of_done {
        chk_texts(d, MAX_DOD_ITEMS, DOD_ITEM_TEXT_MAX)?;
        let lower: std::collections::HashSet<_> =
            d.iter().map(|t| t.trim().to_lowercase()).collect();
        if lower.len() != d.len() {
            return Err("Definition of done items must be unique (case-insensitive)".into());
        }
    }
    v.wip_limit.map_or(Ok(()), |n| chk_n(n, 0, WIP_LIMIT_MAX))?;
    v.budget_usd.flatten().map_or(Ok(()), chk_budget)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterAgentInput {
    pub name: String,
    pub project: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<i64>,
    /// absent = keep the stored role, null = clear it.
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub role: Patch<AgentRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_agent_id: Option<String>,
}
pub fn validate_register_agent_input(v: &RegisterAgentInput) -> V {
    chk(&v.name, 1, 200, false)?;
    chk(&v.project, 1, 200, false)?;
    chk_o(&v.root_path, 0, 1000, false)?;
    chk_o(&v.session_label, 0, 200, false)?;
    v.protocol_version.map_or(Ok(()), |n| chk_n(n, 0, 1000))?;
    chk_o(&v.repo_url, 0, 500, true)?;
    chk_o(&v.parent_agent_id, 1, 200, false)
}

/// A live custom field as `register_agent` lists it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FieldBrief {
    pub name: String,
    #[serde(rename = "type")]
    pub field_type: FieldType,
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
}

// ---------------------------------------------------------------------------
// Agent credentials
// ---------------------------------------------------------------------------

pub const AGENT_AUTH_MODES: [&str; 3] = ["off", "warn", "on"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AgentAuthMode {
    Off,
    Warn,
    On,
}
pub const AGENT_AUTH_OUTCOMES: [&str; 4] = ["ok", "missing", "mismatch", "legacy"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AgentAuthOutcome {
    Ok,
    Missing,
    Mismatch,
    Legacy,
}
pub const AGENT_CREDENTIAL_STATES: [&str; 3] = ["issued", "kept", "withheld"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AgentCredentialState {
    Issued,
    Kept,
    Withheld,
}
/// REST / MCP request header carrying the acting agent's secret.
pub const AGENT_SECRET_HEADER: &str = "x-awm-agent-secret";
/// Shape of an issued agent secret: 16 random bytes, base64url (22 characters).
pub const AGENT_SECRET_RE: &str = r"^[A-Za-z0-9_-]{22}$";

/// Credential fields of the register results.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentCredentialFields {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_credential: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<AgentCredentialState>,
}

/// Result of the `register_agent` MCP tool.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterAgentResult {
    pub agent_id: Id,
    pub project_id: Id,
    pub project_name: String,
    pub role: Option<AgentRole>,
    #[serde(default)]
    pub parent_agent_id: Option<Id>,
    pub paused: bool,
    pub pause_reason: Option<String>,
    pub stop_requested: bool,
    pub stop_reason: Option<String>,
    pub protocol_version: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_notice: Option<String>,
    pub claimable_tasks: Vec<TaskWithCounts>,
    pub other_open_count: i64,
    pub unread_messages: i64,
    pub live_agents: Vec<AgentRef>,
    pub recent_handoffs: Vec<HandoffBrief>,
    pub project_notes: Option<ProjectNotesShort>,
    pub decisions: Option<ProjectDecisionsShort>,
    pub templates: Vec<String>,
    pub milestones: Vec<String>,
    pub labels: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_types: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fields: Option<Vec<FieldBrief>>,
    pub definition_of_done: Vec<DodItem>,
    pub review_required: bool,
    #[serde(default)]
    pub require_criteria: bool,
    #[serde(default)]
    pub tool_trace: bool,
    pub gates: ProjectGates,
    pub users: Vec<String>,
    #[serde(flatten)]
    pub credentials: AgentCredentialFields,
}

// Tool-call trace
pub const TOOL_CALL_SUMMARY_MAX: usize = 120;
pub const TOOL_CALLS_PER_AGENT: usize = 50;
pub const TOOL_CALL_STATUSES: [&str; 2] = ["ok", "error"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ToolCallStatus {
    Ok,
    Error,
}

/// `z.iso.datetime({ offset: true })`.
fn chk_datetime(s: &str) -> V {
    let re =
        regex::Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$")
            .expect("static regex");
    if re.is_match(s) && chk_date(&s[..10]).is_ok() {
        Ok(())
    } else {
        Err("Invalid ISO datetime".into())
    }
}
/// A longer tool-call `summary` is cut, not rejected.
pub fn truncate_tool_call_summary(s: &str) -> String {
    s.chars().take(TOOL_CALL_SUMMARY_MAX).collect()
}

/// One finished tool call as the plugin hook sends it (unknown keys are ignored).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallInput {
    pub tool: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub ms: Option<i64>,
    pub status: ToolCallStatus,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_use_id: Option<String>,
}
pub fn validate_tool_call_input(v: &ToolCallInput) -> V {
    chk(&v.tool, 1, 200, true)?;
    v.ms.map_or(Ok(()), |n| chk_n(n, 0, 86_400_000))?;
    chk_datetime(&v.at)?;
    chk_o(&v.tool_use_id, 1, 200, false)
}

/// `POST /api/agents/:id/tool-calls/start` (PreToolUse).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallStartInput {
    pub tool_use_id: String,
    pub tool: String,
    #[serde(default)]
    pub summary: String,
    pub at: String,
}
pub fn validate_tool_call_start_input(v: &ToolCallStartInput) -> V {
    chk(&v.tool_use_id, 1, 200, false)?;
    chk(&v.tool, 1, 200, true)?;
    chk_datetime(&v.at)
}

/// `POST /api/agents/:id/tool-calls`: one batch (1..50 calls, oldest first).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallsBatch {
    pub calls: Vec<ToolCallInput>,
}
pub fn validate_tool_calls_batch(v: &ToolCallsBatch) -> V {
    chk_arr(v.calls.len(), 1, TOOL_CALLS_PER_AGENT)?;
    v.calls.iter().try_for_each(validate_tool_call_input)
}

/// A stored call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    pub id: String,
    pub tool: String,
    pub summary: String,
    pub ms: Option<i64>,
    pub status: ToolCallStatus,
    pub at: Timestamp,
    #[serde(default)]
    pub tool_use_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunningToolCall {
    pub tool_use_id: String,
    pub tool: String,
    pub summary: String,
    pub at: Timestamp,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallsResult {
    pub agent_id: Id,
    pub enabled: bool,
    pub calls: Vec<ToolCall>,
    #[serde(default)]
    pub running: Vec<RunningToolCall>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallsPostResult {
    #[serde(flatten)]
    pub result: ToolCallsResult,
    pub accepted: i64,
}

/// `POST /api/agents/:id/secret`: a new secret for the agent, returned once.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RotateAgentSecretResult {
    pub agent_id: Id,
    pub agent_secret: String,
    pub agent_credential: String,
}

/// Only `file_overlap` exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OverlapKind {
    FileOverlap,
}

/// A file-overlap warning (AWM-578).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OverlapWarning {
    pub kind: OverlapKind,
    pub other_task_id: Id,
    pub other_key: String,
    pub other_title: String,
    pub other_status: Status,
    pub files: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskDetailWithWarnings {
    #[serde(flatten)]
    pub detail: TaskDetail,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warnings: Option<Vec<OverlapWarning>>,
}

/// `POST /api/tasks/:id/claim` response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClaimTaskResult {
    #[serde(flatten)]
    pub detail: TaskDetail,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wip_warning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warnings: Option<Vec<OverlapWarning>>,
}

/// `claim_task`: agentId is required.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClaimTaskInput {
    pub agent_id: Id,
}

/// `release_task`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseTaskInput {
    pub agent_id: Id,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}
pub fn validate_release_task_input(v: &ReleaseTaskInput) -> V {
    chk_o(&v.note, 1, 20000, false)
}

/// `POST /api/tasks/:id/release` body (`ReleaseTaskInput` without agentId).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseTaskBody {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}
pub fn validate_release_task_body(v: &ReleaseTaskBody) -> V {
    chk_o(&v.note, 1, 20000, false)
}

pub const DUE_FILTERS: [&str; 4] = ["overdue", "soon", "none", "any"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DueFilter {
    Overdue,
    Soon,
    None,
    Any,
}

/// One value of the `fields` filter of `list_tasks`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum FieldFilterValue {
    Bool(bool),
    Number(f64),
    Text(String),
    Options(Vec<String>),
}

fn default_list_limit() -> i64 {
    25
}
fn default_true() -> bool {
    true
}

/// MCP `list_tasks`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListTasksInput {
    pub project_id: Id,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<Status>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_archived: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_done: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub milestone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<Priority>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<AgentRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due: Option<DueFilter>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fields: Option<BTreeMap<String, FieldFilterValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sprint: Option<String>,
    #[serde(default = "default_list_limit")]
    pub limit: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default = "default_true")]
    pub compact: bool,
}
pub fn validate_list_tasks_input(v: &ListTasksInput) -> V {
    chk_o(&v.milestone, 1, 50, true)?;
    chk_o(&v.label, 1, 40, true)?;
    chk_o(&v.app_type, 1, 40, true)?;
    chk_o(&v.parent_id, 1, 50, true)?;
    if let Some(f) = &v.fields {
        for (k, val) in f {
            chk(k, 1, 60, true)?;
            match val {
                FieldFilterValue::Text(s) => chk(s, 0, 200, false)?,
                FieldFilterValue::Options(o) => {
                    chk_arr(o.len(), 1, MAX_FIELD_OPTIONS)?;
                    o.iter().try_for_each(|s| chk(s, 0, 100, false))?;
                }
                _ => {}
            }
        }
        if f.len() > FIELD_FILTER_MAX {
            return Err(format!("at most {FIELD_FILTER_MAX} field filters"));
        }
    }
    v.sprint.as_deref().map_or(Ok(()), validate_sprint_ref)?;
    chk_n(v.limit, 1, 200)?;
    chk_o(&v.cursor, 0, 1000, false)
}

// ---------------------------------------------------------------------------
// Soft delete
// ---------------------------------------------------------------------------

/// MCP `restore_task`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RestoreTaskInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtask_id: Option<Id>,
}

/// A deleted subtask of a live task, with its task's title.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeletedSubtask {
    #[serde(flatten)]
    pub subtask: Subtask,
    pub task_title: String,
}

/// `GET /api/projects/:id/trash`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Trash {
    pub tasks: Vec<TaskWithCounts>,
    pub subtasks: Vec<DeletedSubtask>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrashCounts {
    pub tasks: i64,
    pub subtasks: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct StatusCounts {
    pub todo: i64,
    pub in_progress: i64,
    pub in_review: i64,
    pub done: i64,
    pub blocked: i64,
}

/// `GET /api/projects/:id/counts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCounts {
    pub trash: TrashCounts,
    pub archived: i64,
    pub by_status: StatusCounts,
}

/// Max (and default) `activity` entries on a TaskDetail.
pub const TASK_DETAIL_ACTIVITY_LIMIT: i64 = 50;

/// `GET /api/tasks/:id?includeDeleted=true&activityLimit=` (parsed form; empty query values = absent).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GetTaskQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_deleted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity_limit: Option<i64>,
}
pub fn validate_get_task_query(v: &GetTaskQuery) -> V {
    v.activity_limit
        .map_or(Ok(()), |n| chk_n(n, 0, TASK_DETAIL_ACTIVITY_LIMIT))
}

// ---------------------------------------------------------------------------
// Archiving
// ---------------------------------------------------------------------------

pub const DEFAULT_ARCHIVE_AFTER_DAYS: i64 = 14;

/// `POST /api/projects/:id/archive-done`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveDoneInput {
    pub older_than_days: i64,
}
pub fn validate_archive_done_input(v: &ArchiveDoneInput) -> V {
    chk_n(v.older_than_days, 0, 3650)
}

/// `GET /api/projects` / MCP `list_projects` item.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWithCounts {
    #[serde(flatten)]
    pub project: Project,
    pub task_counts: TaskCounts,
    pub archived_count: i64,
    pub open_questions: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_count: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orphaned_count: Option<i64>,
}

// ---------------------------------------------------------------------------
// Task list filters
// ---------------------------------------------------------------------------

pub const TASK_FILTER_Q_MAX: usize = 200;
/// Whitespace-separated search terms beyond this many are ignored.
pub const TASK_FILTER_MAX_TERMS: usize = 5;
/// Max length of the `fields` filter param.
pub const FIELD_FILTER_PARAM_MAX: usize = 1000;

pub const TASK_LIST_VIEWS: [&str; 2] = ["card", "graph"];
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskListView {
    Card,
    Graph,
}

/// `GET /api/projects/:id/fields?includeArchived=` (parsed form).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListFieldsQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_archived: Option<bool>,
}

/// One clause of the `fields` task filter.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "op", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum FieldFilterClause {
    None {
        field_id: Id,
    },
    Any {
        field_id: Id,
    },
    In {
        field_id: Id,
        values: Vec<Id>,
    },
    Bool {
        field_id: Id,
        bool: bool,
    },
    Range {
        field_id: Id,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max: Option<String>,
    },
}
pub fn validate_field_filter_clause(c: &FieldFilterClause) -> V {
    match c {
        FieldFilterClause::In { values, .. } => chk_arr(values.len(), 1, MAX_FIELD_OPTIONS),
        FieldFilterClause::Range { min, max, .. } => {
            chk_o(min, 1, usize::MAX, false).and(chk_o(max, 1, usize::MAX, false))
        }
        _ => Ok(()),
    }
}

/// Result of `parseFieldFilters`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub enum ParseFieldFiltersResult {
    Ok { clauses: Vec<FieldFilterClause> },
    Err { error: String },
}

/// `none`, or a list of ids (label / app type filter).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum NoneOrIds {
    Ids(Vec<Id>),
    None(NoneTag),
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub enum NoneTag {
    #[serde(rename = "none")]
    None,
}

/// `GET /api/projects/:id/tasks` filters, parsed form (status / priority lists deduplicated, dates in UTC ISO form).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskFilter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<Vec<Status>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub q: Option<String>,
    /// An agent id, or `none`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// A milestone id, or `none`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub milestone: Option<String>,
    /// A sprint id, `none` or `active`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<Vec<Priority>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<NoneOrIds>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_type: Option<NoneOrIds>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<AgentRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fields: Option<Vec<FieldFilterClause>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_archived: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted: Option<bool>,
    /// A task id, or `none`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epic: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due: Option<DueFilter>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub today: Option<String>,
}

fn chk_ids_filter(f: &Option<NoneOrIds>, max: usize, name: &str, what: &str) -> V {
    if let Some(NoneOrIds::Ids(ids)) = f {
        chk_arr(ids.len(), 1, max)?;
        if ids.iter().any(|i| i == "none") && ids.len() != 1 {
            return Err(format!("{name} 'none' cannot be combined with {what}"));
        }
    }
    Ok(())
}

pub fn validate_task_filter(f: &TaskFilter) -> V {
    chk_o(&f.q, 1, TASK_FILTER_Q_MAX, true)?;
    chk_ids_filter(&f.label, MAX_LABELS_PER_TASK, "label", "label ids")?;
    chk_ids_filter(
        &f.app_type,
        MAX_APP_TYPES_PER_PROJECT,
        "appType",
        "app type ids",
    )?;
    if let Some(c) = &f.fields {
        chk_arr(c.len(), 0, FIELD_FILTER_MAX)?;
        c.iter().try_for_each(validate_field_filter_clause)?;
    }
    chk_date_o(&f.today)?;
    match (&f.updated_from, &f.updated_to) {
        (Some(a), Some(b)) if a > b => Err("updatedFrom must be <= updatedTo".into()),
        _ => Ok(()),
    }
}

/// `GET /api/projects/:id/tasks` query: the filters plus the optional `view`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskListQuery {
    #[serde(flatten)]
    pub filter: TaskFilter,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view: Option<TaskListView>,
}
pub fn validate_task_list_query(q: &TaskListQuery) -> V {
    validate_task_filter(&q.filter)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::de::DeserializeOwned;
    use serde_json::json;

    fn rt<T: Serialize + DeserializeOwned + PartialEq + std::fmt::Debug>(v: Value) -> T {
        let t: T = serde_json::from_value(v.clone()).expect("deserialize");
        assert_eq!(serde_json::to_value(&t).expect("serialize"), v);
        t
    }

    #[test]
    fn templates() {
        let t: TaskTemplate = rt(json!({
            "id":"t1","projectId":"p1","name":"Release","description":null,"subtasks":["a"],
            "steps":[{"title":"a","estimate":"S","model":null}],"labels":[],"taskDescription":null,
            "criteria":[],"params":[{"name":"ver","required":true}],"verification":[],"priority":null,
            "estimate":null,"createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z"
        }));
        assert!(t.params[0].required);
        let c: CreateTemplateInput = serde_json::from_value(
            json!({"name":"x","subtasks":["a",{"title":"b","estimate":30}]}),
        )
        .unwrap();
        assert!(validate_create_template_input(&c).is_ok());
        assert_eq!(c.subtasks[0].clone().into_step().estimate, None);
        let empty: CreateTemplateInput =
            serde_json::from_value(json!({"name":"x","subtasks":[]})).unwrap();
        assert_eq!(
            validate_create_template_input(&empty).unwrap_err(),
            "Too small: expected array to have >=1 items"
        );
        let long: CreateTemplateInput =
            serde_json::from_value(json!({"name":"n".repeat(51),"subtasks":["a"]})).unwrap();
        assert_eq!(
            validate_create_template_input(&long).unwrap_err(),
            "Too big: expected string to have <=50 characters"
        );
        let p: TemplateParam = serde_json::from_value(json!({"name":"1bad"})).unwrap();
        assert!(validate_template_param(&p).is_err());
        let dup = vec![
            TemplateParam {
                name: "a".into(),
                description: None,
                default: None,
                required: false
            };
            2
        ];
        assert_eq!(
            validate_template_params(&dup).unwrap_err(),
            "Parameter names must be unique"
        );
        let u: UpdateTemplateInput = serde_json::from_value(json!({"description":null})).unwrap();
        assert_eq!(u.description, Some(None));
        assert_eq!(u.priority, None);
    }

    #[test]
    fn milestones_and_forecast() {
        let m: MilestoneWithCounts = rt(json!({
            "id":"m1","projectId":"p","name":"v1","description":null,"dueDate":"2026-02-01",
            "createdAt":"c","updatedAt":"u",
            "taskCounts":{"total":3,"todo":1,"in_progress":1,"in_review":0,"done":1,"blocked":0}
        }));
        assert_eq!(m.task_counts.in_progress, 1);
        let bad = CreateMilestoneInput {
            name: "v".into(),
            description: None,
            due_date: Some("2026-02-30".into()),
            app_type_id: None,
            app_type: None,
        };
        assert_eq!(
            validate_create_milestone_input(&bad).unwrap_err(),
            "Invalid ISO date"
        );
        let f: MilestoneForecast = serde_json::from_value(json!({
            "milestoneId":"m1","name":"v1","dueDate":null,"points":[{"date":"2026-01-01","total":1,"open":1,"done":0}],
            "ideal":null,"velocityPerDay":0.5,"open":1,"etaDate":null,"risk":"at_risk","uncertain":true,"generatedAt":"g"
        }))
        .unwrap();
        assert_eq!(f.risk, MilestoneRisk::AtRisk);
        assert!(f.intraday.is_none());
    }

    #[test]
    fn sprints() {
        let s: SprintWithStats = rt(json!({
            "id":"s","projectId":"p","name":"S1","goal":null,"startDate":"2026-01-01","endDate":"2026-01-14",
            "state":"active","startedAt":null,"completedAt":null,"capacityHours":null,"createdAt":"c","updatedAt":"u",
            "stats":{"total":1,"done":0,"open":1,"estimatedMinutes":60,"doneMinutes":0,"unestimated":0},
            "completedStats":null
        }));
        assert_eq!(s.sprint.state, SprintState::Active);
        let r = CreateSprintInput {
            name: "Backlog".into(),
            goal: None,
            start_date: None,
            end_date: None,
            capacity_hours: None,
        };
        assert_eq!(
            validate_create_sprint_input(&r).unwrap_err(),
            "sprint name cannot be none / active / backlog"
        );
        let r = CreateSprintInput {
            name: "S".into(),
            goal: None,
            start_date: Some("2026-02-02".into()),
            end_date: Some("2026-02-01".into()),
            capacity_hours: Some(0.0),
        };
        assert_eq!(
            validate_create_sprint_input(&r).unwrap_err(),
            "Too small: expected number to be >0"
        );
        let c = CompleteSprintInput {
            open_tasks: SprintCarryOver::Move,
            to_sprint_id: None,
        };
        assert_eq!(
            validate_complete_sprint_input(&c).unwrap_err(),
            "toSprintId is required when openTasks is move"
        );
    }

    #[test]
    fn schedules() {
        let c: CreateScheduleInput =
            serde_json::from_value(json!({"name":"daily","cron":"0 9 * * *","title":"Standup"}))
                .unwrap();
        assert!(validate_create_schedule_input(&c).is_ok());
        let bad = CreateScheduleInput {
            title: "t".repeat(SCHEDULE_TITLE_MAX + 1),
            ..c
        };
        assert!(validate_create_schedule_input(&bad).is_err());
        let s: SetScheduleInput =
            serde_json::from_value(json!({"projectId":"p","name":"n","milestone":null})).unwrap();
        assert_eq!(s.milestone, Some(None));
    }

    #[test]
    fn decisions() {
        let d: Decision = rt(json!({
            "id":"d","projectId":"p","number":1,"title":"t","context":null,"decision":"x","consequences":null,
            "status":"proposed","supersedesId":null,"supersedesNumber":null,"supersededById":null,"supersededByNumber":null,
            "taskId":null,"taskTitle":null,"agentId":null,"agentName":null,"userId":null,"userName":null,
            "createdAt":"c","updatedAt":"u","decidedAt":null,"votes":{"for":2,"against":0,"mine":"for"}
        }));
        assert_eq!(d.votes.for_, 2);
        let v: VoteDecisionInput =
            serde_json::from_value(json!({"projectId":"p","number":0,"vote":"none"})).unwrap();
        assert_eq!(v.vote, VoteChoice::None);
        assert_eq!(
            validate_vote_decision_input(&v).unwrap_err(),
            "Too small: expected number to be >=1"
        );
        let p: ProposeDecisionInput =
            serde_json::from_value(json!({"projectId":"p","title":"  ","decision":"x"})).unwrap();
        assert_eq!(
            validate_propose_decision_input(&p).unwrap_err(),
            "Too small: expected string to have >=1 characters"
        );
    }

    #[test]
    fn comments_and_documents() {
        let c: Comment = rt(json!({
            "id":"c","taskId":"t","parentCommentId":null,"body":"hi @bob","agentId":null,"agentName":null,"userId":null,
            "userName":null,"createdAt":"x","editedAt":null,"deletedAt":null,
            "mentions":[{"kind":"user","id":"u","name":"bob"}],"reactions":[]
        }));
        let r: AddCommentResult = serde_json::from_value(json!({
            "id":"c","taskId":"t","parentCommentId":null,"body":"b","agentId":null,"agentName":null,"userId":null,
            "userName":null,"createdAt":"x","editedAt":null,"deletedAt":null,"mentions":[],"reactions":[],"unresolvedMentions":["@z"]
        }))
        .unwrap();
        assert_eq!(r.unresolved_mentions, vec!["@z"]);
        assert_eq!(c.mentions[0].kind, MentionKind::User);
        let q: ListCommentsQuery = serde_json::from_value(json!({})).unwrap();
        assert_eq!(q.limit, 50);
        assert!(
            validate_list_comments_query(&ListCommentsQuery {
                before_id: None,
                limit: 201
            })
            .is_err()
        );
        assert!(
            validate_add_comment_input(&AddCommentInput {
                body: "  ".into(),
                parent_comment_id: None
            })
            .is_err()
        );
        assert!(validate_document_name("notes.MD").is_ok());
        assert!(validate_document_name("a/b.md").is_err());
        let big = AttachDocumentInput {
            name: "a.md".into(),
            content: "x".repeat(DOCUMENT_MAX_BYTES + 1),
            subtask_id: None,
        };
        assert_eq!(
            validate_attach_document_input(&big).unwrap_err(),
            "content must be at most 262144 bytes (UTF-8)"
        );
        let mcp = AttachDocumentInput {
            content: "x".repeat(DOCUMENT_MCP_MAX_CHARS + 1),
            ..big
        };
        assert!(
            validate_attach_document_mcp_input(&mcp)
                .unwrap_err()
                .starts_with("content over 20000 chars")
        );
        let g: GetDocumentMcpInput = serde_json::from_value(json!({"documentId":"d"})).unwrap();
        assert_eq!((g.offset, g.max_chars), (0, 60_000));
    }

    #[test]
    fn handoffs_and_checks() {
        let s: SummaryInput = serde_json::from_value(json!({"changed":"did it"})).unwrap();
        assert!(s.files.is_empty() && s.remaining.is_empty());
        assert!(validate_summary_input(&s).is_ok());
        let long = SummaryInput {
            changed: "x".repeat(2001),
            ..s.clone()
        };
        assert!(validate_summary_input(&long).is_err());
        assert!(validate_summary_mcp_input(&long).is_ok());
        let t: TaskSummary = serde_json::from_value(json!({"changed":"c","files":[],"remaining":"","agentId":null,"agentName":null,"createdAt":"x"})).unwrap();
        assert_eq!(t.user_id, None);
        let ck: ReportCheckInput =
            serde_json::from_value(json!({"kind":"test","status":"failed","command":"pnpm test"}))
                .unwrap();
        assert!(ck.failures.is_empty() && ck.retried_pass.is_empty());
        let empty = ReportCheckInput {
            command: String::new(),
            ..ck
        };
        assert!(validate_report_check_input(&empty).is_err());
        let src: PrSource = rt(
            json!({"url":"u","source":"key-match","matchedKey":"AWM-1","matchedIn":"branch","linkedAt":"x"}),
        );
        assert_eq!(src.source, PrLinkSource::KeyMatch);
        let h: ListHandoffsQuery = serde_json::from_value(json!({})).unwrap();
        assert_eq!(h.limit, 5);
        let ev: TaskHandoffEvent =
            rt(json!({"id":"i","type":"claimed","agentId":null,"agentName":null,"createdAt":"x"}));
        assert_eq!(ev.event_type, HandoffEventType::Claimed);
    }

    #[test]
    fn relations() {
        let dup = LinkTasksInput {
            kind: "duplicates".into(),
            targets: vec!["a".into(), "b".into()],
            close: None,
        };
        assert_eq!(
            validate_link_tasks_input(&dup).unwrap_err(),
            "duplicates takes exactly one target (the original)"
        );
        let rel = LinkTasksInput {
            kind: "relates".into(),
            targets: vec!["a".into()],
            close: Some(true),
        };
        assert!(validate_link_tasks_input(&rel).is_err());
        let ok = LinkTasksInput {
            kind: "duplicates".into(),
            targets: vec!["a".into()],
            close: Some(true),
        };
        assert!(validate_link_tasks_input(&ok).is_ok());
    }

    #[test]
    fn task_detail_flattens_the_base_task() {
        let v = json!({
            "id":"t","title":"T","status":"todo",
            "notes":null,"summary":null,"handoffFeedback":null,"files":[],"commits":[],"prs":[],"prSources":[],
            "prStatuses":[],"commitMeta":[],"subtasks":[],"criteria":[],"activity":[],"blockedByTasks":[],"blocks":[],
            "relations":[],"questions":[],"noteEntries":[],"noteEntriesTotal":0,"comments":[],"commentsTotal":0,
            "documents":[],"effort":null,"actualSource":null,"subtaskActualMinutes":{"s1":5},"ancestors":[],"children":[]
        });
        let d: TaskDetail = serde_json::from_value(v.clone()).unwrap();
        assert_eq!(d.task["title"], "T");
        assert_eq!(d.subtask_actual_minutes["s1"], 5);
        assert_eq!(serde_json::to_value(&d).unwrap(), v);
    }

    #[test]
    fn project_and_agent_inputs() {
        let p: CreateProjectInput =
            serde_json::from_value(json!({"name":"AWM","key":"a"})).unwrap();
        assert_eq!(
            validate_create_project_input(&p).unwrap_err(),
            "Project key must be 2-10 letters/digits starting with a letter"
        );
        let u: UpdateProjectInput =
            serde_json::from_value(json!({"wipLimit":101,"budgetUsd":null})).unwrap();
        assert_eq!(u.budget_usd, Some(None));
        assert_eq!(
            validate_update_project_input(&u).unwrap_err(),
            "Too big: expected number to be <=100"
        );
        let dod: UpdateProjectInput =
            serde_json::from_value(json!({"definitionOfDone":["A","a"]})).unwrap();
        assert!(
            validate_update_project_input(&dod)
                .unwrap_err()
                .contains("unique")
        );
        let r: RegisterAgentInput = serde_json::from_value(
            json!({"name":"a","project":"p","role":null,"protocolVersion":1001}),
        )
        .unwrap();
        assert_eq!(r.role, Some(None));
        assert!(validate_register_agent_input(&r).is_err());
        let tc: ToolCallInput = serde_json::from_value(
            json!({"tool":"Bash","status":"ok","at":"2026-01-01T00:00:00Z","extra":1}),
        )
        .unwrap();
        assert_eq!(tc.summary, "");
        assert!(validate_tool_call_input(&tc).is_ok());
        assert_eq!(
            truncate_tool_call_summary(&"y".repeat(500)).len(),
            TOOL_CALL_SUMMARY_MAX
        );
        let none = ToolCallsBatch { calls: vec![] };
        assert!(validate_tool_calls_batch(&none).is_err());
    }

    #[test]
    fn list_tasks_and_filters() {
        let l: ListTasksInput = serde_json::from_value(
            json!({"projectId":"p","fields":{"f":["a","b"],"g":true,"h":3}}),
        )
        .unwrap();
        assert_eq!((l.limit, l.compact), (25, true));
        assert!(validate_list_tasks_input(&l).is_ok());
        let bad: ListTasksInput =
            serde_json::from_value(json!({"projectId":"p","limit":0})).unwrap();
        assert_eq!(
            validate_list_tasks_input(&bad).unwrap_err(),
            "Too small: expected number to be >=1"
        );
        let c: FieldFilterClause = rt(json!({"fieldId":"f","op":"range","min":"1"}));
        assert!(matches!(c, FieldFilterClause::Range { .. }));
        let f: TaskListQuery =
            rt(json!({"label":"none","appType":["a","b"],"view":"card","due":"overdue"}));
        assert_eq!(f.filter.label, Some(NoneOrIds::None(NoneTag::None)));
        assert!(validate_task_list_query(&f).is_ok());
        let mixed: TaskFilter = serde_json::from_value(json!({"label":["none","x"]})).unwrap();
        assert_eq!(
            validate_task_filter(&mixed).unwrap_err(),
            "label 'none' cannot be combined with label ids"
        );
        let range: TaskFilter = serde_json::from_value(json!({"updatedFrom":"2026-02-01T00:00:00.000Z","updatedTo":"2026-01-01T00:00:00.000Z"})).unwrap();
        assert_eq!(
            validate_task_filter(&range).unwrap_err(),
            "updatedFrom must be <= updatedTo"
        );
        let a: ArchiveDoneInput = serde_json::from_value(json!({"olderThanDays":4000})).unwrap();
        assert!(validate_archive_done_input(&a).is_err());
        let pc: ProjectCounts = rt(
            json!({"trash":{"tasks":1,"subtasks":0},"archived":2,"byStatus":{"todo":1,"in_progress":0,"in_review":0,"done":0,"blocked":0}}),
        );
        assert_eq!(pc.archived, 2);
    }

    #[test]
    fn tips_report() {
        let r: TipsReport = rt(json!({
            "id":"r","projectId":null,"day":"2026-01-01","markdown":"m","createdAt":"c","updatedAt":"u",
            "data":{"windowStart":"a","windowEnd":"b","totals":{"checks":1,"checkFailures":0,"flakyTests":0,"retros":0,"warnings":0},
                    "sections":[{"id":"path_conflicts","title":"t","items":[{"label":"l","count":1}]}]}
        }));
        assert!(validate_tips_report(&r).is_ok());
        assert!(
            validate_tips_report(&TipsReport {
                day: "2026/01/01".into(),
                ..r
            })
            .is_err()
        );
    }
}
