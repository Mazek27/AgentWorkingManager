import {
  ACTIVITY_TYPES,
  AGENT_ROLES,
  type AgentCleanup,
  type AutoResumeSettings,
  COMMIT_META_SOURCES,
  DECISION_STATUSES,
  DECISION_VOTER_KINDS,
  DECISION_VOTES,
  DEFAULT_AGENT_CLEANUP,
  DEFAULT_AUTO_RESUME,
  DEFAULT_PROJECT_GATES,
  DELIVERY_STATUSES,
  DEVICE_STATUSES,
  type DodCheck,
  type DodItem,
  type Effort,
  type Estimate,
  FIELD_TYPES,
  type FieldOption,
  type GateCheck,
  LABEL_COLORS,
  MAIL_KINDS,
  MAIL_STATUSES,
  MENTION_KINDS,
  type NotificationReason,
  type NotifyKind,
  PR_CHECKS,
  PR_LINK_SOURCES,
  PR_MATCHED_IN,
  PR_MERGE_ACTIONS,
  PR_STATES,
  PRIORITIES,
  PROJECT_MEMBER_ROLES,
  PROJECT_VISIBILITIES,
  type ProjectGates,
  QUESTION_KINDS,
  QUESTION_STATUSES,
  REACTION_TARGET_KINDS,
  type ReviewReport,
  SPRINT_STATES,
  type SprintCompletedStats,
  STATUSES,
  type Status,
  SUBTASK_MODELS,
  SUBTASK_STATUSES,
  TASK_RELATION_KINDS,
  type TemplateParam,
  type TemplateStep,
  USER_ROLES,
  VIEW_TABS,
  type ViewQuery,
  WATCH_SOURCES,
  WEBHOOK_FORMATS,
  type WebhookDeliveryEvent,
  type WebhookEnvelope,
  type WebhookEventType,
  WORKER_OUTCOMES,
  WORKER_PHASES,
} from '@awm/shared';
import { sql } from 'drizzle-orm';
import {
  type AnySQLiteColumn,
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

// Runtime DDL lives in ./migrations.ts; keep both in sync.
// Note: projects.name is UNIQUE COLLATE NOCASE in the DDL (not expressible here).

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  /**
   * Project key (`AWM`, CONTRACT "Task keys"): unique board-wide, case-insensitive (partial unique index
   * `projects_key_uq` in the migration). Null only until healed (a row written by an older server).
   */
  key: text('key'),
  /** The next task number to hand out (never reused, also after delete / purge). */
  nextTaskNumber: integer('next_task_number').notNull().default(1),
  rootPath: text('root_path'),
  /** Other checkout roots besides rootPath: JSON string[] (CONTRACT "Root paths"); '[]' = none. */
  rootPaths: text('root_paths', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .$defaultFn(() => []),
  /** Web URL of the repository (http/https, no trailing `/` or `.git`); null = unknown. */
  repoUrl: text('repo_url'),
  /** GitHub repository `owner/repo` for issue import / export; null = derive from a github.com repoUrl. */
  githubRepo: text('github_repo'),
  description: text('description'),
  /** Definition of Done: JSON DodItem[] in order (CONTRACT "Definition of done"); '[]' = none. */
  definitionOfDone: text('definition_of_done', { mode: 'json' })
    .$type<DodItem[]>()
    .notNull()
    .$defaultFn(() => []),
  /** Agent cleanup setting: JSON AgentCleanup (CONTRACT "Agent cleanup"); new rows get DEFAULT_AGENT_CLEANUP (the 0021 DDL default is the older off / 30 min value). */
  agentCleanup: text('agent_cleanup', { mode: 'json' })
    .$type<AgentCleanup>()
    .notNull()
    .$defaultFn(() => ({ ...DEFAULT_AGENT_CLEANUP })),
  /** Orphan auto-resume: JSON AutoResumeSettings; the DDL default is DEFAULT_AUTO_RESUME (off). */
  autoResume: text('auto_resume', { mode: 'json' })
    .$type<AutoResumeSettings>()
    .notNull()
    .$defaultFn(() => ({ ...DEFAULT_AUTO_RESUME })),
  /** Max live in_progress tasks per agent before claim_task warns (CONTRACT "Priority and WIP limit"); 0 = off. */
  wipLimit: integer('wip_limit').notNull().default(0),
  /** Review gate (CONTRACT "Review gate"): agents finish with `in_review`; false = off. */
  reviewRequired: integer('review_required', { mode: 'boolean' }).notNull().default(false),
  /** Acceptance criteria gate (CONTRACT "Acceptance criteria"): agents cannot finish while criteria are unticked; false = warn only. */
  requireCriteria: integer('require_criteria', { mode: 'boolean' }).notNull().default(false),
  /** Gate settings: JSON ProjectGates (CONTRACT "Gates"); the DDL default is DEFAULT_PROJECT_GATES (off). */
  gates: text('gates', { mode: 'json' })
    .$type<ProjectGates>()
    .notNull()
    .$defaultFn(() => ({ ...DEFAULT_PROJECT_GATES })),
  /** Project access (CONTRACT "Project access"): `open` = every user, `restricted` = members and admins. */
  visibility: text('visibility', { enum: PROJECT_VISIBILITIES }).notNull().default('open'),
  /** What a merge of a linked PR does to the task (CONTRACT "PR status"): none | in_review | done. */
  prMergeAction: text('pr_merge_action', { enum: PR_MERGE_ACTIONS }).notNull().default('none'),
  /** PR linking by task key (CONTRACT "Links"): the PR sync links PRs whose branch / title holds a task key. */
  prKeyMatch: integer('pr_key_match', { mode: 'boolean' }).notNull().default(true),
  /** Live tool-call trace opt-in (CONTRACT "Tool-call trace"); false = the plugin sends nothing. */
  toolTrace: integer('tool_trace', { mode: 'boolean' }).notNull().default(false),
  /** Default budget per task in USD (CONTRACT "Budgets"); null = no budget. */
  budgetUsd: real('budget_usd'),
  /** ETag of the last GitHub PR list response (conditional request of the PR key sync); null = none yet. */
  prSyncEtag: text('pr_sync_etag'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/**
 * Per-project notes (CONTRACT "Project notes"), 1:1 with the project. `text` '' = cleared (the row is kept so
 * `version` stays monotonic). No FK on the author: notes outlive agents (name denormalised, like activity).
 */
export const projectNotes = sqliteTable('project_notes', {
  projectId: text('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  text: text('text').notNull(),
  version: integer('version').notNull(),
  updatedByAgentId: text('updated_by_agent_id'),
  updatedByName: text('updated_by_name'),
  updatedAt: text('updated_at').notNull(),
});

/**
 * Named per-project subtask templates (CONTRACT "Task templates"). `name` is COLLATE NOCASE in the DDL, so the
 * unique index makes names unique per project case-insensitively. `steps` holds the steps (JSON TemplateStep[]).
 */
export const taskTemplates = sqliteTable(
  'task_templates',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    /**
     * The steps with estimate and model (JSON TemplateStep[]): the only step storage since migration 0070 (which
     * dropped the old `subtasks` titles column); NOT NULL, default `[]`.
     */
    steps: text('steps', { mode: 'json' })
      .$type<TemplateStep[]>()
      .notNull()
      .$defaultFn(() => []),
    /** Label ids applied on create-from-template (JSON string[]); ids of labels deleted since are skipped. */
    labelIds: text('label_ids', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
    /** Markdown description copied into tasks created from the template; null = none. */
    taskDescription: text('task_description'),
    /** Acceptance criteria texts (JSON string[]) added unticked to tasks created from the template. */
    criteria: text('criteria', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
    /** Template parameters (JSON TemplateParam[]), substituted as `{{name}}` on create; NOT NULL, default `[]`. */
    params: text('params', { mode: 'json' })
      .$type<TemplateParam[]>()
      .notNull()
      .$defaultFn(() => []),
    /** Verification checklist (JSON string[]), appended as `Verify: ...` subtasks on create; NOT NULL, default `[]`. */
    verification: text('verification', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
    /** Priority of tasks created from the template; null = the default (p2) or the caller's. */
    priority: text('priority', { enum: PRIORITIES }),
    /** Estimate of tasks created from the template (JSON size string or minutes); null = none. */
    estimate: text('estimate', { mode: 'json' }).$type<Estimate>(),
    /** App type of tasks created from the template (CONTRACT "App types"); null = none. Cleared on type delete. */
    appTypeId: text('app_type_id').references((): AnySQLiteColumn => appTypes.id, { onDelete: 'set null' }),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [uniqueIndex('task_templates_project_name_uq').on(t.projectId, t.name)],
);

/**
 * Named per-project milestones (CONTRACT "Milestones"): a group of tasks (`tasks.milestone_id`). `name` is
 * COLLATE NOCASE in the DDL, so the unique index makes names unique per project case-insensitively.
 */
export const milestones = sqliteTable(
  'milestones',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    /** Target date `YYYY-MM-DD`; null = none. */
    dueDate: text('due_date'),
    /** The milestone's app type (CONTRACT "App types"), inherited by its untyped tasks; cleared when the type is deleted. */
    appTypeId: text('app_type_id').references((): AnySQLiteColumn => appTypes.id, { onDelete: 'set null' }),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [uniqueIndex('milestones_project_name_uq').on(t.projectId, t.name)],
);

/**
 * Per-project sprints (CONTRACT "Sprints"): time boxes `planned` -> `active` -> `completed` holding tasks
 * (`tasks.sprint_id`; null = backlog). `name` is COLLATE NOCASE in the DDL (unique per project case-insensitively);
 * the partial unique index allows at most one active sprint per project.
 */
export const sprints = sqliteTable(
  'sprints',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    goal: text('goal'),
    /** `YYYY-MM-DD`. */
    startDate: text('start_date').notNull(),
    /** `YYYY-MM-DD`, >= startDate. */
    endDate: text('end_date').notNull(),
    state: text('state', { enum: SPRINT_STATES }).notNull().default('planned'),
    startedAt: text('started_at'),
    completedAt: text('completed_at'),
    /** Stats snapshot taken at completion (JSON SprintCompletedStats); null until completed. */
    completedStats: text('completed_stats', { mode: 'json' }).$type<SprintCompletedStats>(),
    /** Planned capacity in hours; null = unset. */
    capacityHours: real('capacity_hours'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('sprints_project_name_uq').on(t.projectId, t.name),
    uniqueIndex('sprints_project_active_uq').on(t.projectId).where(sql`state = 'active'`),
  ],
);

/**
 * Named per-project labels (CONTRACT "Labels"). `name` is COLLATE NOCASE in the DDL, so the unique index makes
 * names unique per project case-insensitively. `color` is one of LABEL_COLORS (a palette key, not a hex value).
 */
export const labels = sqliteTable(
  'labels',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    color: text('color', { enum: LABEL_COLORS }).notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [uniqueIndex('labels_project_name_uq').on(t.projectId, t.name)],
);

/**
 * Named per-project app types (CONTRACT "App types"): like labels (NOCASE-unique name, palette colour key), but a
 * task (`tasks.app_type_id`) or a milestone (`milestones.app_type_id`) carries at most one.
 */
export const appTypes = sqliteTable(
  'app_types',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    color: text('color', { enum: LABEL_COLORS }).notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [uniqueIndex('app_types_project_name_uq').on(t.projectId, t.name)],
);

/**
 * Per-project custom field definitions (CONTRACT "Custom fields"). `name` is COLLATE NOCASE in the DDL (unique per
 * project case-insensitively). `type` is immutable; `options` (JSON FieldOption[]) is set for choice types only.
 * `archived_at` set = archived (values kept, hidden, not settable).
 */
export const customFields = sqliteTable(
  'custom_fields',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    type: text('type', { enum: FIELD_TYPES }).notNull(),
    options: text('options', { mode: 'json' })
      .$type<FieldOption[]>()
      .notNull()
      .$defaultFn(() => []),
    onCard: integer('on_card', { mode: 'boolean' }).notNull().default(false),
    inList: integer('in_list', { mode: 'boolean' }).notNull().default(false),
    filterable: integer('filterable', { mode: 'boolean' }).notNull().default(false),
    required: integer('required', { mode: 'boolean' }).notNull().default(false),
    /** 1-based order inside the project. */
    position: integer('position').notNull(),
    archivedAt: text('archived_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('custom_fields_project_name_uq').on(t.projectId, t.name),
    index('custom_fields_project_pos_idx').on(t.projectId, t.position),
  ],
);

/**
 * One set custom field value of a task (no row = unset). Exactly one value column per type: `value_text` for text,
 * date (`YYYY-MM-DD`) and choice (the option id); `value_num` for number and boolean (0 / 1); `value_json` for
 * multi-choice (JSON option ids, in option order). Kept while the task is in the trash; cascades on purge / field
 * delete. Text values of live fields are indexed for search by triggers (kind `field`).
 */
export const taskFieldValues = sqliteTable(
  'task_field_values',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    fieldId: text('field_id')
      .notNull()
      .references(() => customFields.id, { onDelete: 'cascade' }),
    valueText: text('value_text'),
    valueNum: real('value_num'),
    valueJson: text('value_json', { mode: 'json' }).$type<string[]>(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.fieldId] }),
    index('task_field_values_text_idx').on(t.fieldId, t.valueText),
    index('task_field_values_num_idx').on(t.fieldId, t.valueNum),
  ],
);

export const agents = sqliteTable(
  'agents',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    sessionLabel: text('session_label'),
    /** The agent's role (CONTRACT "Agent roles"); null = none given. */
    role: text('role', { enum: AGENT_ROLES }),
    /** What the agent says it is doing (CONTRACT "Agent description"); null = none yet. */
    description: text('description'),
    registeredAt: text('registered_at').notNull(),
    lastSeenAt: text('last_seen_at').notNull(),
    /** ISO time the stale sweep marked the agent stale; null = not stale. */
    staleAt: text('stale_at'),
    /** ISO time the project's agent cleanup removed the agent from the lists; null = listed. */
    removedAt: text('removed_at'),
    /** ISO time a human paused the agent (CONTRACT "Agent pause and stop"); null = not paused. */
    pausedAt: text('paused_at'),
    pauseReason: text('pause_reason'),
    /** Name of the user who paused the agent (denormalised); null = unknown. */
    pausedBy: text('paused_by'),
    /** ISO time a human asked the agent to stop; null = no pending stop request (cleared on ack or re-register). */
    stopRequestedAt: text('stop_requested_at'),
    stopReason: text('stop_reason'),
    /** The agent that started this one (CONTRACT "Agent parent"), same project; null = none. Migration 0085. */
    parentAgentId: text('parent_agent_id'),
  },
  (t) => [uniqueIndex('agents_project_name_uq').on(t.projectId, t.name)],
);

/**
 * The credential column of `agents` (CONTRACT "Agent credentials"), declared as a narrow second view of the same table
 * so `select()` / `returning()` on `agents` never read it: the `Agent` objects the API, MCP, events and exports return
 * cannot carry it. `secretHash` = sha256 hex of the agent's secret; null = none issued yet (legacy agent).
 */
export const agentSecrets = sqliteTable('agents', {
  id: text('id').primaryKey(),
  secretHash: text('secret_hash'),
});

/**
 * Named users (CONTRACT "Users"): the humans behind the UI. Only the sha256 hex of a token is stored. `name` is unique
 * case-insensitively (COLLATE NOCASE in the DDL). Never deleted: deactivated users keep their rows (names in history).
 */
export const users = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull(),
    role: text('role', { enum: USER_ROLES }).notNull(),
    /** 1 = the user that follows the server token (`~/.awm/token`), upserted at start. */
    isBootstrap: integer('is_bootstrap', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
    lastSeenAt: text('last_seen_at'),
    deactivatedAt: text('deactivated_at'),
    /** Lowercase email address for the email channel (CONTRACT "Email"); not unique. */
    email: text('email'),
  },
  (t) => [uniqueIndex('users_name_uq').on(t.name), uniqueIndex('users_token_hash_uq').on(t.tokenHash)],
);

/**
 * Invite links (CONTRACT "Invites"): single-use, expiring; only the sha256 hex of the token is stored (rotated by
 * resend). The status (pending | accepted | revoked | expired) is derived at read. `projectIds` has no FK: a deleted
 * project is skipped on accept. `createdBy` null = the anonymous local owner or the CLI.
 */
export const invites = sqliteTable(
  'invites',
  {
    id: text('id').primaryKey(),
    tokenHash: text('token_hash').notNull(),
    role: text('role', { enum: USER_ROLES }).notNull(),
    projectIds: text('project_ids', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
    email: text('email'),
    createdBy: text('created_by').references(() => users.id),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    usedAt: text('used_at'),
    usedByUserId: text('used_by_user_id').references(() => users.id),
    revokedAt: text('revoked_at'),
  },
  (t) => [uniqueIndex('invites_token_hash_uq').on(t.tokenHash)],
);

/** Members of a project (CONTRACT "Project access"): owner | member; who sees a restricted project. */
export const projectMembers = sqliteTable(
  'project_members',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    role: text('role', { enum: PROJECT_MEMBER_ROLES }).notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.userId] }), index('project_members_user_idx').on(t.userId)],
);

