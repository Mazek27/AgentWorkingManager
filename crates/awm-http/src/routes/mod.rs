//! One module per route group of the Node server (`http/routes/*.ts`), declared and merged here once so a route ticket
//! only edits its own file (docs/plans/rust-http-routes.md). `projects` is the worked example.

use crate::AppState;
use axum::Router;
use std::sync::Arc;

pub mod agents;
pub mod app_types;
pub mod comments;
pub mod config;
pub mod counters;
pub mod criteria;
pub mod decisions;
pub mod documents;
pub mod fields;
pub mod github;
pub mod invites;
pub mod labels;
pub mod leases;
pub mod mail;
pub mod mcp;
pub mod me;
pub mod messages;
pub mod meta;
pub mod milestones;
pub mod overview;
pub mod path_reservations;
pub mod project_config;
pub mod project_misc;
pub mod project_tasks;
pub mod projects;
pub mod push;
pub mod questions;
pub mod schedules;
pub mod search;
pub mod sprints;
pub mod subtasks;
pub mod tasks;
pub mod templates;
pub mod tips;
pub mod users;
pub mod webhooks;
pub mod workers;
pub mod ws;

/// The routes of every group (paths are absolute, `/api/...`).
pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .merge(agents::routes())
        .merge(app_types::routes())
        .merge(comments::routes())
        .merge(config::routes())
        .merge(counters::routes())
        .merge(criteria::routes())
        .merge(decisions::routes())
        .merge(documents::routes())
        .merge(fields::routes())
        .merge(github::routes())
        .merge(invites::routes())
        .merge(labels::routes())
        .merge(leases::routes())
        .merge(mail::routes())
        .merge(mcp::routes())
        .merge(me::routes())
        .merge(messages::routes())
        .merge(meta::routes())
        .merge(milestones::routes())
        .merge(overview::routes())
        .merge(path_reservations::routes())
        .merge(project_config::routes())
        .merge(project_misc::routes())
        .merge(project_tasks::routes())
        .merge(projects::routes())
        .merge(push::routes())
        .merge(questions::routes())
        .merge(schedules::routes())
        .merge(search::routes())
        .merge(sprints::routes())
        .merge(subtasks::routes())
        .merge(tasks::routes())
        .merge(templates::routes())
        .merge(tips::routes())
        .merge(users::routes())
        .merge(webhooks::routes())
        .merge(workers::routes())
        .merge(ws::routes())
}
