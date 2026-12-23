//! Port of `services/model-warning.ts`: the soft warning on a create / add / sync result when new steps have no
//! `model` (never blocks). Pure functions, no service state.

use awm_shared::model_a::SUBTASK_MODELS;
use awm_shared::model_c::SubtaskSpec;

/// `2 subtask(s) have no model (fable|opus|sonnet|haiku): A; B. Set it with ...`; `None` when none is missing.
pub fn model_warning(titles: &[String]) -> Option<String> {
    if titles.is_empty() {
        return None;
    }
    Some(format!(
        "{} subtask(s) have no model ({}): {}. Set it with update_subtask model so an orchestrator knows which model executes each step.",
        titles.len(),
        SUBTASK_MODELS.join("|"),
        titles.join("; ")
    ))
}

/// Titles of the explicit `subtasks` input items without a model (template steps are not in the input).
pub fn unmodelled(specs: Option<&[SubtaskSpec]>) -> Vec<String> {
    specs
        .unwrap_or_default()
        .iter()
        .filter_map(|s| match s {
            SubtaskSpec::Title(t) => Some(t.clone()),
            SubtaskSpec::Full(f) if f.model.is_none() => Some(f.title.clone()),
            SubtaskSpec::Full(_) => None,
        })
        .collect()
}

/// `withModelWarning`: the `modelWarning` value to put into a result; `None` (key absent) when every step has one.
pub fn with_model_warning(titles: &[String]) -> Option<String> {
    model_warning(titles)
}

#[cfg(test)]
mod tests;