export const tasks = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    title: text('title').notNull(),
    description: text('description'),
    status: text('status', { enum: STATUSES }).notNull().default('todo'),
    assignedAgentId: text('assigned_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    notes: text('notes'),
    position: integer('position').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    /**
     * Latest handoff as JSON TaskSummary text; null = none. Kept as plain text (not mode 'json') so a corrupt
     * value is skipped by the services' safeParse instead of failing the read. Never selected for task lists.
     */
    summary: text('summary'),
    /** Linked files / commits (JSON arrays, CONTRACT "Links"). Never selected for task lists. */
    files: text('files', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
    commits: text('commits', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
    /** Linked pull request URLs (JSON array, CONTRACT "Links"; task-level only). Lists select only `prCount`. */
    prs: text('prs', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
    /** DoD snapshot taken when the task became done (JSON DodCheck); null = none recorded. */
    dodCheck: text('dod_check', { mode: 'json' }).$type<DodCheck>(),
    /** When the task was archived (CONTRACT "Archiving"); null = not archived. Archived implies status done. */
    archivedAt: text('archived_at'),
    /** Link to an external issue (`github:owner/repo#123`, CONTRACT "GitHub integration"); unique per project. */
    externalRef: text('external_ref'),
    /** When the task was moved to the trash (CONTRACT "Soft delete"); null = live. Hard-deleted only by `awm purge`. */
    deletedAt: text('deleted_at'),
    /** The milestone the task belongs to (CONTRACT "Milestones"); null = none. Cleared when the milestone is deleted. */
    milestoneId: text('milestone_id').references(() => milestones.id, { onDelete: 'set null' }),
    /** 'p0' urgent .. 'p3' low (CONTRACT "Priority and WIP limit"); the text order is the priority order. */
    priority: text('priority', { enum: PRIORITIES }).notNull().default('p2'),
    /** Estimate (CONTRACT "Estimates and actual time"): JSON size string or minutes; null = none. */
    estimate: text('estimate', { mode: 'json' }).$type<Estimate>(),
    /** The latest gate check (JSON GateCheck, CONTRACT "Gates"); null = none recorded. */
    gateCheck: text('gate_check', { mode: 'json' }).$type<GateCheck>(),
    /** Per-project number (`12` in `AWM-12`, CONTRACT "Task keys"); null only until healed (written by an older server). */
    number: integer('number'),
    /**
     * The parent task (CONTRACT "Parent tasks (epics)"); null = top-level. Same project, no cycles, at most
     * MAX_TASK_DEPTH levels (enforced by the services). Cleared when the parent is purged.
     */
    parentId: text('parent_id').references((): AnySQLiteColumn => tasks.id, { onDelete: 'set null' }),
    /** Due date (CONTRACT "Due dates"): calendar date `YYYY-MM-DD`, no time zone; null = none. */
    dueDate: text('due_date'),
    /** Budget in USD overriding the project's (CONTRACT "Budgets"); null = use the project default. */
    budgetUsd: real('budget_usd'),
    /** The sprint the task is planned into (CONTRACT "Sprints"); null = backlog. Cleared when the sprint is deleted. */
    sprintId: text('sprint_id').references(() => sprints.id, { onDelete: 'set null' }),
    /** The task's own app type (CONTRACT "App types"); null = inherit (epic, then milestone). Cleared on type delete. */
    appTypeId: text('app_type_id').references((): AnySQLiteColumn => appTypes.id, { onDelete: 'set null' }),
  },
  (t) => [
    index('tasks_project_idx').on(t.projectId),
    index('tasks_app_type_idx').on(t.appTypeId).where(sql`${t.appTypeId} IS NOT NULL`),
    index('tasks_parent_idx').on(t.parentId),
    index('tasks_project_milestone_idx').on(t.projectId, t.milestoneId),
    index('tasks_project_sprint_idx').on(t.projectId, t.sprintId),
    index('tasks_project_position_idx').on(t.projectId, t.position),
    index('tasks_project_priority_idx').on(t.projectId, t.priority, t.position),
    index('tasks_project_archived_idx').on(t.projectId, t.archivedAt),
    index('tasks_project_deleted_idx').on(t.projectId, t.deletedAt),
    uniqueIndex('tasks_project_external_ref_uq')
      .on(t.projectId, t.externalRef)
      .where(sql`${t.externalRef} IS NOT NULL`),
    uniqueIndex('tasks_project_number_uq').on(t.projectId, t.number).where(sql`${t.number} IS NOT NULL`),
    index('tasks_project_due_idx').on(t.projectId, t.dueDate).where(sql`${t.dueDate} IS NOT NULL`),
  ],
);

/**
 * Cached status of a linked pull request (CONTRACT "PR status"), keyed by the normalised URL stored in `tasks.prs`
 * (shared by every task linking it; no FK). Written by the PR status poller / refresh only.
 */
export const prStatuses = sqliteTable('pr_statuses', {
  url: text('url').primaryKey(),
  /** `owner/repo`. */
  repo: text('repo').notNull(),
  number: integer('number').notNull(),
  title: text('title'),
  state: text('state', { enum: PR_STATES }).notNull(),
  checks: text('checks', { enum: PR_CHECKS }).notNull().default('none'),
  headSha: text('head_sha'),
  mergedAt: text('merged_at'),
  /** ETag of the last PR fetch (conditional `If-None-Match` requests). */
  etag: text('etag'),
  /** Last fetch error; null when the last fetch was ok. */
  error: text('error'),
  /** Last attempt that reached GitHub. */
  fetchedAt: text('fetched_at').notNull(),
  /** Last successful refresh; null = never. */
  checkedAt: text('checked_at'),
});

/**
 * Metadata of a linked commit (CONTRACT "Commit metadata"), keyed by project and the stored lowercase SHA (shared by
 * every task / subtask of the project linking it; no FK). Written by `add_links` (`plugin` / `manual`) and the
 * `commit-meta` GitHub job (`github`); precedence plugin > github > manual.
 */
export const commitMeta = sqliteTable(
  'commit_meta',
  {
    projectId: text('project_id').notNull(),
    sha: text('sha').notNull(),
    /** First line of the commit message. */
    subject: text('subject'),
    author: text('author'),
    /** GitHub login (source `github` only). */
    authorLogin: text('author_login'),
    committedAt: text('committed_at'),
    source: text('source', { enum: COMMIT_META_SOURCES }).notNull(),
    /** Last write, or the last GitHub fetch attempt. */
    fetchedAt: text('fetched_at').notNull(),
    /** Last GitHub fetch error; null when the last write / fetch was ok. */
    error: text('error'),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.sha] })],
);

