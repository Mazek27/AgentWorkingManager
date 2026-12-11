//! One module per tool group, declared and collected here once so a tool ticket edits only its own file
//! (docs/plans/rust-mcp-tools.md). `identity` is the worked example.

use super::registry::ToolFn;

pub mod app_types;
pub mod board_review;
pub mod checks;
pub mod comments;
pub mod criteria;
pub mod decisions;
pub mod documents;
pub mod fields;
pub mod identity;
pub mod labels;
pub mod leases;
pub mod links;
pub mod messages;
pub mod milestones;
pub mod notes;
pub mod numbers;
pub mod questions;
pub mod recall;
pub mod reservations;
pub mod schedules;
pub mod sprints;
pub mod subtasks;
pub mod tasks;
pub mod templates;

/// Every registered handler, by tool name.
pub fn all() -> Vec<(&'static str, ToolFn)> {
    let mut v = Vec::new();
    v.extend(app_types::tools());
    v.extend(board_review::tools());
    v.extend(checks::tools());
    v.extend(comments::tools());
    v.extend(criteria::tools());
    v.extend(decisions::tools());
    v.extend(documents::tools());
    v.extend(fields::tools());
    v.extend(identity::tools());
    v.extend(labels::tools());
    v.extend(leases::tools());
    v.extend(links::tools());
    v.extend(messages::tools());
    v.extend(milestones::tools());
    v.extend(notes::tools());
    v.extend(numbers::tools());
    v.extend(questions::tools());
    v.extend(recall::tools());
    v.extend(reservations::tools());
    v.extend(schedules::tools());
    v.extend(sprints::tools());
    v.extend(subtasks::tools());
    v.extend(tasks::tools());
    v.extend(templates::tools());
    v
}
