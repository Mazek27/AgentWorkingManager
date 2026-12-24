//! Services of the AWM server (`packages/server/src/services`): the container ([`Services`]), the shared context and
//! the activity log. One module per Node service file, all pre-declared below (empty until ported) so a porting
//! ticket edits only its own file and never this list. Recipe: docs/plans/rust-service-porting.md.

mod container;
mod eager;
pub use container::{Service, Services};

pub mod activity;
pub mod context;
pub mod request_user;
pub mod task_events;

// --- access
pub mod access;

// --- agent-auth
pub mod agent_auth;

// --- agent-cost
pub mod agent_cost;

// --- agent-credentials
pub mod agent_credentials;

// --- agent-parks
pub mod agent_parks;

// --- agents
pub mod agents;

// --- app-types
pub mod app_types;

// --- auto-resume
pub mod auto_resume;

// --- branch-check
pub mod branch_check;

// --- budget
pub mod budget;

// --- changelog
pub mod changelog;

// --- changelog-markdown
pub mod changelog_markdown;

// --- checks
pub mod checks;

// --- comments
pub mod comments;

// --- commit-meta
pub mod commit_meta;

// --- counters
pub mod counters;

// --- criteria
pub mod criteria;

// --- cron-due
pub mod cron_due;

// --- csv
pub mod csv;

// --- decisions
pub mod decisions;

// --- devices
pub mod devices;

// --- digest
pub mod digest;

// --- digest-markdown
pub mod digest_markdown;

// --- documents
pub mod documents;

// --- due-notifications
pub mod due_notifications;

// --- fields
pub mod fields;

// --- gates
pub mod gates;

// --- github
pub mod github;

// --- handoff-feedback
pub mod handoff_feedback;

// --- handoff-overflow
pub mod handoff_overflow;

// --- invites
pub mod invites;

// --- labels
pub mod labels;

// --- leases
pub mod leases;

// --- links
pub mod links;

// --- mail
pub mod mail;

// --- mail-channel
pub mod mail_channel;

// --- message-queries
pub mod message_queries;

// --- messages
pub mod messages;

// --- metrics
pub mod metrics;

// --- milestone-forecast
pub mod milestone_forecast;

// --- milestones
pub mod milestones;

// --- model-warning
pub mod model_warning;

// --- note-entries
pub mod note_entries;

// --- note-versions
pub mod note_versions;

// --- notifications
pub mod notifications;

// --- ordering
pub mod ordering;

// --- orphaned
pub mod orphaned;

// --- overlap
pub mod overlap;

// --- overview
pub mod overview;

// --- path-reservations
pub mod path_reservations;

// --- pr-key-sync
pub mod pr_key_sync;

// --- pr-status
pub mod pr_status;

// --- project-export
pub mod project_export;

// --- project-import
pub mod project_import;

// --- projects
pub mod projects;

// --- protocol
pub mod protocol;

// --- push
pub mod push;

// --- questions
pub mod questions;

// --- reactions
pub mod reactions;

// --- relations
pub mod relations;

// --- replay
pub mod replay;

// --- review
pub mod review;

// --- review-heuristics
pub mod review_heuristics;

// --- review-markdown
pub mod review_markdown;

// --- schedules
pub mod schedules;

// --- search
pub mod search;

// --- server-settings
pub mod server_settings;

// --- sessions
pub mod sessions;

// --- sprints
pub mod sprints;

// --- subtasks
pub mod subtasks;

// --- task-fields
pub mod task_fields;

// --- task-queries
pub mod task_queries;

// --- tasks
pub mod tasks;

// --- templates
pub mod templates;

// --- throughput
pub mod throughput;

// --- time-travel
pub mod time_travel;

// --- timeline
pub mod timeline;

// --- tips
pub mod tips;

// --- tips-markdown
pub mod tips_markdown;

// --- tool-calls
pub mod tool_calls;

// --- trace
pub mod trace;

// --- trash
pub mod trash;

// --- users
pub mod users;

// --- views
pub mod views;

// --- watchers
pub mod watchers;

// --- webhooks
pub mod webhooks;

// --- workers
pub mod workers;

// --- concurrent writers (AWM-774)
#[cfg(test)]
mod race_tests;