export const subtasks = sqliteTable(
  'subtasks',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    status: text('status', { enum: SUBTASK_STATUSES }).notNull().default('todo'),
    notes: text('notes'),
    position: integer('position').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    files: text('files', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
    commits: text('commits', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
    /** When the subtask was moved to the trash; null = live (visible only while its task is live too). */
    deletedAt: text('deleted_at'),
    /** Measured effort (CONTRACT "Subtask effort"); null = not measured. */
    effort: text('effort', { mode: 'json' }).$type<Effort>(),
    /** Estimate (CONTRACT "Estimates and actual time"); null = none. */
    estimate: text('estimate', { mode: 'json' }).$type<Estimate>(),
    /** Model that should execute the step (`opus` | `sonnet` | `haiku`); null = unset. */
    model: text('model', { enum: SUBTASK_MODELS }),
  },
  (t) => [index('subtasks_task_idx').on(t.taskId)],
);

/**
 * Acceptance criteria of a task (CONTRACT "Acceptance criteria"): a checklist of observable conditions for done, in
 * `position` order. Removed with their task (CASCADE); hard-deleted on their own (no trash).
 */
export const taskCriteria = sqliteTable(
  'task_criteria',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    done: integer('done', { mode: 'boolean' }).notNull().default(false),
    position: integer('position').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('task_criteria_task_idx').on(t.taskId, t.position)],
);

