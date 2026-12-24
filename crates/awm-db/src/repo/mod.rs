//! Repository functions: the only place SQL is written (ADR-3, ADR-7). One module per Node service, pre-declared so
//! a porting ticket edits only its own file (docs/plans/rust-service-porting.md). Functions take
//! `&mut Conn` (`tx.conn()` inside `Db::mutate`, a pooled connection for reads), return row types of
//! `crate::rows`, and mark every SQLite-only statement with a `// -- dialect: sqlite` comment.

// --- activity (AWM-723)
pub mod activity;

// --- server-events (AWM-748)
pub mod server_events;

// --- server-events on PostgreSQL (AWM-776)
pub mod pg_server_events;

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
pub mod search_marks;
pub mod search_pg;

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