/**
 * Previous texts of task / subtask notes (CONTRACT "Notes history"), saved when notes are replaced or cleared.
 * `subtaskId` null = the task's own notes. Removed with their task / subtask (CASCADE); no FK on the agent
 * (name denormalised, like activity). At most NOTE_VERSIONS_PER_TARGET rows per target (pruned by the service).
 */
export const noteVersions = sqliteTable(
  'note_versions',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    subtaskId: text('subtask_id').references(() => subtasks.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    agentId: text('agent_id'),
    agentName: text('agent_name'),
    /** The named user of a human-written row (CONTRACT "Users"); name denormalised like agentName. */
    userId: text('user_id'),
    userName: text('user_name'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('note_versions_target_idx').on(t.taskId, t.subtaskId, t.createdAt)],
);

/**
 * Appended notes (CONTRACT "Note entries"): one row per add_note / release_task note. `subtaskId` null = a
 * task-level entry. Hidden while the subtask is in the trash; removed with their task / subtask (CASCADE).
 * No FK on the agent (name denormalised, like activity).
 */
export const noteEntries = sqliteTable(
  'note_entries',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    subtaskId: text('subtask_id').references(() => subtasks.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    agentId: text('agent_id'),
    agentName: text('agent_name'),
    /** The named user of a human entry (CONTRACT "Users"); name denormalised like agentName. */
    userId: text('user_id'),
    userName: text('user_name'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('note_entries_target_idx').on(t.taskId, t.subtaskId, t.createdAt)],
);

/**
 * Task comments (CONTRACT "Comments"): a flat discussion thread per task, editable by the author, soft-deleted
 * (`deletedAt` set, `body` blanked). Removed with their task (CASCADE). Author names denormalised like note entries.
 */
export const taskComments = sqliteTable(
  'task_comments',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    agentId: text('agent_id'),
    agentName: text('agent_name'),
    userId: text('user_id'),
    userName: text('user_name'),
    createdAt: text('created_at').notNull(),
    editedAt: text('edited_at'),
    deletedAt: text('deleted_at'),
    /** The top-level comment this one replies to (one level; CONTRACT "Comments"); null = top-level. */
    parentCommentId: text('parent_comment_id'),
  },
  (t) => [index('task_comments_task_idx').on(t.taskId, t.createdAt)],
);

/**
 * Emoji reactions on comments and messages (CONTRACT "Reactions"): one row per (target, emoji, author). The author is
 * an agent or a named user (both null = the anonymous local owner). Rows of a deleted comment or message are removed
 * by triggers (migration `0086_comment_replies_reactions`).
 */
export const reactions = sqliteTable(
  'reactions',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    targetKind: text('target_kind', { enum: REACTION_TARGET_KINDS }).notNull(),
    targetId: text('target_id').notNull(),
    emoji: text('emoji').notNull(),
    agentId: text('agent_id'),
    userId: text('user_id'),
    name: text('name'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('reactions_target_idx').on(t.targetKind, t.targetId)],
);

/**
 * `@mentions` of a comment (CONTRACT "Comments"): one row per mentioned user or agent; removed with the comment
 * (CASCADE). `taskId` is denormalised for lookups by target; the project comes from `tasks`.
 */
export const commentMentions = sqliteTable(
  'comment_mentions',
  {
    commentId: text('comment_id')
      .notNull()
      .references(() => taskComments.id, { onDelete: 'cascade' }),
    targetKind: text('target_kind', { enum: MENTION_KINDS }).notNull(),
    targetId: text('target_id').notNull(),
    targetName: text('target_name').notNull(),
    taskId: text('task_id').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.commentId, t.targetKind, t.targetId] }),
    index('comment_mentions_target_idx').on(t.targetKind, t.targetId, t.createdAt),
    check('comment_mentions_target_kind', sql`${t.targetKind} IN ('user', 'agent')`),
  ],
);

/**
 * Markdown documents of a task or subtask (CONTRACT "Documents"): name unique per (task, subtask); the current
 * content lives here, previous versions in `documentVersions`. `size` = UTF-8 bytes of `content`.
 */
export const taskDocuments = sqliteTable(
  'task_documents',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    subtaskId: text('subtask_id').references(() => subtasks.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    content: text('content').notNull(),
    size: integer('size').notNull(),
    version: integer('version').notNull().default(1),
    agentId: text('agent_id'),
    agentName: text('agent_name'),
    /** The named user of a human-written row (CONTRACT "Users"); name denormalised like agentName. */
    userId: text('user_id'),
    userName: text('user_name'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('task_documents_target_name_uq').on(t.taskId, sql`coalesce(${t.subtaskId}, '')`, t.name),
    index('task_documents_project_idx').on(t.projectId),
  ],
);

/** Previous versions of a document (at most DOCUMENT_VERSIONS_KEPT per document, pruned by the service). */
export const documentVersions = sqliteTable(
  'document_versions',
  {
    id: text('id').primaryKey(),
    documentId: text('document_id')
      .notNull()
      .references(() => taskDocuments.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    content: text('content').notNull(),
    size: integer('size').notNull(),
    agentId: text('agent_id'),
    agentName: text('agent_name'),
    /** The named user of a human-written row (CONTRACT "Users"); name denormalised like agentName. */
    userId: text('user_id'),
    userName: text('user_name'),
    /** When this version was written (the document's `updatedAt` at that time). */
    createdAt: text('created_at').notNull(),
  },
  (t) => [uniqueIndex('document_versions_doc_version_uq').on(t.documentId, t.version)],
);

/**
 * Decision log (CONTRACT "Decision log"): per-project ADRs, `number` sequential per project (unique index), assigned
 * by the service inside the create transaction. `supersedesId` = the decision this one replaces once accepted. The
 * task link is cleared when the task is purged; no FK on the author (name denormalised, like activity).
 */
export const decisions = sqliteTable(
  'decisions',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    title: text('title').notNull(),
    context: text('context'),
    decision: text('decision').notNull(),
    consequences: text('consequences'),
    status: text('status', { enum: DECISION_STATUSES }).notNull().default('proposed'),
    supersedesId: text('supersedes_id').references((): AnySQLiteColumn => decisions.id, { onDelete: 'set null' }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    agentId: text('agent_id'),
    agentName: text('agent_name'),
    /** The named user of a human-written row (CONTRACT "Users"); name denormalised like agentName. */
    userId: text('user_id'),
    userName: text('user_name'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    /** When it was accepted or rejected; null while proposed. */
    decidedAt: text('decided_at'),
  },
  (t) => [
    uniqueIndex('decisions_project_number_uq').on(t.projectId, t.number),
    index('decisions_task_idx').on(t.taskId),
  ],
);

/**
 * Votes on decisions (CONTRACT "Decision log", Votes): one changeable for/against vote per voter
 * (`voterKind` + `voterId`; the anonymous UI owner is `user` / `ui`), only while the decision is proposed (enforced by
 * the service). Removed with the decision or the project; voter name denormalised like activity.
 */
export const decisionVotes = sqliteTable(
  'decision_votes',
  {
    id: text('id').primaryKey(),
    decisionId: text('decision_id')
      .notNull()
      .references(() => decisions.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    voterKind: text('voter_kind', { enum: DECISION_VOTER_KINDS }).notNull(),
    voterId: text('voter_id').notNull(),
    voterName: text('voter_name'),
    vote: text('vote', { enum: DECISION_VOTES }).notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('decision_votes_voter_uq').on(t.decisionId, t.voterKind, t.voterId),
    index('decision_votes_decision_idx').on(t.decisionId),
  ],
);

/** Edge "taskId waits on dependsOnTaskId" (both in the same project; enforced by the tasks service). */
export const taskDependencies = sqliteTable(
  'task_dependencies',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    dependsOnTaskId: text('depends_on_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.dependsOnTaskId] }),
    check('task_dependencies_no_self', sql`${t.taskId} <> ${t.dependsOnTaskId}`),
    index('task_dependencies_dep_idx').on(t.dependsOnTaskId),
  ],
);

/**
 * Non-blocking relation between two tasks of one project (CONTRACT "Task relations"). `relates`: taskId is the side it
 * was created from; `duplicates`: taskId is the duplicate and relatedTaskId the original. One relation per unordered
 * pair (enforced by the relations service); hidden while either end is in the trash, cascades on purge.
 */
export const taskRelations = sqliteTable(
  'task_relations',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    relatedTaskId: text('related_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: TASK_RELATION_KINDS }).notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.relatedTaskId] }),
    check('task_relations_no_self', sql`${t.taskId} <> ${t.relatedTaskId}`),
    check('task_relations_kind', sql`${t.kind} IN ('relates', 'duplicates')`),
    index('task_relations_related_idx').on(t.relatedTaskId),
  ],
);

/**
 * How each PR in `tasks.prs` got linked (CONTRACT "Links"); a PR without a row counts as `manual` (no backfill).
 * `removedAt` is set when the PR is unlinked and blocks a relink by key matching; a human re-add clears it.
 * Removed with the task on purge (CASCADE).
 */
export const taskPrSources = sqliteTable(
  'task_pr_sources',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    /** normalizePrUrl form, the same string as in `tasks.prs`. */
    url: text('url').notNull(),
    source: text('source', { enum: PR_LINK_SOURCES }).notNull(),
    /** The task key that matched (`AWM-12`); null for `manual`. */
    matchedKey: text('matched_key'),
    matchedIn: text('matched_in', { enum: PR_MATCHED_IN }),
    linkedAt: text('linked_at').notNull(),
    removedAt: text('removed_at'),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.url] })],
);

/** Task <-> label join (CONTRACT "Labels"). Kept while the task is in the trash; cascades on purge / label delete. */
export const taskLabels = sqliteTable(
  'task_labels',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    labelId: text('label_id')
      .notNull()
      .references(() => labels.id, { onDelete: 'cascade' }),
    createdAt: text('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.labelId] }), index('task_labels_label_idx').on(t.labelId)],
);

/** Questions to the human about a task (CONTRACT "Questions"). Removed with their task (CASCADE). */
export const questions = sqliteTable(
  'questions',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    subtaskId: text('subtask_id').references(() => subtasks.id, { onDelete: 'set null' }),
    askedByAgentId: text('asked_by_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    question: text('question').notNull(),
    options: text('options', { mode: 'json' }).$type<string[]>(),
    /** What the asker needs (QUESTION_KINDS); null = unspecified. */
    kind: text('kind', { enum: QUESTION_KINDS }),
    status: text('status', { enum: QUESTION_STATUSES }).notNull().default('open'),
    answer: text('answer'),
    answeredByAgentId: text('answered_by_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    /** The user the question is addressed to (CONTRACT "Users"); null = anyone. */
    toUserId: text('to_user_id').references(() => users.id),
    /** The named user who answered; null = an agent, an anonymous UI or not answered. */
    answeredByUserId: text('answered_by_user_id').references(() => users.id),
    answeredAt: text('answered_at'),
    /** Why a question was cancelled (who decided, where); null = no reason given. */
    cancelReason: text('cancel_reason'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('questions_task_idx').on(t.taskId), index('questions_project_status_idx').on(t.projectId, t.status)],
);

/**
 * Project messages (CONTRACT "Messages"). `seq` (AUTOINCREMENT, never reused) orders messages and is the
 * read-cursor target; it is never exposed. Null sender = the human (UI); null recipient = everyone.
 */
export const messages = sqliteTable(
  'messages',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    id: text('id').notNull().unique(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    fromAgentId: text('from_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    /** The human sender's user (CONTRACT "Users"); `fromName` then holds the user name. */
    fromUserId: text('from_user_id').references(() => users.id),
    fromName: text('from_name'),
    toAgentId: text('to_agent_id').references(() => agents.id, { onDelete: 'cascade' }),
    toName: text('to_name'),
    text: text('text').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    index('messages_project_seq_idx').on(t.projectId, t.seq),
    index('messages_project_created_idx').on(t.projectId, t.createdAt),
  ],
);

/** Per-agent read cursor: the highest message `seq` the agent has read (missing row = 0). */
export const messageCursors = sqliteTable('message_cursors', {
  agentId: text('agent_id')
    .primaryKey()
    .references(() => agents.id, { onDelete: 'cascade' }),
  lastReadSeq: integer('last_read_seq').notNull().default(0),
});

// No FKs on purpose: activity rows outlive deleted tasks/subtasks. They keep pointing at soft-deleted rows;
// `awm purge` nulls `task_id` / `subtask_id` of the rows it hard-deletes (CONTRACT "Soft delete").
export const activity = sqliteTable(
  'activity',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    taskId: text('task_id'),
    subtaskId: text('subtask_id'),
    agentId: text('agent_id'),
    agentName: text('agent_name'),
    /** The named user behind a human row (CONTRACT "Users"); name denormalised like agentName. */
    userId: text('user_id'),
    userName: text('user_name'),
    type: text('type', { enum: ACTIVITY_TYPES }).notNull(),
    payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    index('activity_task_idx').on(t.taskId),
    index('activity_project_idx').on(t.projectId),
    index('activity_project_created_idx').on(t.projectId, t.createdAt),
  ],
);

/**
 * Outgoing webhooks (CONTRACT "Webhooks"). `url`, `secret` and `headers` values are write-only over the API.
 * JSON columns: `events` WebhookEventType[], `to_statuses` Status[] | NULL, `headers` Record<string, string> | NULL.
 */
export const webhooks = sqliteTable(
  'webhooks',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    url: text('url').notNull(),
    format: text('format', { enum: WEBHOOK_FORMATS }).notNull().default('json'),
    events: text('events', { mode: 'json' }).$type<WebhookEventType[]>().notNull(),
    toStatuses: text('to_statuses', { mode: 'json' }).$type<Status[]>(),
    secret: text('secret'),
    headers: text('headers', { mode: 'json' }).$type<Record<string, string>>(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    disabledReason: text('disabled_reason'),
    /** Owner of a personal webhook (only that user's routed notifications, stored with `events []`); null = project webhook. */
    userId: text('user_id').references(() => users.id),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('webhooks_project_idx').on(t.projectId)],
);

/**
 * Delivery outbox: one row per (activity row, subscribed webhook), inserted in the activity's transaction and
 * sent by the dispatcher after commit. `envelope` is the stored WebhookEnvelope (rendered per format at send time).
 */
export const webhookDeliveries = sqliteTable(
  'webhook_deliveries',
  {
    id: text('id').primaryKey(),
    webhookId: text('webhook_id')
      .notNull()
      .references(() => webhooks.id, { onDelete: 'cascade' }),
    projectId: text('project_id').notNull(),
    activityId: text('activity_id'),
    event: text('event').$type<WebhookDeliveryEvent>().notNull(),
    envelope: text('envelope', { mode: 'json' }).$type<WebhookEnvelope>().notNull(),
    status: text('status', { enum: DELIVERY_STATUSES }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: text('next_attempt_at'),
    leaseUntil: text('lease_until'),
    lastAttemptAt: text('last_attempt_at'),
    responseStatus: integer('response_status'),
    responseSnippet: text('response_snippet'),
    error: text('error'),
    durationMs: integer('duration_ms'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('webhook_deliveries_due_idx').on(t.status, t.nextAttemptAt),
    index('webhook_deliveries_hook_idx').on(t.webhookId, t.createdAt),
  ],
);

/**
 * Web Push subscriptions (CONTRACT "Web Push"), board-wide, unique by `endpoint`. `p256dh` / `auth` are write-only over
 * the API. `kinds` is a JSON NotifyKind[]; a subscription the push service reports gone (404 / 410) is deleted.
 */
export const pushSubscriptions = sqliteTable(
  'push_subscriptions',
  {
    id: text('id').primaryKey(),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    kinds: text('kinds', { mode: 'json' }).$type<NotifyKind[]>().notNull(),
    userId: text('user_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    lastSuccessAt: text('last_success_at'),
    lastError: text('last_error'),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  },
  (t) => [uniqueIndex('push_subscriptions_endpoint_uq').on(t.endpoint)],
);

/**
 * Mail outbox (CONTRACT "Email"): one row per notification / digest / test mail of a user. `payload` is JSON
 * (MailNotificationItem | ProjectDigest | {}); the body is rendered at send time, so due notification rows of one user
 * merge into one mail (`batchId`). `sendAfter` = end of the batching window; `toEmail` = the address at enqueue time.
 */
export const mailDeliveries = sqliteTable(
  'mail_deliveries',
  {
    id: text('id').primaryKey(),
    /** Null for a `message` row to an address that is not a user (an invite). */
    userId: text('user_id').references(() => users.id),
    toEmail: text('to_email').notNull(),
    /** No CHECK in the table: the app validates (MAIL_KINDS), so a new kind needs no table rebuild. */
    kind: text('kind', { enum: MAIL_KINDS }).notNull(),
    projectId: text('project_id'),
    payload: text('payload', { mode: 'json' }).$type<unknown>().notNull(),
    status: text('status', { enum: MAIL_STATUSES }).notNull(),
    sendAfter: text('send_after').notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: text('next_attempt_at'),
    leaseUntil: text('lease_until'),
    lastAttemptAt: text('last_attempt_at'),
    error: text('error'),
    messageId: text('message_id'),
    batchId: text('batch_id'),
    createdAt: text('created_at').notNull(),
    sentAt: text('sent_at'),
  },
  (t) => [
    index('mail_deliveries_due_idx').on(t.status, t.nextAttemptAt),
    index('mail_deliveries_user_idx').on(t.userId, t.createdAt),
    check('mail_deliveries_kind_check', sql`${t.kind} IN ('notification','digest','test')`),
    check('mail_deliveries_status_check', sql`${t.status} IN ('pending','sent','failed')`),
  ],
);

/**
 * Task watchers (CONTRACT "Watchers and notifications"): users only. An explicit Unwatch keeps the row with
 * `unwatched_at` set, so auto-watch never adds the user again; active watchers have `unwatched_at` null.
 */
export const taskWatchers = sqliteTable(
  'task_watchers',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    projectId: text('project_id').notNull(),
    source: text('source', { enum: WATCH_SOURCES }).notNull(),
    createdAt: text('created_at').notNull(),
    unwatchedAt: text('unwatched_at'),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.userId] }),
    index('task_watchers_user_idx').on(t.userId),
    check('task_watchers_source_check', sql`${t.source} IN ('manual','creator','answer','asked')`),
  ],
);

/** Due notifications already sent per (task, state, due date); the scanner skips these (CONTRACT "Due dates", Notifications). */
export const taskDueNotifications = sqliteTable(
  'task_due_notifications',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    state: text('state').notNull(),
    dueDate: text('due_date').notNull(),
    notifiedAt: text('notified_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.state, t.dueDate] })],
);

/**
 * Per-user notification settings: `scope` `'*'` = the global NotificationSettings, else a project id with its
 * ProjectNotificationOverride. `settings` is JSON; read it with `parseStoredNotificationSettings` (lenient).
 */
export const userNotificationSettings = sqliteTable(
  'user_notification_settings',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    scope: text('scope').notNull(),
    settings: text('settings', { mode: 'json' }).$type<unknown>().notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.scope] })],
);

/** The in-app notification feed: one row per (routed notification, recipient with the `inApp` channel). */
export const notifications = sqliteTable(
  'notifications',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    projectId: text('project_id').notNull(),
    taskId: text('task_id'),
    subtaskId: text('subtask_id'),
    activityId: text('activity_id'),
    kind: text('kind').$type<NotifyKind>().notNull(),
    reason: text('reason').$type<NotificationReason>().notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    url: text('url').notNull(),
    actorName: text('actor_name'),
    createdAt: text('created_at').notNull(),
    readAt: text('read_at'),
  },
  (t) => [
    index('notifications_user_idx').on(t.userId, t.createdAt),
    index('notifications_unread_idx').on(t.userId).where(sql`${t.readAt} IS NULL`),
  ],
);

/**
 * Recurring tasks (CONTRACT "Recurring tasks"): a cron schedule per project that creates a task per run. `name` is
 * COLLATE NOCASE in the DDL (unique per project case-insensitively). `next_run_at` is null while disabled.
 */
export const schedules = sqliteTable(
  'schedules',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    cron: text('cron').notNull(),
    /** IANA time zone the cron fields are read in. */
    timezone: text('timezone').notNull().default('UTC'),
    title: text('title').notNull(),
    description: text('description'),
    templateId: text('template_id').references(() => taskTemplates.id, { onDelete: 'set null' }),
    milestoneId: text('milestone_id').references(() => milestones.id, { onDelete: 'set null' }),
    /** Labels each run's task gets, as label ids (rename-safe; ids of labels deleted since are skipped). */
    labelIds: text('label_ids', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    /** Scheduled runs that failed in a row (backoff / auto-disable); reset by a successful run or re-enabling. */
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    lastError: text('last_error'),
    lastFailedAt: text('last_failed_at'),
    lastRunAt: text('last_run_at'),
    nextRunAt: text('next_run_at'),
    /** The task the last run created (the previous instance of the `blockedBy` rule). */
    lastTaskId: text('last_task_id').references(() => tasks.id, { onDelete: 'set null' }),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('schedules_project_name_uq').on(t.projectId, t.name),
    index('schedules_due_idx').on(t.enabled, t.nextRunAt),
  ],
);

/**
 * Periodic project digest (CONTRACT "Project digest"): the project's schedule, 1:1 with the project (no row =
 * disabled). Deleting the webhook removes the setting. `last_run_at` is the end of the last digest window (the setup
 * time before the first run), so consecutive windows are contiguous.
 */
export const projectDigests = sqliteTable(
  'project_digests',
  {
    projectId: text('project_id')
      .primaryKey()
      .references(() => projects.id, { onDelete: 'cascade' }),
    cron: text('cron').notNull(),
    timezone: text('timezone').notNull().default('UTC'),
    webhookId: text('webhook_id')
      .notNull()
      .references(() => webhooks.id, { onDelete: 'cascade' }),
    lastRunAt: text('last_run_at').notNull(),
    nextRunAt: text('next_run_at'),
    /** Scheduled digests that failed in a row (backoff / auto-disable); reset by a successful run or re-saving the schedule. */
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    lastError: text('last_error'),
    lastFailedAt: text('last_failed_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('project_digests_due_idx').on(t.nextRunAt)],
);

/**
 * Why a project's digest was switched off while its schedule row is gone (CONTRACT "Project digest"): `webhook_deleted`
 * is written when the digest's webhook is deleted. One row per project; dropped on dismiss or when the schedule is saved.
 */
export const projectDigestNotices = sqliteTable('project_digest_notices', {
  projectId: text('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  reason: text('reason').notNull(),
  webhookName: text('webhook_name').notNull(),
  createdAt: text('created_at').notNull(),
});

/**
 * Board review settings of a project (CONTRACT "Board review"): heuristic thresholds, the review's own schedule
 * (`enabled` + cron, independent of the digest) and the last stored result. No row = defaults, schedule off.
 */
export const projectReviews = sqliteTable(
  'project_reviews',
  {
    projectId: text('project_id')
      .primaryKey()
      .references(() => projects.id, { onDelete: 'cascade' }),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
    cron: text('cron').notNull(),
    timezone: text('timezone').notNull().default('UTC'),
    staleDays: integer('stale_days').notNull().default(3),
    questionDays: integer('question_days').notNull().default(2),
    minSteps: integer('min_steps').notNull().default(2),
    duplicateThreshold: real('duplicate_threshold').notNull().default(0.8),
    allowProposals: integer('allow_proposals', { mode: 'boolean' }).notNull().default(false),
    postMessage: integer('post_message', { mode: 'boolean' }).notNull().default(true),
    lastRunAt: text('last_run_at'),
    nextRunAt: text('next_run_at'),
    /** JSON ReviewReport of the last run (each kind cut to REVIEW_LIMITS.listMax). */
    lastResult: text('last_result', { mode: 'json' }).$type<ReviewReport>(),
    /** Scheduled runs that failed in a row (backoff / auto-disable); reset by a successful run or re-saving. */
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    lastError: text('last_error'),
    lastFailedAt: text('last_failed_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('project_reviews_due_idx').on(t.nextRunAt)],
);

/**
 * Saved filter views (CONTRACT "Saved views"). `name` is COLLATE NOCASE in the DDL (unique per project, case-
 * insensitively); `query` = flat JSON object of List / Board URL params; at most one `is_default` row per project
 * (partial unique index in the DDL).
 */
export const views = sqliteTable(
  'views',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    tab: text('tab', { enum: VIEW_TABS }).notNull().default('board'),
    query: text('query', { mode: 'json' }).$type<ViewQuery>().notNull(),
    isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('views_project_name_uq').on(t.projectId, t.name),
    uniqueIndex('views_project_default_uq').on(t.projectId).where(sql`${t.isDefault} = 1`),
  ],
);

/**
 * Named leases (CONTRACT "Leader lease"): `holder` (one server process) owns `name` until `expires_at`. Written only
 * by `src/leader.ts` with raw SQL (one atomic upsert); declared here to keep the schema complete.
 */
export const leases = sqliteTable('leases', {
  name: text('name').primaryKey(),
  holder: text('holder').notNull(),
  expiresAt: text('expires_at').notNull(),
});

/**
 * `awm worker` slots (CONTRACT "Workers"): each one is a normal agent (`worker-<host>-<slot>`); this row adds host,
 * slot and display config. `stoppedAt` null = running (or crashed: see the agent's staleness). `labelId` has no FK
 * (the marker label may be deleted).
 */
export const workers = sqliteTable('workers', {
  agentId: text('agent_id')
    .primaryKey()
    .references(() => agents.id, { onDelete: 'cascade' }),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'cascade' }),
  host: text('host').notNull(),
  slot: integer('slot').notNull(),
  pid: integer('pid'),
  /** AWM version of the worker process. */
  version: text('version').notNull(),
  labelId: text('label_id'),
  config: text('config', { mode: 'json' }).$type<Record<string, unknown>>().notNull().default({}),
  startedAt: text('started_at').notNull(),
  stoppedAt: text('stopped_at'),
});

/** Named TTL-bound mutex per project (CONTRACT "Project leases"); not the leader `leases` table. */
export const projectLeases = sqliteTable(
  'project_leases',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    holderAgentId: text('holder_agent_id').notNull(),
    taskId: text('task_id'),
    note: text('note'),
    ttlSeconds: integer('ttl_seconds').notNull(),
    acquiredAt: text('acquired_at').notNull(),
    renewedAt: text('renewed_at').notNull(),
    expiresAt: text('expires_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.name] })],
);

/** FIFO queue of agents waiting for a project lease (CONTRACT "Project leases"); `seenAt` = waiter liveness. */
export const projectLeaseWaiters = sqliteTable(
  'project_lease_waiters',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    agentId: text('agent_id').notNull(),
    taskId: text('task_id'),
    note: text('note'),
    ttlSeconds: integer('ttl_seconds').notNull(),
    enqueuedAt: text('enqueued_at').notNull(),
    seenAt: text('seen_at').notNull(),
  },
  (t) => [
    uniqueIndex('project_lease_waiters_agent_uq').on(t.projectId, t.name, t.agentId),
    index('idx_project_lease_waiters_queue').on(t.projectId, t.name, t.enqueuedAt),
  ],
);

/** Named counter per project (CONTRACT "Number reservations"): kind/width fixed at creation, `floor` only grows. */
export const projectCounters = sqliteTable(
  'project_counters',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind').notNull(),
    width: integer('width').notNull().default(0),
    floor: text('floor'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.name] })],
);

/** A number taken for a task (CONTRACT "Number reservations"); one active row per (project, counter, value). */
export const numberReservations = sqliteTable(
  'number_reservations',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    counter: text('counter').notNull(),
    value: text('value').notNull(),
    taskId: text('task_id'),
    agentId: text('agent_id'),
    userId: text('user_id'),
    note: text('note'),
    status: text('status').notNull().default('active'),
    releaseReason: text('release_reason'),
    createdAt: text('created_at').notNull(),
    releasedAt: text('released_at'),
  },
  (t) => [
    uniqueIndex('number_reservations_active_uq').on(t.projectId, t.counter, t.value).where(sql`status = 'active'`),
    index('idx_number_reservations_counter').on(t.projectId, t.counter, t.status),
  ],
);

/** An advisory path reservation of a task (reserve_paths); one row per (task, pattern), overlaps only warn. */
export const taskPathReservations = sqliteTable(
  'task_path_reservations',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    projectId: text('project_id').notNull(),
    agentId: text('agent_id'),
    pattern: text('pattern').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('task_path_reservations_task_pattern_uq').on(t.taskId, t.pattern),
    index('idx_task_path_reservations_project').on(t.projectId),
  ],
);

/** A thumbs up / down on a task's handoff (AWM-616): one row per (task, handoff `createdAt`, rater). */
export const handoffFeedback = sqliteTable(
  'handoff_feedback',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    projectId: text('project_id').notNull(),
    handoffCreatedAt: text('handoff_created_at').notNull(),
    kind: text('kind').notNull(),
    reason: text('reason'),
    comment: text('comment'),
    userId: text('user_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('idx_handoff_feedback_project').on(t.projectId, t.updatedAt)],
);

/** Board-wide runtime settings (CONTRACT "Server config"): `value` is a JSON scalar; no row = the env / CLI default. */
export const serverSettings = sqliteTable('server_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/** Cross-process event outbox (CONTRACT "Live updates across processes"): one row per bus emit, `payload` = JSON ServerEvent. */
export const serverEvents = sqliteTable(
  'server_events',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    projectId: text('project_id'),
    origin: text('origin').notNull(),
    payload: text('payload').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_server_events_created').on(t.createdAt)],
);

/**
 * One attempt of a worker on a task (CONTRACT "Workers"). `phase` / `outcome` are validated by zod only (no CHECK in
 * the DDL); `outcome` null = the run is open (at most one open run per agent, enforced by the workers service).
 */
export const workerRuns = sqliteTable(
  'worker_runs',
  {
    id: text('id').primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    attempt: integer('attempt').notNull(),
    phase: text('phase', { enum: WORKER_PHASES }).notNull(),
    phaseAt: text('phase_at').notNull(),
    lastOutputAt: text('last_output_at'),
    branch: text('branch'),
    worktree: text('worktree'),
    sessionId: text('session_id'),
    prUrl: text('pr_url'),
    outcome: text('outcome', { enum: WORKER_OUTCOMES }),
    error: text('error'),
    exitCode: integer('exit_code'),
    escalated: integer('escalated', { mode: 'boolean' }).notNull().default(false),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
  },
  (t) => [
    index('idx_worker_runs_task').on(t.taskId, t.startedAt),
    index('idx_worker_runs_open').on(t.agentId).where(sql`${t.outcome} IS NULL`),
    index('idx_worker_runs_finished').on(t.agentId, t.finishedAt, t.startedAt).where(sql`${t.outcome} IS NOT NULL`),
  ],
);

/**
 * Devices (CONTRACT "Devices and forward-auth"): a phone or tablet that registered on the portal host. `tokenHash` =
 * sha256 hex of the global `awmd_` token (null until the device collects it after approval); `requestSecretHash` = the
 * pending browser's poll secret (cleared once the token is issued). `userId` = the user it acts for.
 */
export const devices = sqliteTable(
  'devices',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    status: text('status', { enum: DEVICE_STATUSES }).notNull().default('pending'),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    tokenHash: text('token_hash'),
    requestSecretHash: text('request_secret_hash'),
    createdAt: text('created_at').notNull(),
    approvedAt: text('approved_at'),
    approvedByUserId: text('approved_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    tokenIssuedAt: text('token_issued_at'),
    rejectedAt: text('rejected_at'),
    revokedAt: text('revoked_at'),
    lastSeenAt: text('last_seen_at'),
    lastIp: text('last_ip'),
    userAgent: text('user_agent'),
  },
  (t) => [
    uniqueIndex('devices_token_hash_uq').on(t.tokenHash).where(sql`${t.tokenHash} IS NOT NULL`),
    uniqueIndex('devices_request_secret_hash_uq')
      .on(t.requestSecretHash)
      .where(sql`${t.requestSecretHash} IS NOT NULL`),
    index('idx_devices_status').on(t.status, t.createdAt),
  ],
);

/** One session per (device, service host) while live (`revokedAt` null); a new callback revokes the old one. */
export const deviceSessions = sqliteTable(
  'device_sessions',
  {
    id: text('id').primaryKey(),
    deviceId: text('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    host: text('host').notNull(),
    tokenHash: text('token_hash').notNull(),
    createdAt: text('created_at').notNull(),
    lastSeenAt: text('last_seen_at'),
    lastIp: text('last_ip'),
    revokedAt: text('revoked_at'),
  },
  (t) => [
    uniqueIndex('device_sessions_token_hash_uq').on(t.tokenHash),
    uniqueIndex('device_sessions_live_uq').on(t.deviceId, t.host).where(sql`${t.revokedAt} IS NULL`),
    index('idx_device_sessions_device').on(t.deviceId, t.lastSeenAt),
  ],
);

/** One-time callback codes (`DEVICE_CODE_TTL_MS`), bound to a device and a service host; in the DB for blue/green. */
export const deviceCodes = sqliteTable(
  'device_codes',
  {
    codeHash: text('code_hash').primaryKey(),
    deviceId: text('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    host: text('host').notNull(),
    rd: text('rd').notNull(),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    usedAt: text('used_at'),
  },
  (t) => [index('idx_device_codes_expires').on(t.expiresAt)],
);

/** Test / lint / typecheck results reported for a task (migration 0080). */
export const taskChecks = sqliteTable(
  'task_checks',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    subtaskId: text('subtask_id'),
    agentId: text('agent_id'),
    kind: text('kind', { enum: ['test', 'lint', 'typecheck', 'check'] }).notNull(),
    status: text('status', { enum: ['passed', 'failed'] }).notNull(),
    command: text('command').notNull(),
    durationMs: integer('duration_ms'),
    total: integer('total'),
    failures: text('failures', { mode: 'json' })
      .$type<{ file?: string; name: string; message?: string }[]>()
      .notNull()
      .$defaultFn(() => []),
    retriedPass: text('retried_pass', { mode: 'json' })
      .$type<{ file: string; name: string }[]>()
      .notNull()
      .$defaultFn(() => []),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_task_checks_task').on(t.taskId, t.createdAt)],
);

/** Per-project counters of tests that passed only on a retry (migration 0080). */
export const flakyTests = sqliteTable(
  'flaky_tests',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    file: text('file').notNull(),
    name: text('name').notNull(),
    count: integer('count').notNull().default(0),
    firstSeen: text('first_seen').notNull(),
    lastSeen: text('last_seen').notNull(),
    taskIds: text('task_ids', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
  },
  (t) => [uniqueIndex('flaky_tests_uq').on(t.projectId, t.file, t.name)],
);

/** Daily Features tips report per project (`project_id` NULL = across all projects), migration 0083. */
export const tipsReports = sqliteTable(
  'tips_reports',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    day: text('day').notNull(),
    json: text('json').notNull(),
    markdown: text('markdown').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('tips_reports_project_day_uq').on(sql`COALESCE(${t.projectId}, '')`, t.day),
    index('idx_tips_reports_project_day').on(t.projectId, t.day),
  ],
);
