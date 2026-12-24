import { z } from 'zod';
import { cronProblem, isValidTimeZone } from './cron.js';
import { NotificationReasonSchema, NotifyKindSchema } from './notify.js';

export * from './cron.js';
export * from './notify.js';
export * from './pathPatterns.js';
export * from './repoUrl.js';
export * from './trace.js';

// ---------------------------------------------------------------------------
// Protocol versioning (see CONTRACT "Protocol versioning")
// ---------------------------------------------------------------------------

/**
 * Version of the agent-facing protocol (MCP instructions, CLAUDE.md block, plugin text, skills).
 * Bump only when agent behaviour must change (call order, tool names/args/statuses the instructions
 * mention, result fields agents must act on), never for wording fixes or optional new tools.
 * Unversioned (legacy) clients count as protocol 0.
 */
export const AWM_PROTOCOL_VERSION = 60 as const;

export const PROTOCOL_STATUSES = ['current', 'outdated', 'newer'] as const;
export const ProtocolStatusSchema = z.enum(PROTOCOL_STATUSES);
export type ProtocolStatus = z.infer<typeof ProtocolStatusSchema>;

/** Compares a client's declared protocol with the server's: missing or lower = outdated. */
export function protocolStatus(client?: number | null, server: number = AWM_PROTOCOL_VERSION): ProtocolStatus {
  if (client === undefined || client === null || client < server) return 'outdated';
  return client === server ? 'current' : 'newer';
}

/** `GET /api/meta` `embeddings` (authenticated; CONTRACT "Search"): full state of semantic search; absent on older servers. */
export const EmbeddingsHealthSchema = z.object({
  /** `AWM_EMBED` is not `off` and sqlite-vec is loaded. */
  enabled: z.boolean(),
  /** `AWM_EMBED_MODEL`. */
  model: z.string(),
  /** Vector search is usable (vectors stored, model not failing). */
  ready: z.boolean(),
  /** Searchable docs not embedded yet (cached a few seconds). */
  pending: z.number().int(),
  /** Docs with a stored vector. */
  embedded: z.number().int(),
});
export type EmbeddingsHealth = z.infer<typeof EmbeddingsHealthSchema>;

/** `GET /api/health` `embeddings`: the public probe shows only the two flags (no model name, no doc counts). */
export const EmbeddingsHealthPublicSchema = EmbeddingsHealthSchema.pick({ enabled: true, ready: true });
export type EmbeddingsHealthPublic = z.infer<typeof EmbeddingsHealthPublicSchema>;

/** `GET /api/meta`. */
export const MetaSchema = z.object({
  name: z.literal('awm'),
  serverVersion: z.string(),
  protocolVersion: z.number().int(),
  /** Optional server features (absent on servers older than the WebSocket endpoint). */
  features: z
    .object({
      ws: z.boolean(),
      /** GET reads as `req` / `res` messages over `/api/ws` (CONTRACT "Reads over WebSocket"); absent on older servers. */
      wsReads: z.boolean().optional(),
      /** SMTP is configured (`AWM_SMTP_URL`, CONTRACT "Email"); absent on older servers = off. */
      email: z.boolean().optional(),
      /** Agent identity verification mode (`AWM_AGENT_AUTH`, CONTRACT "Agent credentials"); absent on older servers. */
      agentAuth: z.enum(['off', 'warn', 'on']).optional(),
    })
    .optional(),
  /** Semantic-search state with model and counts; only on the authenticated `/api/meta`, not on `/api/health`. */
  embeddings: EmbeddingsHealthSchema.optional(),
  /** Plugin version released with this server build (CONTRACT "Protocol versioning"); absent on older servers. */
  latestPluginVersion: z.string().optional(),
});
export type Meta = z.infer<typeof MetaSchema>;

/** Connection pool of one server instance; only reported on PostgreSQL. */
export const DbPoolSchema = z.object({ size: z.number().int(), idle: z.number().int(), max: z.number().int() });
export type DbPool = z.infer<typeof DbPoolSchema>;

/** `GET /api/health`: `/api/meta` plus status (and the reduced embeddings flags on servers that have it). */
export const HealthSchema = MetaSchema.omit({ latestPluginVersion: true }).extend({
  status: z.enum(['ok', 'draining']),
  embeddings: EmbeddingsHealthPublicSchema.optional(),
  pool: DbPoolSchema.optional(),
});
export type Health = z.infer<typeof HealthSchema>;

/** Outcome of the off-host copy step of a scheduled backup (CONTRACT "Scheduled backups"). */
export const BackupCopyResultSchema = z.object({
  ok: z.boolean(),
  /** Where the copy went (a path or a redacted URL), when known. */
  target: z.string().optional(),
  error: z.string().optional(),
});
export type BackupCopyResult = z.infer<typeof BackupCopyResultSchema>;

/** `<backupDir>/awm-backup-state.json`: the last scheduled backup run. */
export const BackupLastRunSchema = z.object({
  lastRunAt: z.string(),
  ok: z.boolean(),
  /** Stage that failed (absent when everything worked). A retention failure keeps `ok: true`. */
  stage: z.enum(['backup', 'retention', 'copy']).optional(),
  /** Basename of the backup file (empty when the backup itself failed). */
  file: z.string(),
  bytes: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  error: z.string().optional(),
  pruned: z.array(z.string()),
  copy: BackupCopyResultSchema.optional(),
});
export type BackupLastRun = z.infer<typeof BackupLastRunSchema>;

/** `GET /api/health/details` `backup`: schedule, retention and the last run of the scheduled backups. */
export const BackupStatusSchema = z.object({
  enabled: z.boolean(),
  cron: z.string(),
  timeZone: z.string(),
  keep: z.number().int().nonnegative(),
  maxAgeDays: z.number().nonnegative(),
  dir: z.string(),
  nextRunAt: z.string().nullable(),
  last: BackupLastRunSchema.nullable(),
});
export type BackupStatus = z.infer<typeof BackupStatusSchema>;

/** Where an unhandled error was caught: a route handler (`http`) or the process-level handlers. */
export const UnhandledErrorSourceSchema = z.enum(['http', 'unhandledRejection', 'uncaughtException']);
export type UnhandledErrorSource = z.infer<typeof UnhandledErrorSourceSchema>;

/** One captured unhandled error (no request body or headers; `stack` is the server's own). */
export const UnhandledErrorSchema = z.object({
  at: z.string(),
  source: UnhandledErrorSourceSchema,
  name: z.string(),
  message: z.string(),
  stack: z.string().optional(),
  requestId: z.string().optional(),
  method: z.string().optional(),
  path: z.string().optional(),
});
export type UnhandledError = z.infer<typeof UnhandledErrorSchema>;

const OutboxCountsSchema = z.object({ pending: z.number().int(), failed: z.number().int() });

/** `GET /api/health/details` (admin only, never cached): the operator's view of one server instance. */
export const HealthDetailsSchema = z.object({
  status: z.enum(['ok', 'draining']),
  serverVersion: z.string(),
  protocolVersion: z.number().int(),
  startedAt: z.string(),
  uptimeSec: z.number(),
  /** This instance holds the leader lease (runs the background loops). */
  leader: z.boolean(),
  db: z.object({
    sizeBytes: z.number().int(),
    walBytes: z.number().int(),
    migrations: z.object({
      applied: z.number().int(),
      /** Highest applied migration id, null when none could be read. */
      latest: z.string().nullable(),
      /** Applied ids this build does not know (DB migrated by a newer release). */
      unknown: z.array(z.string()),
    }),
    pool: DbPoolSchema.optional(),
  }),
  outbox: z.object({ mail: OutboxCountsSchema, webhooks: OutboxCountsSchema }),
  embeddings: EmbeddingsHealthSchema.nullable(),
  email: z.object({ enabled: z.boolean() }),
  errors: z.object({
    /** Since this process started. */
    total: z.number().int(),
    bySource: z.object({
      http: z.number().int(),
      unhandledRejection: z.number().int(),
      uncaughtException: z.number().int(),
    }),
    /** Newest first, at most 20. */
    recent: z.array(UnhandledErrorSchema),
  }),
  /** Scheduled backups (CONTRACT "Scheduled backups"); absent when the server runs without a backup config (embedded / tests). */
  backup: BackupStatusSchema.optional(),
});
export type HealthDetails = z.infer<typeof HealthDetailsSchema>;

// ---------------------------------------------------------------------------
// Statuses
// ---------------------------------------------------------------------------

/**
 * Task statuses. `in_review` (CONTRACT "Review gate") exists only on tasks and only while the project has
 * `reviewRequired`; subtasks use SUBTASK_STATUSES.
 */
export const STATUSES = ['todo', 'in_progress', 'in_review', 'done', 'blocked'] as const;
export const StatusSchema = z.enum(STATUSES);
export type Status = z.infer<typeof StatusSchema>;

/** Subtask statuses: the task statuses without `in_review`. */
export const SUBTASK_STATUSES = ['todo', 'in_progress', 'done', 'blocked'] as const satisfies readonly Status[];
export const SubtaskStatusSchema = z.enum(SUBTASK_STATUSES);
export type SubtaskStatus = z.infer<typeof SubtaskStatusSchema>;

/** Statuses that record a Definition-of-Done check (`dodCheck`): finished, or finished and waiting for review. */
export const DOD_STATUSES = ['done', 'in_review'] as const satisfies readonly Status[];
export const isDodStatus = (s: Status): boolean => (DOD_STATUSES as readonly Status[]).includes(s);

// ---------------------------------------------------------------------------
// Priority and WIP limit (CONTRACT "Priority and WIP limit")
// ---------------------------------------------------------------------------

/** `p0` urgent, `p1` high, `p2` normal (default), `p3` low; the text order is the priority order. */
export const PRIORITIES = ['p0', 'p1', 'p2', 'p3'] as const;
export const PrioritySchema = z.enum(PRIORITIES);
export type Priority = z.infer<typeof PrioritySchema>;
export const DEFAULT_PRIORITY: Priority = 'p2';
/** Max project `wipLimit` (in_progress tasks per agent; 0 = off). */
export const WIP_LIMIT_MAX = 100;
/**
 * Paged task list order: board order (`position`), `priority` (then board order) or `due` (due date ascending, tasks
 * without one last, then board order).
 */
export const TASK_SORTS = ['position', 'priority', 'due'] as const;
export const TaskSortSchema = z.enum(TASK_SORTS);
export type TaskSort = z.infer<typeof TaskSortSchema>;

/**
 * A custom field named in a `sort` / `group` URL value: `field:<fieldId>` (CONTRACT "Custom fields", "Sort and group
 * by a field"). Field ids are nanoids.
 */
export type FieldRef = `field:${string}`;
const FIELD_REF_RE = /^field:[A-Za-z0-9_-]{1,64}$/;
export const isFieldRef = (v: unknown): v is FieldRef => typeof v === 'string' && FIELD_REF_RE.test(v);
export const FieldRefSchema = z.custom<FieldRef>(isFieldRef, { message: 'expected field:<fieldId>' });
export const fieldRef = (fieldId: string): FieldRef => `field:${fieldId}`;
/** The field id of a `field:<fieldId>` value, else null. */
export const fieldRefId = (v: string | null | undefined): string | null =>
  isFieldRef(v) ? v.slice('field:'.length) : null;

/** `GET /tasks/page` `sort`: a built-in order or `field:<fieldId>` (a custom field's value, see "Pagination"). */
export type TaskPageSort = TaskSort | FieldRef;
export const TaskPageSortSchema = z.union([TaskSortSchema, FieldRefSchema]);

// ---------------------------------------------------------------------------
// Estimates (CONTRACT "Estimates and actual time")
// ---------------------------------------------------------------------------

/** T-shirt sizes of an estimate, smallest first. */
export const ESTIMATE_SIZES = ['S', 'M', 'L', 'XL'] as const;
export const EstimateSizeSchema = z.enum(ESTIMATE_SIZES);
export type EstimateSize = z.infer<typeof EstimateSizeSchema>;
/** Minutes a size stands for when an estimate is compared with the actual time. */
export const ESTIMATE_SIZE_MINUTES: Record<EstimateSize, number> = { S: 30, M: 120, L: 480, XL: 1440 };
/** Longest estimate in minutes (30 days). */
export const ESTIMATE_MAX_MINUTES = 30 * 24 * 60;
/** An estimate: a size (`S` | `M` | `L` | `XL`) or a number of minutes. */
export const EstimateSchema = z.union([EstimateSizeSchema, z.number().int().min(1).max(ESTIMATE_MAX_MINUTES)]);
export type Estimate = z.infer<typeof EstimateSchema>;

/** Minutes as `45m`, `2h`, `2h12` (hours keep counting past a day). */
export const formatMinutes = (minutes: number): string => {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m}m`;
  const rest = m % 60;
  return `${Math.floor(m / 60)}h${rest === 0 ? '' : String(rest).padStart(2, '0')}`;
};

/** An estimate as shown: the size, or its minutes formatted (`90` -> `1h30`). */
export const formatEstimate = (e: Estimate): string => (typeof e === 'number' ? formatMinutes(e) : e);

/** The estimate in minutes (a size through ESTIMATE_SIZE_MINUTES). */
export const estimateMinutes = (e: Estimate): number => (typeof e === 'number' ? e : ESTIMATE_SIZE_MINUTES[e]);

/** Where an actual time comes from: time spent `in_progress` (activity log) or the measured subtask effort. */
export const ACTUAL_SOURCES = ['activity', 'effort'] as const;
export const ActualSourceSchema = z.enum(ACTUAL_SOURCES);
export type ActualSource = z.infer<typeof ActualSourceSchema>;

/**
 * Buckets of the estimate error (actual / estimate) in `ProjectMetrics.estimates`: `max` is the exclusive upper bound
 * of the ratio (null = no bound), in order.
 */
export const ESTIMATE_RATIO_BUCKETS = [
  { key: 'lt0.5', label: '< 0.5×', max: 0.5 },
  { key: '0.5-0.8', label: '0.5–0.8×', max: 0.8 },
  { key: '0.8-1.25', label: '0.8–1.25×', max: 1.25 },
  { key: '1.25-2', label: '1.25–2×', max: 2 },
  { key: 'gte2', label: '≥ 2×', max: null },
] as const;
export type EstimateRatioBucketKey = (typeof ESTIMATE_RATIO_BUCKETS)[number]['key'];

/** Index into ESTIMATE_RATIO_BUCKETS of an actual / estimate ratio. */
export const estimateRatioBucket = (ratio: number): number => {
  const i = ESTIMATE_RATIO_BUCKETS.findIndex((b) => b.max !== null && ratio < b.max);
  return i === -1 ? ESTIMATE_RATIO_BUCKETS.length - 1 : i;
};

// ---------------------------------------------------------------------------
// Entities (as returned by the API / MCP tools)
// ---------------------------------------------------------------------------

const Id = z.string().min(1);
const Timestamp = z.string(); // ISO 8601

// ---------------------------------------------------------------------------
// Linked files and commits (CONTRACT "Links")
// ---------------------------------------------------------------------------

/** Limits of linked files / commits: path length, per call (add_links) and per task or subtask. */
export const LINK_LIMITS = {
  pathMax: 500,
  filesPerCall: 100,
  commitsPerCall: 50,
  filesPerEntity: 200,
  commitsPerEntity: 100,
  prsPerCall: 20,
  prsPerEntity: 20,
} as const;

/** A file path (repo-relative preferred); normalised server-side (slashes, `./`, rootPath prefix). */
export const FilePathSchema = z.string().trim().min(1).max(LINK_LIMITS.pathMax);
/** A commit SHA (7-40 hex chars); lowercased server-side. */
export const CommitShaSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{7,40}$/, 'commit must be a 7-40 char hex SHA');

/** A pull request URL (http(s) only, safe as an `href`); query, hash and a trailing `/` are dropped server-side. */
export const PrUrlSchema = z.url({ protocol: /^https?$/ }).max(500);

export const LinksSchema = z.object({
  files: z.array(z.string()),
  commits: z.array(z.string()),
});
export type Links = z.infer<typeof LinksSchema>;

/** Where a commit's metadata came from (CONTRACT "Commit metadata"); precedence `plugin` > `github` > `manual`. */
export const COMMIT_META_SOURCES = ['plugin', 'github', 'manual'] as const;
export const CommitMetaSourceSchema = z.enum(COMMIT_META_SOURCES);
export type CommitMetaSource = z.infer<typeof CommitMetaSourceSchema>;

/** Limits of commit metadata: subject (first line of the message) and author name length. */
export const COMMIT_META_LIMITS = { subjectMax: 300, authorMax: 200 } as const;

/**
 * `TaskDetail.commitMeta[]`: stored metadata of one commit linked to the task or one of its subtasks (CONTRACT "Commit
 * metadata"), keyed per project by the stored (lowercase) SHA. The linked SHA in `commits` may be a prefix of `sha`.
 */
export const CommitMetaSchema = z.object({
  /** The stored SHA (lowercase; full when known, else as linked). */
  sha: z.string(),
  /** First line of the commit message; null when unknown. */
  subject: z.string().max(COMMIT_META_LIMITS.subjectMax).nullable(),
  /** Author name (`%an`); null when unknown. */
  author: z.string().max(COMMIT_META_LIMITS.authorMax).nullable(),
  /** GitHub login of the author (source `github` only); null otherwise. */
  authorLogin: z.string().nullable(),
  /** Author date of the commit; null when unknown. */
  committedAt: Timestamp.nullable(),
  source: CommitMetaSourceSchema,
  /** When the row was last written (or the last GitHub fetch attempt). */
  fetchedAt: Timestamp,
  /** Last GitHub fetch error (e.g. not found); null when the last write / fetch was ok. */
  error: z.string().nullable(),
});
export type CommitMeta = z.infer<typeof CommitMetaSchema>;

/**
 * `add_links` / `POST /api/tasks/:id/links` `commitMeta[]` item: caller-supplied metadata for one SHA of the same
 * call's `commits` (equal, or a prefix either way). `committedAt` is ISO 8601 with an offset (`%aI`).
 */
export const CommitMetaInputSchema = z.object({
  sha: CommitShaSchema,
  subject: z.string().trim().max(COMMIT_META_LIMITS.subjectMax).optional(),
  author: z.string().trim().max(COMMIT_META_LIMITS.authorMax).optional(),
  committedAt: z.iso.datetime({ offset: true }).optional(),
});
export type CommitMetaInput = z.infer<typeof CommitMetaInputSchema>;

/** True when SHAs `a` and `b` name the same commit: equal, or one is a prefix of the other (case-insensitive). */
export function shaMatches(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  return x.startsWith(y) || y.startsWith(x);
}

/** http(s) only, so it is safe as an `href`. Trailing `/` and `.git` are stripped server-side. */
const RepoUrl = z.url({ protocol: /^https?$/ }).max(500);

/** A github.com repository as `owner/repo` (CONTRACT "GitHub integration"). */
export const GITHUB_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export const GithubRepoSchema = z
  .string()
  .trim()
  .regex(GITHUB_REPO_RE, 'githubRepo must be "owner/repo"')
  .refine((s) => !s.endsWith('/.') && !s.endsWith('/..'), 'githubRepo must be "owner/repo"');

// ---------------------------------------------------------------------------
// Definition of done (per-project checklist, CONTRACT "Definition of done")
// ---------------------------------------------------------------------------

/** Max items of a project's Definition of Done. */
export const MAX_DOD_ITEMS = 20;
/** Max length of one DoD item text. */
export const DOD_ITEM_TEXT_MAX = 200;

/** When a DoD item can be checked: before the PR is merged, or only on the merged main. */
export const DOD_PHASES = ['before-merge', 'after-merge'] as const;
export const DodPhaseSchema = z.enum(DOD_PHASES);
export type DodPhase = z.infer<typeof DodPhaseSchema>;

/** One DoD item; ids are generated server-side and kept while the text is unchanged. No `phase` = `before-merge`. */
export const DodItemSchema = z.object({
  id: Id,
  text: z.string().min(1).max(DOD_ITEM_TEXT_MAX),
  phase: DodPhaseSchema.optional(),
});
export type DodItem = z.infer<typeof DodItemSchema>;

export const DodCheckItemSchema = DodItemSchema.omit({ phase: true }).extend({
  confirmed: z.boolean(),
  /** Why the item does not apply to this task; then `confirmed` is false and the item is not counted. */
  notApplicable: z.string().optional(),
});
export type DodCheckItem = z.infer<typeof DodCheckItemSchema>;

/** Snapshot of the project's DoD taken when the task became done, with the confirmed items. */
export const DodCheckSchema = z.object({
  /** When the snapshot was taken or its confirmations last changed. */
  checkedAt: Timestamp,
  items: z.array(DodCheckItemSchema),
});
export type DodCheck = z.infer<typeof DodCheckSchema>;

const DodTextInput = z.string().trim().min(1).max(DOD_ITEM_TEXT_MAX);

/**
 * `UpdateProjectInput.definitionOfDone`: ordered items (replace), texts unique case-insensitively. A plain text keeps
 * the phase of the existing item with that text; `{text, phase}` sets it.
 */
export const DodItemsInput = z
  .array(z.union([DodTextInput, z.object({ text: DodTextInput, phase: DodPhaseSchema })]))
  .max(MAX_DOD_ITEMS)
  .refine(
    (items) => new Set(items.map((i) => (typeof i === 'string' ? i : i.text).toLowerCase())).size === items.length,
    { message: 'Definition of done items must be unique (case-insensitive)' },
  );

/** One `dodNotApplicable` entry of `UpdateTaskInput`. */
export const DOD_NA_REASON_MAX = 500;
export const DodNotApplicableSchema = z.object({ id: Id, reason: z.string().trim().min(1).max(DOD_NA_REASON_MAX) });

export interface DodSummary {
  confirmed: number;
  total: number;
  /** Texts of the unconfirmed items, in order. */
  missing: string[];
}

/** Counts of a DoD check; null when no check was recorded. */
export function dodSummary(check: DodCheck | null | undefined): DodSummary | null {
  if (!check) return null;
  const items = check.items.filter((i) => !i.notApplicable);
  const missing = items.filter((i) => !i.confirmed).map((i) => i.text);
  return { confirmed: items.length - missing.length, total: items.length, missing };
}

// ---------------------------------------------------------------------------
// Agent cleanup (per-project setting, CONTRACT "Agent cleanup")
// ---------------------------------------------------------------------------

/** Bounds of `AgentCleanup.idleMinutes` (1 minute .. 7 days). */
export const AGENT_CLEANUP_IDLE_MIN = 1;
export const AGENT_CLEANUP_IDLE_MAX = 10_080;

/**
 * When the server hides (soft-removes) a project's agents from the agent lists: `enabled` turns the cleanup on;
 * then an agent silent for `idleMinutes` is removed, and with `onTaskDone` an agent whose last open task became
 * done is removed too. A removed agent's next call restores it.
 */
export const AgentCleanupSchema = z.object({
  enabled: z.boolean(),
  idleMinutes: z.number().int().min(AGENT_CLEANUP_IDLE_MIN).max(AGENT_CLEANUP_IDLE_MAX),
  onTaskDone: z.boolean(),
});
export type AgentCleanup = z.infer<typeof AgentCleanupSchema>;

/** The setting of a new project (AWM-541): on, 10 idle minutes, on task done. Projects from before migration 0021 keep its DDL default (off, 30 minutes) until edited. */
export const DEFAULT_AGENT_CLEANUP: AgentCleanup = Object.freeze({ enabled: true, idleMinutes: 10, onTaskDone: true });

/** Bounds of `AutoResumeSettings.delayMin` (1 minute .. 7 days) and `maxAttempts`. */
export const AUTO_RESUME_DELAY_MIN = 1;
export const AUTO_RESUME_DELAY_MAX = 10_080;
export const AUTO_RESUME_ATTEMPTS_MIN = 1;
export const AUTO_RESUME_ATTEMPTS_MAX = 10;

/**
 * Orphan auto-resume of a project: with `enabled`, a task whose agent went stale is resumed after `delayMin` minutes,
 * at most `maxAttempts` times.
 */
export const AutoResumeSettingsSchema = z.object({
  enabled: z.boolean(),
  delayMin: z.number().int().min(AUTO_RESUME_DELAY_MIN).max(AUTO_RESUME_DELAY_MAX),
  maxAttempts: z.number().int().min(AUTO_RESUME_ATTEMPTS_MIN).max(AUTO_RESUME_ATTEMPTS_MAX),
});
export type AutoResumeSettings = z.infer<typeof AutoResumeSettingsSchema>;

/** The setting of a project that never set it: off, 30 minutes, 2 attempts. */
export const DEFAULT_AUTO_RESUME: AutoResumeSettings = Object.freeze({ enabled: false, delayMin: 30, maxAttempts: 2 });

/** `UpdateProjectInput.autoResume`: the fields to change (omitted ones are kept). */
export const UpdateAutoResumeInputSchema = AutoResumeSettingsSchema.partial();
export type UpdateAutoResumeInput = z.infer<typeof UpdateAutoResumeInputSchema>;

/** Stored value (JSON column, possibly null or malformed) -> settings; invalid or missing fields fall back to the defaults. */
export function resolveAutoResume(stored: unknown): AutoResumeSettings {
  const obj = typeof stored === 'string' ? safeJson(stored) : stored;
  const parsed = AutoResumeSettingsSchema.safeParse({ ...DEFAULT_AUTO_RESUME, ...(isPlainObject(obj) ? obj : {}) });
  return parsed.success ? parsed.data : { ...DEFAULT_AUTO_RESUME };
}
function safeJson(v: string): unknown {
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `UpdateProjectInput.agentCleanup`: the fields to change (omitted ones are kept). */
export const AgentCleanupPatchInput = AgentCleanupSchema.partial();
export type AgentCleanupPatchInput = z.infer<typeof AgentCleanupPatchInput>;

// ---------------------------------------------------------------------------
// Gates (per-project checks before push / PR / merge, CONTRACT "Gates")
// ---------------------------------------------------------------------------

/** `warn`: gate findings are shown to the agent; `block`: the plugin holds the step back while a gate fails. */
export const GATE_MODES = ['warn', 'block'] as const;
export type GateMode = (typeof GATE_MODES)[number];

/** The steps the plugin gates: `git push`, `gh pr create`, `gh pr merge`. */
export const GATE_STEPS = ['push', 'pr-create', 'pr-merge'] as const;
export type GateStep = (typeof GATE_STEPS)[number];

/** The step a recorded gate check ran for: a gated step, or `manual` (the `awm-gate.mjs` CLI run by hand). */
export const GATE_CHECK_STEPS = [...GATE_STEPS, 'manual'] as const;
export type GateCheckStep = (typeof GATE_CHECK_STEPS)[number];

/**
 * The gates this release knows; `review` is the second-model review, a `record` gate judged from `GateCheck.review`
 * (reviewState). `GateResult.gate` is an open name (GATE_NAME_RE), so an older web or server still shows a newer gate.
 */
export const GATE_NAMES = ['size', 'protectedPaths', 'testChange', 'build', 'test', 'review'] as const;
export type GateName = (typeof GATE_NAMES)[number];

/** A gate name in a recorded result: camelCase, 1-40 chars (an open set, see GATE_NAMES). */
export const GATE_NAME_RE = /^[a-z][A-Za-z0-9]{0,39}$/;
const GateNameSchema = z.string().regex(GATE_NAME_RE, 'gate must be a camelCase name (1-40 chars)');

/** Limits of the gate settings and records. */
export const GATE_LIMITS = {
  globMax: 200,
  globsPerList: 50,
  commandMax: 1000,
  baseBranchMax: 200,
  countMax: 1_000_000,
  timeoutMinSec: 10,
  timeoutMaxSec: 3600,
  resultsMax: 20,
  detailMax: 500,
  outputMax: 4000,
  /** Total chars of the command output tails in one gate note. */
  noteOutputsMax: 6000,
} as const;

/** One glob (repo-relative, `/` separated; a pattern without `/` matches the basename at any depth). */
export const GateGlob = z.string().trim().min(1).max(GATE_LIMITS.globMax);
const GateGlobList = z.array(GateGlob).max(GATE_LIMITS.globsPerList);
const GateCount = z.number().int().min(1).max(GATE_LIMITS.countMax).nullable();
/** A shell command run by `awm-gate.mjs` on the agent's machine; '' is stored as null (off). */
const GateCommand = z
  .string()
  .trim()
  .max(GATE_LIMITS.commandMax)
  .nullable()
  .transform((s) => (s === '' ? null : s));

// Second-model review (CONTRACT "Gates" > "Second-model review"): the `review` gate's setting and record.

/** What the reviewer looks for: `security` (injection, authz, secrets, unsafe exec / paths), `correctness`, `any`. */
export const REVIEW_FOCUSES = ['security', 'correctness', 'any'] as const;
export type ReviewFocus = (typeof REVIEW_FOCUSES)[number];

/** Severity of one review finding (a finding without one counts as `medium`). */
export const REVIEW_SEVERITIES = ['low', 'medium', 'high'] as const;
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];

/** A severity bound: `none` + REVIEW_SEVERITIES, ascending (`maxFindingsSeverity`, `ReviewRecord.maxSeverity`). */
export const REVIEW_SEVERITY_LEVELS = ['none', ...REVIEW_SEVERITIES] as const;
export type ReviewSeverityLevel = (typeof REVIEW_SEVERITY_LEVELS)[number];

/** The outcome of a review run. */
export const REVIEW_VERDICTS = ['pass', 'fail'] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

/** The reviewer's verdict on one candidate finding (`awm-review.mjs apply`). */
export const REVIEW_FINDING_STATUSES = ['confirmed', 'uncertain', 'rejected'] as const;
export type ReviewFindingStatus = (typeof REVIEW_FINDING_STATUSES)[number];

/** Reviewer model aliases (the values of SUBTASK_MODELS, which is declared further down). */
export const REVIEW_MODELS = ['haiku', 'sonnet', 'opus', 'fable'] as const;
export type ReviewModel = (typeof REVIEW_MODELS)[number];

/** The `/awm:awm-review` levels (low = haiku, medium = sonnet, high = opus unless the gate forces a model). */
export const REVIEW_LEVELS = ['low', 'medium', 'high'] as const;
export type ReviewLevel = (typeof REVIEW_LEVELS)[number];

/** Max of each `ReviewRecord.counts` value. */
export const REVIEW_COUNT_MAX = 10_000;

/** `ProjectGates.review`: the review gate's setting (absent = off). A PATCH replaces it as a whole object. */
export const ReviewGateSchema = z.object({
  enabled: z.boolean(),
  focus: z.enum(REVIEW_FOCUSES),
  /** The reviewer model the gate forces; null = by diff size (the awm-review level's model). */
  model: z.enum(REVIEW_MODELS).nullable(),
  /** The highest severity of a CONFIRMED finding that still passes (`none` = any confirmed finding fails). */
  maxFindingsSeverity: z.enum(REVIEW_SEVERITY_LEVELS),
  /** The gated steps that require a fresh passing review. */
  steps: z.array(z.enum(GATE_STEPS)).max(GATE_STEPS.length),
});
export type ReviewGate = z.infer<typeof ReviewGateSchema>;

/** The review gate of a project that never set it: off, any focus, model by diff size, `low` tolerated, `pr-merge`. */
export const DEFAULT_REVIEW_GATE: ReviewGate = Object.freeze({
  enabled: false,
  focus: 'any',
  model: null,
  maxFindingsSeverity: 'low',
  steps: Object.freeze(['pr-merge']) as GateStep[],
} satisfies ReviewGate);

const ReviewCount = z.number().int().min(0).max(REVIEW_COUNT_MAX);

/** The latest second-model review of a task (`GateCheck.review`), recorded by `awm-review.mjs apply`. */
export const ReviewRecordSchema = z.object({
  reviewedAt: Timestamp,
  /** HEAD at review time (full lowercase hex commit id, `FULL_SHA_RE`). */
  sha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 'sha must be a full 40- or 64-char lowercase hex SHA'),
  /** The worktree had uncommitted changes: the review did not see exactly `sha`, so it is never fresh. */
  dirty: z.boolean(),
  verdict: z.enum(REVIEW_VERDICTS),
  focus: z.enum(REVIEW_FOCUSES),
  /** The reviewer model that ran. */
  model: z.enum(REVIEW_MODELS),
  level: z.enum(REVIEW_LEVELS),
  /** Findings by reviewer status; `filed` = confirmed findings filed as new `review:` subtasks (dedupe skips some). */
  counts: z.object({ confirmed: ReviewCount, uncertain: ReviewCount, rejected: ReviewCount, filed: ReviewCount }),
  /** The highest severity among the confirmed findings (`none` without any; a finding without severity = medium). */
  maxSeverity: z.enum(REVIEW_SEVERITY_LEVELS),
  /** The agent that recorded it (`x-awm-agent-id`); null for a user / anonymous call. */
  agentId: Id.nullable(),
});
export type ReviewRecord = z.infer<typeof ReviewRecordSchema>;

/** `POST /api/tasks/:id/review-record`: a review record without `reviewedAt` / `agentId` (the server sets both). */
export const ReviewRecordInput = ReviewRecordSchema.omit({ reviewedAt: true, agentId: true });
export type ReviewRecordInput = z.infer<typeof ReviewRecordInput>;

/**
 * A project's gate settings (CONTRACT "Gates"). Keys added later (e.g. `review`) MUST be `.optional()` (absent =
 * off), so the stored JSON never needs a rewrite.
 */
export const ProjectGatesSchema = z.object({
  enabled: z.boolean(),
  mode: z.enum(GATE_MODES),
  /** The steps the gates run before. */
  steps: z.array(z.enum(GATE_STEPS)).max(GATE_STEPS.length),
  /** The base the diff is taken against; null = auto (origin/HEAD, origin/main, origin/master, main, master). */
  baseBranch: z
    .string()
    .trim()
    .max(GATE_LIMITS.baseBranchMax)
    .nullable()
    .transform((s) => (s === '' ? null : s)),
  /** Max changed lines (added + deleted) of the non-ignored files; null = off. */
  maxLines: GateCount,
  /** Max changed non-ignored files; null = off. */
  maxFiles: GateCount,
  /** Left out of the size count (lock files by default). */
  ignorePaths: GateGlobList,
  /** A change to a matching file fails the gate; [] = off. */
  protectedPaths: GateGlobList,
  /** A source change needs a changed file matching `testPathPatterns`. */
  requireTestChange: z.boolean(),
  testPathPatterns: GateGlobList,
  /** Admin-only: run by `awm-gate.mjs` on the agent's machine; null = off. */
  buildCommand: GateCommand,
  /** Admin-only: run by `awm-gate.mjs` on the agent's machine; null = off. */
  testCommand: GateCommand,
  commandTimeoutSec: z.number().int().min(GATE_LIMITS.timeoutMinSec).max(GATE_LIMITS.timeoutMaxSec),
  /** The second-model review gate; absent = off (DEFAULT_REVIEW_GATE). Replaced as a whole by a PATCH. */
  review: ReviewGateSchema.optional(),
});
export type ProjectGates = z.infer<typeof ProjectGatesSchema>;

/** The gate settings of a project that never changed them: off (deep-frozen). */
export const DEFAULT_PROJECT_GATES: ProjectGates = Object.freeze({
  enabled: false,
  mode: 'warn',
  steps: Object.freeze(['push', 'pr-create', 'pr-merge']) as GateStep[],
  baseBranch: null,
  maxLines: null,
  maxFiles: null,
  ignorePaths: Object.freeze(['**/pnpm-lock.yaml', '**/package-lock.json', '**/yarn.lock']) as string[],
  protectedPaths: Object.freeze<string[]>([]) as string[],
  requireTestChange: false,
  testPathPatterns: Object.freeze([
    '**/*.test.*',
    '**/*.spec.*',
    '**/test/**',
    '**/tests/**',
    '**/__tests__/**',
  ]) as string[],
  buildCommand: null,
  testCommand: null,
  commandTimeoutSec: 600,
} satisfies ProjectGates);

/** `UpdateProjectInput.gates`: the fields to change, merged into the current settings (arrays replace). */
export const ProjectGatesPatchInput = ProjectGatesSchema.partial();
export type ProjectGatesPatchInput = z.infer<typeof ProjectGatesPatchInput>;

export const GATE_RESULT_STATUSES = ['pass', 'fail', 'skip'] as const;
export type GateResultStatus = (typeof GATE_RESULT_STATUSES)[number];

/** The outcome of one gate. */
export const GateResultSchema = z.object({
  gate: GateNameSchema,
  status: z.enum(GATE_RESULT_STATUSES),
  detail: z.string().max(GATE_LIMITS.detailMax),
});
export type GateResult = z.infer<typeof GateResultSchema>;

/** A full lowercase commit id: 40 hex (SHA-1) or 64 hex (SHA-256 object format). */
export const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The command gates (`GateResult.gate` names) with a project command: `build` = `buildCommand`, `test` = `testCommand`. */
export const GATE_COMMAND_GATES = ['build', 'test'] as const;
export type GateCommandGate = (typeof GATE_COMMAND_GATES)[number];

/**
 * The commands a gate check ran with (`GateCheck.commands`): the project's trimmed `buildCommand` / `testCommand` at
 * check time, null = off. A check run with other commands than the current ones is stale (CONTRACT "Gates").
 */
export const GateCommandsSchema = z.object({
  build: z.string().max(GATE_LIMITS.commandMax).nullable(),
  test: z.string().max(GATE_LIMITS.commandMax).nullable(),
});
export type GateCommands = z.infer<typeof GateCommandsSchema>;

/** The latest gate check of a task (`Task.gateCheck`), recorded by the plugin. */
export const GateCheckSchema = z.object({
  checkedAt: Timestamp,
  step: z.enum(GATE_CHECK_STEPS),
  /** The full HEAD sha the check ran on: 40 hex (SHA-1) or 64 hex (a SHA-256 repository). */
  sha: z.string().regex(FULL_SHA_RE, 'sha must be a full 40- or 64-char lowercase hex SHA'),
  /** The base ref the diff was taken against (e.g. `origin/main`). */
  base: z.string().max(GATE_LIMITS.baseBranchMax),
  /** The worktree had uncommitted changes (a command gate result is then not fresh for `sha`). */
  dirty: z.boolean(),
  mode: z.enum(GATE_MODES),
  /** No result `fail`; computed by the server. */
  ok: z.boolean(),
  results: z.array(GateResultSchema).max(GATE_LIMITS.resultsMax),
  /**
   * The latest second-model review (kept across gate checks); absent / null = none. A review recorded before any gate
   * check creates a stub check (`results: []`, step `manual`, ok true).
   */
  review: ReviewRecordSchema.nullish(),
  /** The commands the command gates ran with; absent on checks of an older plugin (then not judged). */
  commands: GateCommandsSchema.optional(),
});
export type GateCheck = z.infer<typeof GateCheckSchema>;

/** The project's current command of a command gate (trimmed; null = off). */
export function gateCommandOf(
  gates: Pick<ProjectGates, 'buildCommand' | 'testCommand'>,
  gate: GateCommandGate,
): string | null {
  const v = gate === 'build' ? gates.buildCommand : gates.testCommand;
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

/**
 * The command gates whose command changed since `check` ran: configured now (`gates`) and recorded with another
 * command (or none) in `check.commands`. [] without a check, without `gates`, or for a check without `commands`
 * (recorded by an older plugin: not judged).
 */
export function staleCommandGates(
  check: Pick<GateCheck, 'commands'> | null | undefined,
  gates: Pick<ProjectGates, 'buildCommand' | 'testCommand'> | null | undefined,
): GateCommandGate[] {
  const recorded = check?.commands;
  if (!recorded || !gates) return [];
  return GATE_COMMAND_GATES.filter((g) => {
    const current = gateCommandOf(gates, g);
    return current !== null && (recorded[g] ?? null) !== current;
  });
}

/**
 * `POST /api/tasks/:id/gate-check`: a gate check without `checkedAt` / `ok` (the server sets both). `outputs` (gate
 * name -> output tail) go into the note entry only; `subtaskId` puts the note on that subtask. A `review` is dropped
 * (only `POST /api/tasks/:id/review-record` writes it; the server carries the stored one over).
 */
export const RecordGateCheckInput = GateCheckSchema.omit({ checkedAt: true, ok: true, review: true }).extend({
  subtaskId: Id.optional(),
  outputs: z.record(GateNameSchema, z.string().max(GATE_LIMITS.outputMax)).optional(),
});
export type RecordGateCheckInput = z.infer<typeof RecordGateCheckInput>;

export interface GateSummary {
  passed: number;
  failed: number;
  skipped: number;
  /** Names of the failed gates, in result order. */
  failedGates: string[];
}

/** Counts of a gate check; null when no check was recorded. */
export function gateSummary(check: Pick<GateCheck, 'results'> | null | undefined): GateSummary | null {
  if (!check) return null;
  const s: GateSummary = { passed: 0, failed: 0, skipped: 0, failedGates: [] };
  for (const r of check.results) {
    if (r.status === 'pass') s.passed++;
    else if (r.status === 'skip') s.skipped++;
    else {
      s.failed++;
      s.failedGates.push(r.gate);
    }
  }
  return s;
}

const GATE_NOTE_STATUS: Record<GateResultStatus, string> = { pass: 'ok', fail: 'FAIL', skip: 'skip' };

/** A code fence longer than any backtick run in `text` (at least three). */
const fenceFor = (text: string) => '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));

/**
 * The note entry of a recorded gate check (Markdown): a summary line, one line per result, then the output tail of
 * each failing gate in `outputs` (fenced; at most GATE_LIMITS.noteOutputsMax chars in total, the end of each kept).
 */
export function formatGateNote(
  check: Pick<GateCheck, 'step' | 'sha' | 'base' | 'dirty' | 'mode' | 'results'>,
  outputs?: Record<string, string> | null,
): string {
  const s = gateSummary(check)!;
  const counts = `${s.passed} passed, ${s.failed} failed${s.skipped > 0 ? `, ${s.skipped} skipped` : ''}`;
  const dirty = check.dirty ? ', uncommitted changes' : '';
  const lines = [
    `gates: ${counts} — HEAD ${check.sha.slice(0, 7)} vs ${check.base} (${check.step}, mode ${check.mode})${dirty}`,
    '',
    ...check.results.map((r) => `- ${GATE_NOTE_STATUS[r.status]} ${r.gate}: ${r.detail}`),
  ];
  let budget: number = GATE_LIMITS.noteOutputsMax;
  for (const r of check.results) {
    if (r.status !== 'fail' || budget <= 1) continue;
    const raw = outputs?.[r.gate]?.trimEnd();
    if (!raw) continue;
    const tail = raw.length > budget ? `…${raw.slice(raw.length - budget + 1)}` : raw;
    budget -= tail.length;
    const fence = fenceFor(tail);
    lines.push('', `${r.gate} output:`, '', fence, tail, fence);
  }
  return lines.join('\n');
}

// Second-model review helpers (pure; the plugin keeps byte-for-byte equivalent copies: CONTRACT "Second-model review").

const REVIEW_SEVERITY_RANK: Record<ReviewSeverityLevel, number> = { none: 0, low: 1, medium: 2, high: 3 };

/** One finding as far as the verdict is concerned; a missing / null `severity` counts as `medium`. */
export interface ReviewFindingLike {
  status: ReviewFindingStatus;
  severity?: ReviewSeverity | null;
}

export interface ReviewFindingsSummary {
  verdict: ReviewVerdict;
  /** Findings per reviewer status (`filed` is not known here: the plugin adds it after filing). */
  counts: { confirmed: number; uncertain: number; rejected: number };
  /** The highest severity among the confirmed findings; `none` without any. */
  maxSeverity: ReviewSeverityLevel;
}

/**
 * Verdict, counts and `maxSeverity` of a review: `maxSeverity` = the highest severity among the CONFIRMED findings
 * (missing severity = `medium`; `none` without confirmed findings); the verdict is `fail` when `maxSeverity` ranks above
 * `maxFindingsSeverity` (none < low < medium < high), else `pass`. Uncertain and rejected findings never fail.
 */
export function reviewFindingsSummary(
  findings: readonly ReviewFindingLike[],
  maxFindingsSeverity: ReviewSeverityLevel,
): ReviewFindingsSummary {
  const counts = { confirmed: 0, uncertain: 0, rejected: 0 };
  let maxSeverity: ReviewSeverityLevel = 'none';
  for (const f of findings) {
    counts[f.status]++;
    if (f.status !== 'confirmed') continue;
    const sev = f.severity ?? 'medium';
    if (REVIEW_SEVERITY_RANK[sev] > REVIEW_SEVERITY_RANK[maxSeverity]) maxSeverity = sev;
  }
  const verdict: ReviewVerdict =
    REVIEW_SEVERITY_RANK[maxSeverity] > REVIEW_SEVERITY_RANK[maxFindingsSeverity] ? 'fail' : 'pass';
  return { verdict, counts, maxSeverity };
}

/** The verdict of a review (see reviewFindingsSummary): a confirmed finding above `maxFindingsSeverity` fails. */
export function reviewVerdict(
  findings: readonly ReviewFindingLike[],
  maxFindingsSeverity: ReviewSeverityLevel,
): ReviewVerdict {
  return reviewFindingsSummary(findings, maxFindingsSeverity).verdict;
}

/** The freshness states of a task's review, in check order (reviewState). */
export const REVIEW_STATES = ['none', 'failed', 'dirty', 'stale', 'open-findings', 'ok'] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

/**
 * Whether a task's review satisfies the review gate; the first match wins:
 * - `none`: no record;
 * - `failed`: the recorded verdict is `fail`;
 * - `dirty`: the review ran on uncommitted changes (`record.dirty`), or the current worktree has uncommitted changes
 *   to tracked files (`dirty`, only when `sha` is given);
 * - `stale`: `sha` (the current HEAD) differs from `record.sha`;
 * - `open-findings`: `openReviewSubtasks` > 0 (`review:` subtasks not done, see openReviewSubtaskCount);
 * - `ok`.
 * `sha` null skips both checks of the current tree (`dirty` arg and the sha compare), e.g. a `gh pr merge` from the
 * base branch: then only the record's own verdict / dirty flag and the open subtasks count.
 */
export function reviewState(
  record: Pick<ReviewRecord, 'sha' | 'dirty' | 'verdict'> | null | undefined,
  openReviewSubtasks: number,
  sha: string | null,
  dirty: boolean,
): ReviewState {
  if (!record) return 'none';
  if (record.verdict === 'fail') return 'failed';
  if (record.dirty || (sha !== null && dirty)) return 'dirty';
  if (sha !== null && record.sha !== sha) return 'stale';
  if (openReviewSubtasks > 0) return 'open-findings';
  return 'ok';
}

/** Subtasks filed by a review (title starting `review: `) that are not `done`. */
export function openReviewSubtaskCount(
  subtasks: readonly { title: string; status: string }[] | null | undefined,
): number {
  return (subtasks ?? []).filter((s) => s.title.startsWith('review: ') && s.status !== 'done').length;
}

/**
 * The note entry of a recorded review (Markdown): `review: pass|FAIL — HEAD <sha7> (<focus> focus, <model>, level
 * <level>)[, uncommitted changes]`, then the counts line.
 */
export function formatReviewNote(
  record: Pick<ReviewRecord, 'sha' | 'dirty' | 'verdict' | 'focus' | 'model' | 'level' | 'counts' | 'maxSeverity'>,
): string {
  const c = record.counts;
  const dirty = record.dirty ? ', uncommitted changes' : '';
  const verdict = record.verdict === 'pass' ? 'pass' : 'FAIL';
  return [
    `review: ${verdict} — HEAD ${record.sha.slice(0, 7)} (${record.focus} focus, ${record.model}, level ${record.level})${dirty}`,
    '',
    `- ${c.confirmed} confirmed (${c.filed} filed as review: subtasks), ${c.uncertain} uncertain, ${c.rejected} rejected`,
    `- highest confirmed severity: ${record.maxSeverity}`,
  ].join('\n');
}

/** Max entries in `Project.rootPaths`. */
export const ROOT_PATHS_MAX = 20;

/**
 * Every known checkout root of a project: `rootPath` first, then `rootPaths`, blank and duplicate entries dropped
 * (CONTRACT "Root paths"). `rootPaths` is optional so a response from an older server works too.
 */
export function projectRoots(p: { rootPath: string | null; rootPaths?: readonly string[] | null }): string[] {
  const out: string[] = [];
  for (const r of [p.rootPath, ...(p.rootPaths ?? [])]) {
    const t = r?.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * Project access (CONTRACT "Project access"): `open` = every user of the board sees the project (the default and the
 * behaviour before per-project access); `restricted` = only its members (`project_members`) and admins.
 */
export const PROJECT_VISIBILITIES = ['open', 'restricted'] as const;
export const ProjectVisibilitySchema = z.enum(PROJECT_VISIBILITIES);
export type ProjectVisibility = z.infer<typeof ProjectVisibilitySchema>;

// ---------------------------------------------------------------------------
// Pull request status (CONTRACT "PR status")
// ---------------------------------------------------------------------------

/** State of a linked GitHub pull request. */
export const PR_STATES = ['open', 'draft', 'merged', 'closed'] as const;
export const PrStateSchema = z.enum(PR_STATES);
export type PrState = z.infer<typeof PrStateSchema>;

/** Rolled-up CI result of a pull request's head commit (check runs + commit statuses); `none` = no checks. */
export const PR_CHECKS = ['none', 'pending', 'success', 'failure'] as const;
export const PrChecksSchema = z.enum(PR_CHECKS);
export type PrChecks = z.infer<typeof PrChecksSchema>;

/** Project setting: what a merge of a linked pull request does to the task. */
export const PR_MERGE_ACTIONS = ['none', 'in_review', 'done'] as const;
export const PrMergeActionSchema = z.enum(PR_MERGE_ACTIONS);
export type PrMergeAction = z.infer<typeof PrMergeActionSchema>;

/** Cached status of one linked pull request (keyed by its normalised URL, the string in `TaskDetail.prs`). */
export const PrStatusSchema = z.object({
  /** The normalised PR URL, as stored in the task's `prs`. */
  url: z.string(),
  /** `owner/repo`. */
  repo: z.string(),
  number: z.number().int(),
  title: z.string().nullable(),
  state: PrStateSchema,
  checks: PrChecksSchema,
  mergedAt: Timestamp.nullable(),
  /** Last fetch attempt that reached GitHub. */
  fetchedAt: Timestamp,
  /** Last successful refresh; null = never succeeded. */
  checkedAt: Timestamp.nullable(),
  /** Last fetch error (state / checks keep the last good values); null when the last fetch was ok. */
  error: z.string().nullable(),
});
export type PrStatus = z.infer<typeof PrStatusSchema>;

/** `POST /api/tasks/:id/prs/refresh`: refetch one linked PR (`url`) or all of them (omitted). */
export const RefreshPrsInput = z.object({ url: z.string().trim().min(1).max(500).optional() });
export type RefreshPrsInput = z.infer<typeof RefreshPrsInput>;

// ---------------------------------------------------------------------------
// Task keys (AWM-12): project key + per-project task number. CONTRACT "Task keys".
// ---------------------------------------------------------------------------

/** Project key: 2-10 upper-case letters/digits, starting with a letter. Unique board-wide (case-insensitive). */
export const PROJECT_KEY_RE = /^[A-Z][A-Z0-9]{1,9}$/;

/** Project key input: trimmed and upper-cased, then checked against `PROJECT_KEY_RE`. */
export const ProjectKeySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(PROJECT_KEY_RE, 'Project key must be 2-10 letters/digits starting with a letter');

/** A whole string is a task key `KEY-N` (case-insensitive; N is 1-9 digits without a leading zero). */
export const TASK_KEY_RE = /^([A-Z][A-Z0-9]{1,9})-([1-9][0-9]{0,8})$/i;

/**
 * Source of the free-text task key matcher (find keys inside branch names, commit messages, PR titles). Exported as
 * a string so dependency-free copies (the plugin scripts) can pin it; build a fresh `RegExp(src, 'g')` per use.
 */
export const TASK_KEY_IN_TEXT_SOURCE = '(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,9})-([1-9][0-9]{0,8})(?![A-Za-z0-9])';

/** Parses a whole task key reference (`AWM-12`, `awm-12`; surrounding whitespace ignored). Anything else is null. */
export function parseTaskKey(ref: string): { projectKey: string; number: number } | null {
  const m = TASK_KEY_RE.exec(ref.trim());
  if (!m) return null;
  return { projectKey: m[1]!.toUpperCase(), number: Number(m[2]) };
}

/** `AWM`, 12 -> `AWM-12`. */
export function formatTaskKey(projectKey: string, number: number): string {
  return `${projectKey}-${number}`;
}

/**
 * Task keys mentioned in free text (case-insensitive, normalised to upper case), unique, in order of first
 * appearance. `feat/awm-12-x`, `AWM-12: fix` and `[AWM-12]` match; `AWM-12x`, `AWM-012` and `1AWM-12` do not
 * (`fooAWM-12` matches as `FOOAWM-12`: a key prefix is any 2-10 letters/digits, so callers resolve each match).
 */
export function findTaskKeys(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(new RegExp(TASK_KEY_IN_TEXT_SOURCE, 'g'))) {
    const key = formatTaskKey(m[1]!.toUpperCase(), Number(m[2]));
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * Derives a project key from its name; always matches `PROJECT_KEY_RE` and is not in `taken` (compared
 * case-insensitively). Words are split on non-alphanumerics and camelCase boundaries (diacritics dropped).
 * Several words: their initials (max 5); one word: its first 3 characters. A key not starting with a letter gets a
 * `P` prefix, one shorter than 2 characters is padded with `X`, an empty name gives `PX`. A collision appends
 * 2, 3, ... (the base is trimmed so the key stays at most 10 characters).
 */
export function deriveProjectKey(name: string, taken: Iterable<string>): string {
  const used = new Set<string>();
  for (const t of taken) used.add(t.toUpperCase());
  const ascii = name.normalize('NFD').replace(/[̀-ͯ]/g, '');
  const words = ascii
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  let base =
    words.length > 1
      ? words
          .slice(0, 5)
          .map((w) => w[0])
          .join('')
      : (words[0] ?? '').slice(0, 3);
  base = base.toUpperCase();
  if (base === '') base = 'PX';
  if (!/^[A-Z]/.test(base)) base = `P${base}`;
  if (base.length < 2) base += 'X';
  let key = base;
  for (let n = 2; used.has(key); n++) {
    const suffix = String(n);
    key = base.slice(0, 10 - suffix.length) + suffix;
  }
  return key;
}

/** A budget in USD: positive and finite (null clears it where nullable). */
export const BudgetUsd = z.number().positive().finite();

/** Budget warning thresholds in percent of the effective budget, ascending (CONTRACT "Budgets"); each fires once per task. */
export const BUDGET_WARN_THRESHOLDS = [80, 100] as const;

/**
 * A task's budget status (CONTRACT "Budgets"): `limit` = the effective budget in USD (the task's `budgetUsd`, else the
 * project's), `spent` = USD cost of the measured subtask effort (TaskDetail `effort.costUsd`, 4 decimals; 0 when
 * nothing is priced), `pct` = spent / limit in whole percent, rounded down. Absent when no budget applies.
 */
export const TaskBudgetSchema = z.object({
  limit: BudgetUsd,
  spent: z.number().nonnegative(),
  pct: z.number().int().nonnegative(),
});
export type TaskBudget = z.infer<typeof TaskBudgetSchema>;

export const ProjectSchema = z.object({
  id: Id,
  /** Project key (`AWM`), unique board-wide; absent/null from a server without task keys. */
  key: z.string().nullish(),
  name: z.string().min(1),
  /** Primary checkout path (absolute); null = unknown. */
  rootPath: z.string().nullable(),
  /**
   * Other checkouts of the project besides `rootPath` (another OS or machine sharing the board DB, CONTRACT
   * "Root paths"); `[]` = none. Every root is tried when relativising links and resolving a project from a cwd.
   */
  rootPaths: z.array(z.string()),
  /** Web URL of the repository (GitHub/GitLab style), used by the UI to link files and commits. */
  repoUrl: z.string().nullable(),
  /**
   * GitHub repository (`owner/repo`) for issue import / export, else null. When null, a github.com `repoUrl`
   * is used instead (see `effectiveGithubRepo`).
   */
  githubRepo: z.string().nullable(),
  description: z.string().nullable(),
  /** Ordered Definition-of-Done checklist (`[]` = none); edited over REST / UI only. */
  definitionOfDone: z.array(DodItemSchema),
  /** When the project's agents are removed from the agent lists (CONTRACT "Agent cleanup"). */
  agentCleanup: AgentCleanupSchema,
  /** Orphan auto-resume settings (always present; defaults when never set). */
  autoResume: AutoResumeSettingsSchema,
  /** Max live in_progress tasks per agent before claim_task warns (`wipWarning`, never blocks); 0 = off. */
  wipLimit: z.number().int(),
  /**
   * Review gate (CONTRACT "Review gate"): agents finish with `in_review` instead of `done` and a human approves.
   * Edited over REST / UI only; false = no `in_review` status.
   */
  reviewRequired: z.boolean(),
  /**
   * Acceptance criteria gate (CONTRACT "Acceptance criteria"): true = an agent's update_task done / in_review is
   * rejected while the task has unticked criteria; false = only criteriaWarning. Edited over REST / UI only; absent (older payloads) = false.
   */
  requireCriteria: z.boolean().default(false),
  /** Gates before push / PR / merge (CONTRACT "Gates"); edited over REST / UI only, commands by an admin only. */
  gates: ProjectGatesSchema,
  /** Who sees the project (CONTRACT "Project access"): `open` = every user, `restricted` = members and admins. */
  visibility: ProjectVisibilitySchema,
  /**
   * What a merge of a linked pull request does to the task (CONTRACT "PR status"): `none` (nothing), `in_review` or
   * `done`. Defaults to `none` so payloads of an older server (no field) still parse.
   */
  prMergeAction: PrMergeActionSchema.default('none'),
  /**
   * PR linking by task key (CONTRACT "Links"): the server links the project's GitHub PRs whose branch name or title
   * holds a task key (`AWM-12`). Edited over REST / UI only; defaults to true (absent from an older server).
   */
  prKeyMatch: z.boolean().default(true),
  /**
   * Live tool-call trace (CONTRACT "Tool-call trace"): true = the plugin's PostToolUse hook sends the agents' finished
   * tool calls (name, short summary, duration, ok / error; never arguments or results). Opt-in, default false
   * (absent from an older server = off).
   */
  toolTrace: z.boolean().optional(),
  /** The owner is away (CONTRACT "Owner away"); absent = present. Active until `until`; null = until turned off. */
  ownerAway: z.object({ until: Timestamp.nullable() }).optional(),
  /** Default budget per task in USD (CONTRACT "Budgets"); a task's own `budgetUsd` overrides it. Null = no budget. */
  budgetUsd: BudgetUsd.nullish(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Project = z.infer<typeof ProjectSchema>;

// ---------------------------------------------------------------------------
// Agent roles (CONTRACT "Agent roles")
// ---------------------------------------------------------------------------

/** What an agent does in a delegated workflow; optional on register_agent (null = not given). */
export const AGENT_ROLES = ['planner', 'implementer', 'reviewer', 'other'] as const;
export const AgentRoleSchema = z.enum(AGENT_ROLES);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

/** Longest agent description (CONTRACT "Agent description"). */
export const AGENT_DESCRIPTION_MAX = 140;
/** What an agent says it is doing: plain text, at most 2 sentences and AGENT_DESCRIPTION_MAX characters. */
export const AgentDescriptionSchema = z
  .string()
  .trim()
  .min(1)
  .max(AGENT_DESCRIPTION_MAX)
  .refine((v) => (v.match(/[.!?]+(\s|$)/g) ?? []).length <= 2, { message: 'At most 2 sentences' });

/**
 * `PATCH /api/agents/:id` (CONTRACT "Agent roles", "Agent description", "Agent pause and stop"): sets (a value) or
 * clears (null) the agent's role and description, and/or pauses (`paused: true`, optional `reason`) or resumes
 * (`paused: false`) the agent. At least one of `role` / `description` / `paused` is required.
 */
export const UpdateAgentInput = z
  .object({
    role: AgentRoleSchema.nullable().optional(),
    description: AgentDescriptionSchema.nullable().optional(),
    paused: z.boolean().optional(),
    reason: z.string().max(500).nullable().optional(),
  })
  .refine((v) => v.role !== undefined || v.description !== undefined || v.paused !== undefined, {
    message: 'At least one of role, description or paused is required',
  });
export type UpdateAgentInput = z.infer<typeof UpdateAgentInput>;

/** `POST /api/agents/:id/stop` (CONTRACT "Agent pause and stop"): asks the agent to release its task and end its turn. */
export const StopAgentInput = z.object({ reason: z.string().max(500).optional() });
export type StopAgentInput = z.infer<typeof StopAgentInput>;

/** `POST /api/agents/:id/stop-ack` (CONTRACT "Agent pause and stop"): the agent confirms a stop request. */
export const StopAckInput = z.object({ releasedTaskIds: z.array(z.string()) });
export type StopAckInput = z.infer<typeof StopAckInput>;

// ---------------------------------------------------------------------------
// Parked agents (docs/plans/park-and-wake.md section 2)
// ---------------------------------------------------------------------------

/** What a parked agent waits for. */
export const PARK_KINDS = ['command', 'file', 'lease', 'task', 'question'] as const;
export const ParkKindSchema = z.enum(PARK_KINDS);
export type ParkKind = z.infer<typeof ParkKindSchema>;

/** Max length of `ParkAgentInput.resume`. */
export const PARK_RESUME_MAX = 2000;

/** `PUT /api/agents/:id/park`: records what the agent waits for; replaces its earlier record (one wait per agent). */
export const ParkAgentInput = z.object({
  taskId: Id,
  subtaskId: Id.optional(),
  kind: ParkKindSchema,
  /** What is waited for, one line. */
  target: z.string().min(1).max(500),
  /** The text the agent is resumed with. */
  resume: z.string().min(1).max(PARK_RESUME_MAX),
  /** The Claude Code session the agent runs in; a wake must name the same one. */
  sessionId: z.string().min(1).max(200).optional(),
  /** Claude Code's id of the subagent (`SendMessage` / `$.session.send`). */
  harnessAgentId: z.string().min(1).max(200).optional(),
  /** UTC (`Z`), so that deadlines compare as text. */
  deadline: z.iso.datetime(),
});
export type ParkAgentInput = z.infer<typeof ParkAgentInput>;

/** One parked agent on a task list item. */
export const TaskParkSchema = z.object({
  agentId: Id,
  agentName: z.string(),
  subtaskId: Id.nullable(),
  kind: ParkKindSchema,
  target: z.string(),
  since: Timestamp,
  deadline: Timestamp,
  /** When the resume text was handed out (`POST /api/agents/:id/park/wake`); null = nobody woke the agent yet. */
  wakeClaimedAt: Timestamp.nullable(),
});
export type TaskPark = z.infer<typeof TaskParkSchema>;

/** One parked agent on the task detail: also what is needed to resume it. */
export const TaskParkDetailSchema = TaskParkSchema.extend({
  resume: z.string(),
  sessionId: z.string().nullable(),
  harnessAgentId: z.string().nullable(),
});
export type TaskParkDetail = z.infer<typeof TaskParkDetailSchema>;

/**
 * `POST /api/agents/:id/park/wake`, sent with the parked agent's own credential: claims the one wake of the park record
 * that started at `since` (409 when it was claimed or replaced).
 */
export const WakeAgentInput = z.object({
  /** `since` of the record the caller read: a claim never hits a later park of the same agent. */
  since: Timestamp,
  /** Required when the record has a `sessionId`, and must equal it. */
  sessionId: z.string().min(1).max(200).optional(),
  /** Gives an undelivered claim back instead of claiming: the `wakeClaimedAt` that claim returned. */
  returnClaim: Timestamp.optional(),
});
export type WakeAgentInput = z.infer<typeof WakeAgentInput>;

/** An agent's whole park record: the answer of the park and wake routes. */
export const AgentParkSchema = TaskParkDetailSchema.extend({ taskId: Id });
export type AgentPark = z.infer<typeof AgentParkSchema>;

export const AgentSchema = z.object({
  id: Id,
  name: z.string().min(1),
  projectId: Id,
  sessionLabel: z.string().nullable(),
  /** The agent's role (CONTRACT "Agent roles"); null = none given. Re-registering with a role replaces it, `role: null` or PATCH clears it. */
  role: AgentRoleSchema.nullable(),
  /** What the agent says it is doing (CONTRACT "Agent description"); null = none yet. Absent from an older server. */
  description: z.string().nullable().default(null),
  registeredAt: Timestamp,
  lastSeenAt: Timestamp,
  /**
   * When the server's stale sweep marked this agent stale (no call for the stale threshold), else null.
   * Cleared by the agent's next call (CONTRACT "Agent staleness").
   */
  staleAt: Timestamp.nullable(),
  /**
   * When the project's agent cleanup removed this agent from the agent lists (idle, or its last open task done),
   * else null. Cleared by the agent's next call (CONTRACT "Agent cleanup"); the row and its history stay.
   */
  removedAt: Timestamp.nullable(),
  /** When a human paused this agent (CONTRACT "Agent pause and stop"), else null. Cleared by resume. */
  pausedAt: Timestamp.nullable(),
  /** The reason given when pausing; null = none. */
  pauseReason: z.string().nullable(),
  /** Name of the user who paused the agent; null = unknown. */
  pausedBy: z.string().nullable(),
  /** When a human asked this agent to stop, else null. Cleared by the agent's stop-ack, a cancel or a re-register. */
  stopRequestedAt: Timestamp.nullable(),
  /** The reason given with the stop request; null = none. */
  stopReason: z.string().nullable(),
  /**
   * The agent that started this one (a subagent's session agent or parent subagent, CONTRACT "Agent parent"), same project;
   * null = a top-level agent or unknown. Set on registration only while it is null.
   */
  parentAgentId: Id.nullable(),
});
export type Agent = z.infer<typeof AgentSchema>;

/**
 * An agent's pause / stop state (CONTRACT "Agent pause and stop"), derived from its `Agent` row: the heartbeat body
 * and the `agentControl` field of MCP results.
 */
export const AgentControlSchema = z.object({
  paused: z.boolean(),
  pauseReason: z.string().nullable(),
  pausedBy: z.string().nullable(),
  pausedAt: Timestamp.nullable(),
  stopRequested: z.boolean(),
  stopReason: z.string().nullable(),
  stopRequestedAt: Timestamp.nullable(),
});
export type AgentControl = z.infer<typeof AgentControlSchema>;

// ---------------------------------------------------------------------------
// Subtask effort (CONTRACT "Subtask effort")
// ---------------------------------------------------------------------------

/** Max length of `Effort.model`. */
export const EFFORT_MODEL_MAX = 100;

/**
 * Measured effort of a subtask, as sent (normally by the AWM plugin): wall-clock seconds and, when the transcript was
 * readable, token counts. `inputTokens` = input + cache-creation tokens; cache reads are separate.
 */
export const EffortInput = z.object({
  seconds: z
    .number()
    .int()
    .min(0)
    .max(30 * 24 * 3600),
  inputTokens: z.number().int().min(0).optional(),
  outputTokens: z.number().int().min(0).optional(),
  cacheReadTokens: z.number().int().min(0).optional(),
  /**
   * Model that produced the tokens (e.g. `claude-sonnet-4-5`), from the transcript's `message.model`; with several, the
   * one with the most output tokens. Absent = unknown (older plugins, no transcript).
   */
  model: z.string().trim().min(1).max(EFFORT_MODEL_MAX).optional(),
});
export type EffortInput = z.infer<typeof EffortInput>;

/** Stored effort: the input plus when it was measured and by whom (both stamped by the server; null agent = UI / REST). */
export const EffortSchema = EffortInput.extend({ measuredAt: Timestamp, agentId: Id.nullable() });
export type Effort = z.infer<typeof EffortSchema>;

/** USD price of a model per 1M tokens; `cacheRead` absent = 0.1 x `input`. */
export const ModelPriceSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative().optional(),
});
export type ModelPrice = z.infer<typeof ModelPriceSchema>;

/** Price table keyed by a model-id PREFIX (lower-case, e.g. `claude-sonnet-4`); the longest matching key wins. */
export const ModelPricesSchema = z.record(z.string(), ModelPriceSchema);
export type ModelPrices = z.infer<typeof ModelPricesSchema>;

function deepFreezePrices(p: ModelPrices): Readonly<ModelPrices> {
  for (const v of Object.values(p)) Object.freeze(v);
  return Object.freeze(p);
}

/** Built-in USD per 1M tokens (input / output / cache read); `input` is also the base for cache creation. */
export const DEFAULT_MODEL_PRICES: Readonly<ModelPrices> = deepFreezePrices({
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25 },
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1 },
  'claude-mythos-5': { input: 10, output: 50, cacheRead: 1 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-5': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4': { input: 15, output: 75, cacheRead: 1.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-sonnet-4': { input: 3, output: 15, cacheRead: 0.3 },
  'claude-3-7-sonnet': { input: 3, output: 15, cacheRead: 0.3 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1 },
  'claude-3-5-haiku': { input: 0.8, output: 4, cacheRead: 0.08 },
});

/** Model id as matched against the price keys: trimmed, lower-case, no `[1m]`-style suffix, no `anthropic.` / `us.anthropic.` prefix. */
export function normalizeModelId(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]\s*$/, '')
    .replace(/^(?:[a-z]{2,4}\.)?anthropic\./, '')
    .trim();
}

/** The price entry for `model`: the longest key that is a prefix of the normalized id; null when none (or no model). */
export function priceForModel(
  prices: Readonly<ModelPrices>,
  model: string | null | undefined,
): { key: string; price: ModelPrice } | null {
  if (!model) return null;
  const id = normalizeModelId(model);
  let best: string | null = null;
  for (const key of Object.keys(prices)) {
    const k = key.trim().toLowerCase();
    if (k && id.startsWith(k) && (best === null || k.length > best.length)) best = key;
  }
  return best === null ? null : { key: best.trim().toLowerCase(), price: prices[best]! };
}

/** USD cost of one effort entry (unrounded): input incl. cache creation at `input`, cache reads at `cacheRead` (default 0.1 x input). */
export function effortCostUsd(
  effort: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number },
  price: ModelPrice,
): number {
  const cacheRead = price.cacheRead ?? price.input * 0.1;
  return (
    ((effort.inputTokens ?? 0) * price.input +
      (effort.outputTokens ?? 0) * price.output +
      (effort.cacheReadTokens ?? 0) * cacheRead) /
    1_000_000
  );
}

const Count = z.number().int().nonnegative();

/** `TaskDetail.effort`: sums over the task's live subtasks with effort. */
export const EffortTotalsSchema = z.object({
  seconds: Count,
  inputTokens: Count,
  outputTokens: Count,
  cacheReadTokens: Count,
  /** Live subtasks with effort. */
  measured: Count,
  /** Of those, the ones with token counts. */
  withTokens: Count,
  /** USD cost of the priced entries (4 decimals); null = none priced; absent in older servers. */
  costUsd: z.number().nonnegative().nullable().optional(),
});
export type EffortTotals = z.infer<typeof EffortTotalsSchema>;

/**
 * Model that should execute a subtask: `haiku` mechanical, `sonnet` by default, `opus` only where a mistake is costly
 * and tests would not catch it, `fable` (twice the price of opus) only when asked for by name.
 */
export const SUBTASK_MODELS = ['fable', 'opus', 'sonnet', 'haiku'] as const;
export const SubtaskModel = z.enum(SUBTASK_MODELS);
export type SubtaskModel = z.infer<typeof SubtaskModel>;

export const SubtaskSchema = z.object({
  id: Id,
  taskId: Id,
  title: z.string().min(1),
  status: SubtaskStatusSchema,
  notes: z.string().nullable(),
  position: z.number().int(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  /** Linked files (normalised paths), in link order. */
  files: z.array(z.string()),
  /** Linked commit SHAs (lowercase), in link order. */
  commits: z.array(z.string()),
  /**
   * When the subtask was moved to the trash, else null (CONTRACT "Soft delete"). Visible only while this is null
   * and the parent task is live. MCP results omit it while null.
   */
  deletedAt: Timestamp.nullable(),
  /** Measured time / tokens (CONTRACT "Subtask effort"), else null. MCP results omit it while null. */
  effort: EffortSchema.nullable(),
  /** Estimate (CONTRACT "Estimates and actual time"), else null. MCP results omit it while null. */
  estimate: EstimateSchema.nullable(),
  /** Model that should execute the step (`fable` | `opus` | `sonnet` | `haiku`), else null. MCP results omit it while null. */
  model: SubtaskModel.nullable(),
});
export type Subtask = z.infer<typeof SubtaskSchema>;

// ---------------------------------------------------------------------------
// Acceptance criteria (CONTRACT "Acceptance criteria")

/** Max length of an acceptance criterion's text. */
export const CRITERION_TEXT_MAX = 500;
/** Max acceptance criteria per task. */
export const MAX_CRITERIA_PER_TASK = 50;
/** The text of one acceptance criterion (trimmed). */
export const CriterionText = z.string().trim().min(1).max(CRITERION_TEXT_MAX);
/** Acceptance criteria texts of a create input (also reused by template criteria). */
export const CriteriaTexts = z.array(CriterionText).max(MAX_CRITERIA_PER_TASK);

/** One acceptance criterion of a task: an observable condition that must hold for the task to be done. */
export const CriterionSchema = z.object({
  id: Id,
  taskId: Id,
  text: z.string().min(1),
  /** Ticked: verified to hold. */
  done: z.boolean(),
  position: z.number().int(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Criterion = z.infer<typeof CriterionSchema>;

/** Acceptance criteria ticked / total of a task; `{total: 0, done: 0}` when it has none. */
export const CriteriaCountsSchema = z.object({
  total: z.number().int(),
  done: z.number().int(),
});
export type CriteriaCounts = z.infer<typeof CriteriaCountsSchema>;

/** `POST /api/tasks/:id/criteria`: appends unticked criteria after the existing ones. */
export const AddCriteriaInput = z.object({ texts: CriteriaTexts.min(1) });
export type AddCriteriaInput = z.infer<typeof AddCriteriaInput>;

/** `PATCH /api/criteria/:id`: edits the text and / or ticks / unticks (at least one field). */
export const UpdateCriterionInput = z
  .object({ text: CriterionText.optional(), done: z.boolean().optional() })
  .refine((v) => v.text !== undefined || v.done !== undefined, {
    message: 'Nothing to update: pass text and / or done',
  });
export type UpdateCriterionInput = z.infer<typeof UpdateCriterionInput>;

/** `POST /api/criteria/:id/move`: moves the criterion in front of sibling `beforeId` (`null`/omitted or stale = end). */
export const MoveCriterionInput = z.object({
  beforeId: Id.nullable().optional(),
});
export type MoveCriterionInput = z.infer<typeof MoveCriterionInput>;

export const SubtaskCountsSchema = z.object({
  total: z.number().int(),
  todo: z.number().int(),
  in_progress: z.number().int(),
  done: z.number().int(),
  blocked: z.number().int(),
});
export type SubtaskCounts = z.infer<typeof SubtaskCountsSchema>;

/**
 * Model mix of a task's subtasks (`TaskWithCounts.subtaskModels`, CONTRACT "Task list items"): its live subtasks of
 * every status per `model`; `none` = subtasks without a model.
 */
export const SubtaskModelCountsSchema = z.object({
  // boards older than AWM-841 omit it
  fable: z.number().int().default(0),
  opus: z.number().int(),
  sonnet: z.number().int(),
  haiku: z.number().int(),
  none: z.number().int(),
});
export type SubtaskModelCounts = z.infer<typeof SubtaskModelCountsSchema>;

/**
 * Progress of an epic (CONTRACT "Parent tasks (epics)"): its live direct children (archived ones included and counted
 * as done; trashed ones excluded).
 */
export const ChildCountsSchema = z.object({
  total: z.number().int(),
  done: z.number().int(),
});
export type ChildCounts = z.infer<typeof ChildCountsSchema>;

/** Task counts per status (project `taskCounts`): the subtask counts plus `in_review`. */
export const TaskCountsSchema = SubtaskCountsSchema.extend({ in_review: z.number().int() });
export type TaskCounts = z.infer<typeof TaskCountsSchema>;

/** Calendar date `YYYY-MM-DD` (no time zone); compared as a string. Task and milestone due dates. */
export const DueDate = z.iso.date();
/**
 * A task is "due soon" when it is open and `today <= dueDate <= today + DUE_SOON_DAYS` (CONTRACT "Due dates");
 * "overdue" when it is open, live, not archived and `dueDate < today`. Open = status is not `done`.
 */
export const DUE_SOON_DAYS = 2;
/**
 * Overdue notifications only go out for tasks whose due date is at most this many days in the past, so long-overdue
 * tasks never burst on the first deploy of the scanner.
 */
export const DUE_OVERDUE_NOTIFY_LOOKBACK_DAYS = 7;
/** The states of the due-notification dedupe table (`task_due_notifications.state`). */
export const DUE_NOTIFY_STATES = ['soon', 'overdue'] as const;
export type DueNotifyState = (typeof DUE_NOTIFY_STATES)[number];

const DUE_DAY_MS = 86_400_000;
/** The UTC calendar day of `nowMs` (`YYYY-MM-DD`): "today" for MCP, the digest and REST calls without `today`. */
export const utcDay = (nowMs: number = Date.now()): string => new Date(nowMs).toISOString().slice(0, 10);
/** `date` (`YYYY-MM-DD`) plus `days` calendar days (negative = back); UTC arithmetic, no DST effects. */
export const addDays = (date: string, days: number): string =>
  utcDay(Date.parse(`${date}T00:00:00Z`) + days * DUE_DAY_MS);
/** Whole calendar days from `from` to `to` (`YYYY-MM-DD`; positive when `to` is later). */
export const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DUE_DAY_MS);

export const TaskSchema = z.object({
  id: Id,
  projectId: Id,
  /** Per-project task number (`12` in `AWM-12`), never reused; absent/null from a server without task keys. */
  number: z.number().int().positive().nullish(),
  title: z.string().min(1),
  description: z.string().nullable(),
  status: StatusSchema,
  assignedAgentId: Id.nullable(),
  notes: z.string().nullable(),
  position: z.number().int(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  /** DoD snapshot recorded when the task became done (null = none recorded, e.g. no DoD or not done). */
  dodCheck: DodCheckSchema.nullable(),
  /**
   * When the task was archived (hidden from lists by default), else null. Only done tasks are archived;
   * leaving done unarchives (CONTRACT "Archiving").
   */
  archivedAt: Timestamp.nullable(),
  /**
   * Link to an external issue, e.g. `github:owner/repo#123` (unique per project), else null. Set only by the
   * GitHub import / export (read-only for clients; parse with `parseExternalRef`).
   */
  externalRef: z.string().nullable(),
  /**
   * When the task was moved to the trash (CONTRACT "Soft delete"), else null. Deleted tasks are hidden from every
   * list, count and mutation; restore brings them back unchanged. MCP results omit it while null.
   */
  deletedAt: Timestamp.nullable(),
  /** The milestone this task belongs to (CONTRACT "Milestones"), else null. Cleared when the milestone is deleted. */
  milestoneId: Id.nullable(),
  /** `p0` urgent, `p1` high, `p2` normal (default), `p3` low (CONTRACT "Priority and WIP limit"). */
  priority: PrioritySchema,
  /** Estimate (CONTRACT "Estimates and actual time"), else null. MCP results omit it while null. */
  estimate: EstimateSchema.nullable(),
  /** The latest gate check recorded by the plugin (CONTRACT "Gates"), else null. MCP results omit it while null. */
  gateCheck: GateCheckSchema.nullable(),
  /**
   * The parent task (CONTRACT "Parent tasks (epics)"), else null; null while the parent is in the trash (the effective
   * parent). MCP results omit it while null.
   */
  parentId: Id.nullable(),
  /** Due date `YYYY-MM-DD` (CONTRACT "Due dates"), else null. MCP results omit it while null. */
  dueDate: DueDate.nullable(),
  /** Budget in USD overriding the project's default (CONTRACT "Budgets"), else null. MCP results omit it while null. */
  budgetUsd: BudgetUsd.nullish(),
  /**
   * The sprint this task is planned into (CONTRACT "Sprints"), else null = backlog. Cleared when the sprint is
   * deleted. MCP results omit it while null.
   */
  sprintId: Id.nullable(),
  /**
   * The task's own app type (CONTRACT "App types"), else null; the effective one (inherited from an epic or the
   * milestone) is `TaskWithCounts.appType`. Absent on servers older than app types; MCP results omit it while null.
   */
  appTypeId: Id.nullish(),
  /**
   * Only the human can do it (CONTRACT "Owner inbox"). Optional for old payloads, REST always sends it; MCP results
   * omit it while false.
   */
  ownerAction: z.boolean().optional(),
});
export type Task = z.infer<typeof TaskSchema>;

// ---------------------------------------------------------------------------
// Labels (named, coloured per-project tags; many per task, CONTRACT "Labels")
// ---------------------------------------------------------------------------

/** Label palette: stored as the key (not a hex value) so each theme renders its own shade. */
export const LABEL_COLORS = [
  'gray',
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'teal',
  'cyan',
  'blue',
  'violet',
  'pink',
] as const;
export const LabelColorSchema = z.enum(LABEL_COLORS);
export type LabelColor = z.infer<typeof LabelColorSchema>;
/** Max labels per project; creating more is a conflict. */
export const MAX_LABELS_PER_PROJECT = 50;
/** Max labels on one task (and on one template). */
export const MAX_LABELS_PER_TASK = 10;

/** Label name: free text, trimmed; unique per project case-insensitively (stored as first written). */
export const LabelName = z.string().trim().min(1).max(40);
/** Name of a label being created / renamed: `none` is reserved (the "no labels" filter value). */
const NewLabelName = LabelName.refine((n) => n.toLowerCase() !== 'none', {
  message: 'The label name "none" is reserved (it means "no labels" in filters)',
});

export const LabelSchema = z.object({
  id: Id,
  projectId: Id,
  name: z.string(),
  color: LabelColorSchema,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Label = z.infer<typeof LabelSchema>;

/** Label as listed (`GET /api/projects/:id/labels`): with the number of live tasks (archived included) carrying it. */
export const LabelWithCountSchema = LabelSchema.extend({ taskCount: z.number().int() });
export type LabelWithCount = z.infer<typeof LabelWithCountSchema>;

/** A label on a task (`TaskWithCounts.labels`). */
export const TaskLabelRefSchema = z.object({ id: Id, name: z.string(), color: LabelColorSchema });
export type TaskLabelRef = z.infer<typeof TaskLabelRefSchema>;

/** `POST /api/projects/:id/labels`; `color` omitted = the first palette colour no label of the project uses. */
export const CreateLabelInput = z.object({ name: NewLabelName, color: LabelColorSchema.optional() });
export type CreateLabelInput = z.infer<typeof CreateLabelInput>;

/** `PATCH /api/labels/:id` (rename and / or recolour). */
export const UpdateLabelInput = z.object({ name: NewLabelName.optional(), color: LabelColorSchema.optional() });
export type UpdateLabelInput = z.infer<typeof UpdateLabelInput>;

/** MCP `set_label` (upsert by name): `color` omitted = keep (existing) or the first unused colour (new). */
export const SetLabelInput = z.object({ projectId: Id, name: NewLabelName, color: LabelColorSchema.optional() });
export type SetLabelInput = z.infer<typeof SetLabelInput>;

// ---------------------------------------------------------------------------
// App types (one coloured per-project type on a task, epic or milestone, CONTRACT "App types")
// ---------------------------------------------------------------------------

/** Max app types per project; creating more is a conflict. */
export const MAX_APP_TYPES_PER_PROJECT = 30;
/** App type name: free text, trimmed; unique per project case-insensitively (stored as first written). */
export const AppTypeName = z.string().trim().min(1).max(40);
/** Name of an app type being created / renamed: `none` is reserved (the "no app type" filter value). */
const NewAppTypeName = AppTypeName.refine((n) => n.toLowerCase() !== 'none', {
  message: 'The app type name "none" is reserved (it means "no app type" in filters)',
});

export const AppTypeSchema = z.object({
  id: Id,
  projectId: Id,
  name: z.string(),
  color: LabelColorSchema,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type AppType = z.infer<typeof AppTypeSchema>;

/**
 * App type as listed (`GET /api/projects/:id/app-types`): with the number of live tasks (archived included) and
 * milestones carrying it directly (inherited types are not counted).
 */
export const AppTypeWithCountSchema = AppTypeSchema.extend({
  taskCount: z.number().int(),
  milestoneCount: z.number().int(),
});
export type AppTypeWithCount = z.infer<typeof AppTypeWithCountSchema>;

/** Where a task's effective app type comes from: `epic` = its nearest typed ancestor, `milestone` = its milestone. */
export const APP_TYPE_SOURCES = ['epic', 'milestone'] as const;
export const AppTypeSourceSchema = z.enum(APP_TYPE_SOURCES);
export type AppTypeSource = z.infer<typeof AppTypeSourceSchema>;

/** The effective app type of a task (`TaskWithCounts.appType`), resolved on read; `inheritedFrom` null = its own. */
export const TaskAppTypeRefSchema = z.object({
  id: Id,
  name: z.string(),
  color: LabelColorSchema,
  inheritedFrom: AppTypeSourceSchema.nullable(),
});
export type TaskAppTypeRef = z.infer<typeof TaskAppTypeRefSchema>;

/** `POST /api/projects/:id/app-types`; `color` omitted = the first palette colour no app type of the project uses. */
export const CreateAppTypeInput = z.object({ name: NewAppTypeName, color: LabelColorSchema.optional() });
export type CreateAppTypeInput = z.infer<typeof CreateAppTypeInput>;

/** `PATCH /api/app-types/:id` (rename and / or recolour). */
export const UpdateAppTypeInput = z.object({ name: NewAppTypeName.optional(), color: LabelColorSchema.optional() });
export type UpdateAppTypeInput = z.infer<typeof UpdateAppTypeInput>;

/** MCP `set_app_type` (upsert by name): `color` omitted = keep (existing) or the first unused colour (new). */
export const SetAppTypeInput = z.object({ projectId: Id, name: NewAppTypeName, color: LabelColorSchema.optional() });
export type SetAppTypeInput = z.infer<typeof SetAppTypeInput>;

// ---------------------------------------------------------------------------
// Custom fields (typed per-project fields with values on tasks, CONTRACT "Custom fields")
// ---------------------------------------------------------------------------

export const FIELD_TYPES = ['text', 'number', 'date', 'choice', 'multi_choice', 'boolean'] as const;
export const FieldTypeSchema = z.enum(FIELD_TYPES);
export type FieldType = z.infer<typeof FieldTypeSchema>;
/** Field types whose values are option ids (the field carries `options`). */
export const CHOICE_FIELD_TYPES = ['choice', 'multi_choice'] as const satisfies readonly FieldType[];
/** Field types without options. */
const PLAIN_FIELD_TYPES = ['text', 'number', 'date', 'boolean'] as const satisfies readonly FieldType[];
export const isChoiceFieldType = (type: FieldType): type is (typeof CHOICE_FIELD_TYPES)[number] =>
  type === 'choice' || type === 'multi_choice';

/** Max fields per project (archived ones count); creating more is a conflict. */
export const MAX_FIELDS_PER_PROJECT = 30;
/** Max options of one choice / multi-choice field. */
export const MAX_FIELD_OPTIONS = 50;
/** Max length of a text value. */
export const FIELD_TEXT_MAX = 2000;
/** Max options picked in one multi-choice value. */
export const MAX_MULTI_CHOICE = 20;
/** Field types the paged list can sort by (`sort=field:<id>`); a multi-choice value has no single sort key. */
export const SORTABLE_FIELD_TYPES = [
  'text',
  'number',
  'date',
  'choice',
  'boolean',
] as const satisfies readonly FieldType[];
export const isSortableFieldType = (type: FieldType): boolean =>
  (SORTABLE_FIELD_TYPES as readonly string[]).includes(type);
/** Field types the board can group by (`group=field:<id>`, one swimlane per option / true / false + one for no value). */
export const GROUPABLE_FIELD_TYPES = ['choice', 'boolean'] as const satisfies readonly FieldType[];
export const isGroupableFieldType = (type: FieldType): type is (typeof GROUPABLE_FIELD_TYPES)[number] =>
  type === 'choice' || type === 'boolean';
/** Max clauses of the `fields` task filter. */
export const FIELD_FILTER_MAX = 5;

/** Field name: free text, trimmed; unique per project case-insensitively (stored as first written). */
export const FieldName = z.string().trim().min(1).max(40);
/** Option name: trimmed, unique per field case-insensitively; `none` is reserved (the "no value" filter value). */
export const FieldOptionName = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .refine((n) => n.toLowerCase() !== 'none', {
    message: 'The option name "none" is reserved (it means "no value" in filters)',
  });

/** One option of a choice / multi-choice field: a stable id, a name and a label palette colour. */
export const FieldOptionSchema = z.object({ id: Id, name: z.string(), color: LabelColorSchema });
export type FieldOption = z.infer<typeof FieldOptionSchema>;

const CustomFieldBase = z.object({
  id: Id,
  projectId: Id,
  name: z.string(),
  /** Show the value on Board cards. */
  onCard: z.boolean(),
  /** Show the value in List rows. */
  inList: z.boolean(),
  /** Offer a filter control on Board / List (UI only; the REST filter takes any field). */
  filterable: z.boolean(),
  /** Must be given on create (REST / MCP); schedules, GitHub import and clone are exempt. */
  required: z.boolean(),
  /** 1-based order inside the project. */
  position: z.number().int(),
  /** Archived fields keep their values but are hidden and not settable; null = live. */
  archivedAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

/** The two field shapes over a base object: choice types carry 1..MAX_FIELD_OPTIONS options, the others none. */
const customFieldUnion = <S extends z.ZodRawShape>(base: z.ZodObject<S>) =>
  z.discriminatedUnion('type', [
    base.extend({ type: z.enum(PLAIN_FIELD_TYPES), options: z.array(FieldOptionSchema).max(0) }),
    base.extend({
      type: z.enum(CHOICE_FIELD_TYPES),
      options: z.array(FieldOptionSchema).min(1).max(MAX_FIELD_OPTIONS),
    }),
  ]);

/** A custom field definition. The type is immutable (create a new field instead). */
export const CustomFieldSchema = customFieldUnion(CustomFieldBase);
export type CustomField = z.infer<typeof CustomFieldSchema>;

/**
 * A field as listed (`GET /api/projects/:id/fields`): with `taskCount` (live tasks with a value) and `optionCounts`
 * (option id -> live tasks with that option; `{}` for non-choice types).
 */
export const CustomFieldWithCountSchema = customFieldUnion(
  CustomFieldBase.extend({ taskCount: z.number().int(), optionCounts: z.record(z.string(), z.number().int()) }),
);
export type CustomFieldWithCount = z.infer<typeof CustomFieldWithCountSchema>;

/** What value parsing / formatting needs of a field. */
export type FieldDef = { type: FieldType; options: readonly FieldOption[]; name?: string };

const uniqueCI = (names: string[]) => new Set(names.map((n) => n.toLowerCase())).size === names.length;
const FieldFlags = {
  onCard: z.boolean().optional(),
  inList: z.boolean().optional(),
  filterable: z.boolean().optional(),
  required: z.boolean().optional(),
};
/** An option of a new field; `color` omitted = the next palette colour. */
const NewFieldOption = z.object({ name: FieldOptionName, color: LabelColorSchema.optional() });

/** `POST /api/projects/:id/fields`: `options` only (and at least one) for choice types; option names unique. */
export const CreateFieldInput = z.discriminatedUnion('type', [
  z.object({
    name: FieldName,
    type: z.enum(PLAIN_FIELD_TYPES),
    options: z.array(NewFieldOption).max(0).optional(),
    ...FieldFlags,
  }),
  z.object({
    name: FieldName,
    type: z.enum(CHOICE_FIELD_TYPES),
    options: z
      .array(NewFieldOption)
      .min(1)
      .max(MAX_FIELD_OPTIONS)
      .refine((o) => uniqueCI(o.map((x) => x.name)), { message: 'option names must be unique (any case)' }),
    ...FieldFlags,
  }),
]);
export type CreateFieldInput = z.infer<typeof CreateFieldInput>;

/**
 * `PATCH /api/fields/:id` (strict: `type` cannot change). `options` is the full new list: an `id` keeps / renames /
 * recolours that option, no `id` adds one, a missing id removes it (and clears it from task values). `archived`
 * archives / unarchives, `position` moves the field (the project's fields are renumbered 1..n).
 */
export const UpdateFieldInput = z.strictObject({
  name: FieldName.optional(),
  options: z
    .array(z.object({ id: Id.optional(), name: FieldOptionName, color: LabelColorSchema.optional() }))
    .min(1)
    .max(MAX_FIELD_OPTIONS)
    .refine((o) => uniqueCI(o.map((x) => x.name)), { message: 'option names must be unique (any case)' })
    .refine(
      (o) => {
        const ids = o.flatMap((x) => (x.id === undefined ? [] : [x.id]));
        return new Set(ids).size === ids.length;
      },
      { message: 'option ids must be unique' },
    )
    .optional(),
  ...FieldFlags,
  archived: z.boolean().optional(),
  position: z.number().int().min(1).optional(),
});
export type UpdateFieldInput = z.infer<typeof UpdateFieldInput>;

/**
 * MCP `define_field` (upsert by name, any case): `type` is needed for a new field and must match an existing one;
 * `options` names are added (never removed or renamed over MCP); omitted flags keep their value (new: false).
 */
export const DefineFieldInput = z.object({
  projectId: Id,
  name: FieldName,
  type: FieldTypeSchema.optional(),
  options: z
    .array(FieldOptionName)
    .max(MAX_FIELD_OPTIONS)
    .transform((names) => names.filter((n, i) => names.findIndex((m) => m.toLowerCase() === n.toLowerCase()) === i))
    .optional(),
  ...FieldFlags,
  archived: z.boolean().optional(),
});
export type DefineFieldInput = z.infer<typeof DefineFieldInput>;

/** MCP `set_field`: sets (or with `null` clears) one field value on one task, by field name (and option names). */
export const SetFieldValueInput = z.object({
  taskId: Id,
  name: FieldName,
  value: z.unknown().refine((v) => v !== undefined, { message: 'value is required (null clears it)' }),
});
export type SetFieldValueInput = z.infer<typeof SetFieldValueInput>;

/**
 * A stored / output field value: text, date (`YYYY-MM-DD`) and choice (an option id; a name in display / portable
 * form) as a string, number as a number, boolean as a boolean, multi-choice as an array of option ids (names).
 */
export const FieldValueSchema = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);
export type FieldValue = z.infer<typeof FieldValueSchema>;

const FIELD_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** True for a `YYYY-MM-DD` string that is a real calendar date. */
export const isFieldDate = (s: string): boolean => {
  if (!FIELD_DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

/** A numeric string (`'12'`, `' -1.5 '`) as a number; anything else unchanged. */
const numericString = (v: unknown) =>
  typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : v;

/** Raw (input) value per field type, before option resolution; '' / [] / null are handled by `parseFieldValue`. */
export const FIELD_VALUE_INPUT = {
  text: z.string().trim().min(1).max(FIELD_TEXT_MAX),
  number: z.preprocess(numericString, z.number()),
  date: z.string().trim().refine(isFieldDate, { message: 'expected a date YYYY-MM-DD' }),
  choice: z.string().trim().min(1),
  multi_choice: z.array(z.string().trim().min(1)).max(MAX_MULTI_CHOICE),
  boolean: z.boolean(),
} satisfies Record<FieldType, z.ZodType>;

/** What each type expects, for error messages. */
const FIELD_TYPE_EXPECTS: Record<FieldType, string> = {
  text: `text (1-${FIELD_TEXT_MAX} characters)`,
  number: 'a number',
  date: 'a date YYYY-MM-DD',
  choice: 'one option',
  multi_choice: `a list of options (at most ${MAX_MULTI_CHOICE})`,
  boolean: 'true or false',
};

export type ParseFieldValueResult =
  | { ok: true; value: FieldValue | null }
  | { ok: false; reason: 'invalid' | 'unknown_option'; error: string };

/**
 * Parses one raw input value for `field` into its stored form (pure; the server and the web forms share it).
 * `null`, `undefined`, '' (or blank) and `[]` clear the value (`value: null`). Choice values are option ids
 * (`by: 'id'`, UI / REST `fieldValues`) or option names, case-insensitive (`by: 'name'`, MCP / import `fields`);
 * either way the stored value is the option id (multi-choice: ids deduplicated, in option order). Numbers accept
 * numeric strings; dates must be real `YYYY-MM-DD` dates. `reason` tells an invalid value (400) from an unknown
 * option (404).
 */
export function parseFieldValue(field: FieldDef, raw: unknown, by: 'id' | 'name'): ParseFieldValueResult {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw === 'string' && raw.trim() === '') return { ok: true, value: null };
  if (Array.isArray(raw) && raw.length === 0) return { ok: true, value: null };
  const label = field.name === undefined ? 'Field' : `Field ${field.name}`;
  const parsed = FIELD_VALUE_INPUT[field.type].safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      reason: 'invalid',
      error: `${label} (${field.type}): expected ${FIELD_TYPE_EXPECTS[field.type]}`,
    };
  }
  const value = parsed.data as FieldValue;
  if (!isChoiceFieldType(field.type)) return { ok: true, value };

  const resolve = (ref: string): FieldOption | undefined =>
    by === 'id'
      ? field.options.find((o) => o.id === ref)
      : field.options.find((o) => o.name.toLowerCase() === ref.toLowerCase());
  const refs = typeof value === 'string' ? [value] : (value as string[]);
  const picked = new Set<string>();
  for (const ref of refs) {
    const option = resolve(ref);
    if (!option) {
      const options = field.options.map((o) => (by === 'id' ? `${o.id} (${o.name})` : o.name)).join(', ');
      return { ok: false, reason: 'unknown_option', error: `${label}: unknown option "${ref}" (options: ${options})` };
    }
    picked.add(option.id);
  }
  if (field.type === 'choice') return { ok: true, value: [...picked][0]! };
  return { ok: true, value: field.options.filter((o) => picked.has(o.id)).map((o) => o.id) };
}

/**
 * A stored value in display / portable form (activity, MCP, export): choice option ids become option names
 * (unknown ids are dropped; a choice whose option is gone is null); every other type is returned unchanged.
 */
export function formatFieldValue(field: FieldDef, value: FieldValue | null | undefined): FieldValue | null {
  if (value === null || value === undefined) return null;
  if (!isChoiceFieldType(field.type)) return value;
  const nameOf = (id: string) => field.options.find((o) => o.id === id)?.name;
  if (field.type === 'choice') return typeof value === 'string' ? (nameOf(value) ?? null) : null;
  if (!Array.isArray(value)) return null;
  return value.flatMap((id) => {
    const name = nameOf(id);
    return name === undefined ? [] : [name];
  });
}

const maxFieldKeys = (r: Record<string, unknown>) => Object.keys(r).length <= MAX_FIELDS_PER_PROJECT;
/** Task input values by field id (UI / REST; choice values are option ids). MERGE: only the named fields change; null clears. */
const FieldValuesById = z
  .record(Id, z.unknown().nullable())
  .refine(maxFieldKeys, { message: `at most ${MAX_FIELDS_PER_PROJECT} field values` });
/** Task input values by field name (MCP / agents; any case; choice values are option names). MERGE; null clears. */
const FieldValuesByName = z
  .record(FieldName, z.unknown().nullable())
  .refine(maxFieldKeys, { message: `at most ${MAX_FIELDS_PER_PROJECT} field values` });

// ---------------------------------------------------------------------------
// Saved views (a named set of List / Board filter params; CONTRACT "Saved views")
// ---------------------------------------------------------------------------

export const VIEW_TABS = ['board', 'list'] as const;
export const ViewTabSchema = z.enum(VIEW_TABS);
export type ViewTab = z.infer<typeof ViewTabSchema>;

/** The URL params a view may store (the List / Board filter params + `sort`; `trash` is never stored). */
export const VIEW_QUERY_KEYS = [
  'status',
  'q',
  'agent',
  'milestone',
  'sprint',
  'priority',
  'label',
  'appType',
  'role',
  'from',
  'to',
  'orphaned',
  'needsInput',
  'archived',
  'parent',
  'epic',
  'due',
  'sort',
  'group',
  'fields',
] as const;
export type ViewQueryKey = (typeof VIEW_QUERY_KEYS)[number];
/** Board swimlane grouping, stored in a view's query as `group`; `none` is the default and never stored. */
export const BOARD_GROUPS = ['none', 'agent', 'priority', 'label', 'milestone', 'sprint'] as const;
export const BoardGroupSchema = z.enum(BOARD_GROUPS);
export type BoardGroup = z.infer<typeof BoardGroupSchema>;
/**
 * A `group` URL value: a built-in grouping or `field:<fieldId>` (a live choice / boolean custom field,
 * `GROUPABLE_FIELD_TYPES`; the web falls back to `none` for an unknown, archived or other-typed field).
 */
export type BoardGrouping = BoardGroup | FieldRef;
export const BoardGroupingSchema = z.union([BoardGroupSchema, FieldRefSchema]);
/** Flat object of URL params (string values); unknown keys are rejected. */
export const ViewQuerySchema = z.partialRecord(z.enum(VIEW_QUERY_KEYS), z.string().max(500));
export type ViewQuery = z.infer<typeof ViewQuerySchema>;

/** Max saved views per project; creating more is a conflict. */
export const MAX_VIEWS_PER_PROJECT = 50;

/** View name: trimmed; unique per project case-insensitively. */
export const ViewName = z.string().trim().min(1).max(60);

export const SavedViewSchema = z.object({
  id: Id,
  projectId: Id,
  name: z.string(),
  tab: ViewTabSchema,
  query: ViewQuerySchema,
  isDefault: z.boolean(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type SavedView = z.infer<typeof SavedViewSchema>;

/** `POST /api/projects/:id/views`; `isDefault: true` replaces the project's previous default. */
export const CreateViewInput = z.object({
  name: ViewName,
  tab: ViewTabSchema,
  query: ViewQuerySchema,
  isDefault: z.boolean().optional(),
});
export type CreateViewInput = z.infer<typeof CreateViewInput>;

/** `PATCH /api/projects/:id/views/:viewId`; `query` replaces the stored params. */
export const UpdateViewInput = z.object({
  name: ViewName.optional(),
  tab: ViewTabSchema.optional(),
  query: ViewQuerySchema.optional(),
  isDefault: z.boolean().optional(),
});
export type UpdateViewInput = z.infer<typeof UpdateViewInput>;

/** Label names (case-insensitive) on task / template inputs. */
const LabelNames = z.array(LabelName).max(MAX_LABELS_PER_TASK);
/** Label ids on task inputs (UI / REST). */
const LabelIds = z.array(Id).max(MAX_LABELS_PER_TASK);

/** Max prerequisites (`blockedBy`) per task. */
export const MAX_DEPENDENCIES = 20;

/** Max nesting of parent tasks (CONTRACT "Parent tasks (epics)"), in levels: a top-level task is level 1. */
export const MAX_TASK_DEPTH = 5;

/**
 * Kinds of a non-blocking task relation (CONTRACT "Task relations"): `relates` (symmetric) or `duplicates` (stored from
 * the duplicate to the original).
 */
export const TASK_RELATION_KINDS = ['relates', 'duplicates'] as const;
export const TaskRelationKindSchema = z.enum(TASK_RELATION_KINDS);
export type TaskRelationKind = z.infer<typeof TaskRelationKindSchema>;

/** A relation as seen from one task: `relates`, `duplicates` (this task is the duplicate) or `duplicatedBy`. */
export const TASK_RELATION_SIDES = ['relates', 'duplicates', 'duplicatedBy'] as const;
export const TaskRelationSideSchema = z.enum(TASK_RELATION_SIDES);
export type TaskRelationSide = z.infer<typeof TaskRelationSideSchema>;

/** Max live relations per task (either direction, any kind). */
export const MAX_RELATIONS_PER_TASK = 50;
/** Max targets per `link_tasks` / `unlink_tasks` call. */
export const MAX_RELATION_TARGETS = 20;

/**
 * A task list item (REST task lists, the trash, MCP `list_tasks`, `register_agent` claimableTasks): the task without
 * its `notes` text (lists stay small; the notes come only with the detail, `GET /api/tasks/:id` / `get_task`), plus
 * `hasNotes` and the derived list fields.
 */
export const TaskOverlapRefSchema = z.object({
  otherTaskId: Id,
  /** `AWM-123`; the task id while the other task has no key. */
  otherKey: z.string(),
  otherStatus: StatusSchema,
});
export type TaskOverlapRef = z.infer<typeof TaskOverlapRefSchema>;

export const TaskWithCountsSchema = TaskSchema.omit({ notes: true }).extend({
  /** Task key (`AWM-12`): project key + number; absent/null while the task has no number yet. */
  key: z.string().nullish(),
  /** True when the task has non-empty notes (the text itself is only on the detail). */
  hasNotes: z.boolean(),
  /**
   * True when the task has a handoff summary (`summary` set, CONTRACT "Task list items"); the web board marks done
   * cards without one. Defaults to false so payloads of older servers still parse.
   */
  hasHandoff: z.boolean().default(false),
  subtaskCounts: SubtaskCountsSchema,
  /**
   * Live subtasks (every status) per model, `none` = without a model (CONTRACT "Task list items"); every server
   * response has it, the default covers older servers / payloads. MCP results omit it while the task has no subtasks.
   */
  subtaskModels: SubtaskModelCountsSchema.default({ fable: 0, opus: 0, sonnet: 0, haiku: 0, none: 0 }),
  assignedAgent: AgentSchema.nullable(),
  /** Ids of the tasks this task waits on (its prerequisites), in insertion order. */
  blockedBy: z.array(Id),
  /** True when every prerequisite is `done` (true when there are none). Independent of the task's own status. */
  isReady: z.boolean(),
  /** Not done / in review and assigned to an agent the server has marked stale (`assignedAgent.staleAt` set). */
  orphaned: z.boolean(),
  /** Number of `open` questions to the human (CONTRACT "Questions"); > 0 means the task needs human input. */
  openQuestions: z.number().int(),
  /** Number of pull requests linked to the task (CONTRACT "Links"); the URLs are on the detail only. */
  prCount: z.number().int(),
  /**
   * Rollup of the linked PRs' cached states (CONTRACT "PR status"): `open` if any is open (beats `draft`), else
   * `draft`, else `merged` if any, else `closed`; null when no linked PR has a status (or an older server).
   */
  prState: PrStateSchema.nullable().default(null),
  /** Worst CI result over the open / draft linked PRs (failure > pending > success > none); null like `prState`. */
  prChecks: PrChecksSchema.nullable().default(null),
  /** The task's labels (CONTRACT "Labels"), sorted by name case-insensitively. */
  labels: z.array(TaskLabelRefSchema),
  /**
   * The effective app type (CONTRACT "App types"): the task's own, else its nearest live ancestor's (an epic), else its
   * milestone's; null when none. Absent on servers older than app types; MCP results omit it while null.
   */
  appType: TaskAppTypeRefSchema.nullish(),
  /**
   * Custom field values by field id (CONTRACT "Custom fields"), live (not archived) fields with a value only: lists
   * carry the fields shown on cards or rows (`onCard || inList`), the detail every live field. Absent on servers
   * older than custom fields.
   */
  fields: z.record(Id, FieldValueSchema).optional(),
  /**
   * Actual time in minutes (CONTRACT "Estimates and actual time"): time spent `in_progress`, else the measured effort
   * of its subtasks; null when neither exists. MCP results omit it while null.
   */
  actualMinutes: z.number().int().nonnegative().nullable(),
  /** Acceptance criteria ticked / total; {0,0} when none (CONTRACT "Acceptance criteria"). */
  criteriaCounts: CriteriaCountsSchema,
  /**
   * Epic progress (CONTRACT "Parent tasks (epics)"): live direct children, archived ones counted as done; `{0, 0}` for
   * a task without children. MCP results omit it while `total` is 0.
   */
  childCounts: ChildCountsSchema,
  /**
   * Current file overlaps (AWM-586, CONTRACT "Task list items"): the other open (in_progress / in_review) tasks of the
   * project that link some of the same files; only on todo / open tasks and only while there are any (absent otherwise).
   */
  overlaps: z.array(TaskOverlapRefSchema).optional(),
  /** Orphan auto-resume attempts so far; on list items only while the task is not done and there is at least one. */
  autoResumeAttempts: z.number().int().optional(),
  /** Agents that wait for something on this task (AWM-679); absent when there are none. */
  parked: z.array(TaskParkSchema).optional(),
});
export type TaskWithCounts = z.infer<typeof TaskWithCountsSchema>;

/**
 * The assignee on a slim task list item (`view=card`, CONTRACT "Task list items"): what a card or row draws (the
 * name, and the live / stale dot from `lastSeenAt` / `staleAt`), not the whole `Agent` row.
 */
export const TaskAgentRefSchema = AgentSchema.pick({ id: true, name: true, lastSeenAt: true, staleAt: true });
export type TaskAgentRef = z.infer<typeof TaskAgentRefSchema>;

/**
 * A task list item for the web Board / List / Sprint planning (`view=card` on `GET /tasks` and `GET /tasks/page`,
 * CONTRACT "Task list items"): the `TaskWithCounts` item without `description`, its `assignedAgent` cut to a
 * `TaskAgentRef`. Every other field (counts, `subtaskModels`, PR state, labels, custom fields, ...) stays.
 */
export const TaskCardSchema = TaskWithCountsSchema.omit({ description: true }).extend({
  assignedAgent: TaskAgentRefSchema.nullable(),
});
export type TaskCard = z.infer<typeof TaskCardSchema>;

/**
 * A task list item for the web Graph tab (`view=graph`, CONTRACT "Task list items"): only what the dependency graph
 * lays out and draws (edges from `blockedBy`, layer order from `position`, the node card's key / title / status /
 * priority, its needs-input and orphaned rings, the "no handoff" chip of a done node, the task link) plus
 * `milestoneId` / `parentId`.
 */
export const TaskGraphNodeSchema = TaskWithCountsSchema.pick({
  id: true,
  projectId: true,
  key: true,
  title: true,
  status: true,
  priority: true,
  position: true,
  blockedBy: true,
  milestoneId: true,
  parentId: true,
  openQuestions: true,
  orphaned: true,
  hasHandoff: true,
});
export type TaskGraphNode = z.infer<typeof TaskGraphNodeSchema>;

export const ACTIVITY_TYPES = [
  'project.created',
  'project.updated',
  'project.dod_seeded',
  'agent.registered',
  'task.created',
  'task.updated',
  'task.status_changed',
  'task.deleted',
  'subtask.created',
  'subtask.updated',
  'subtask.status_changed',
  'subtask.deleted',
  'note.added',
  'task.claimed',
  'task.released',
  'task.dependencies_changed',
  'agent.stale',
  'agent.resumed',
  'agent.removed',
  'agent.restored',
  'agent.role_changed',
  'agent.description_changed',
  'agent.paused',
  'agent.unpaused',
  'agent.stop_requested',
  'agent.stop_cancelled',
  'agent.stop_acknowledged',
  'task.orphaned',
  'question.asked',
  'question.answered',
  'question.cancelled',
  'message.posted',
  'task.handoff',
  'links.changed',
  'project.notes_updated',
  'template.created',
  'template.updated',
  'template.deleted',
  'milestone.created',
  'milestone.updated',
  'milestone.deleted',
  'task.archived',
  'task.unarchived',
  'webhook.created',
  'webhook.updated',
  'webhook.deleted',
  'webhook.disabled',
  'task.linked',
  'task.unlinked',
  'task.restored',
  'subtask.restored',
  'trash.purged',
  'document.attached',
  'document.deleted',
  'schedule.created',
  'schedule.updated',
  'schedule.deleted',
  'schedule.disabled',
  'digest.disabled',
  'review.run',
  'review.disabled',
  'decision.proposed',
  'decision.accepted',
  'decision.rejected',
  'decision.superseded',
  'decision.updated',
  'decision.voted',
  'decision.revoked',
  'lease.acquired',
  'lease.released',
  'lease.queued',
  'reservation.created',
  'reservation.released',
  'project.restored',
  'label.created',
  'label.updated',
  'label.deleted',
  'app_type.created',
  'app_type.updated',
  'app_type.deleted',
  'view.created',
  'view.updated',
  'view.deleted',
  'task.returned',
  'criterion.added',
  'criterion.updated',
  'criterion.removed',
  'field.created',
  'field.updated',
  'field.deleted',
  'project.member_added',
  'project.member_removed',
  'project.member_role_changed',
  'project.visibility_changed',
  'task.relations_changed',
  'sprint.created',
  'sprint.updated',
  'sprint.started',
  'sprint.completed',
  'sprint.deleted',
  'user.invited',
  'invite.accepted',
  'comment.added',
  'comment.edited',
  'comment.deleted',
  'comment.mentioned',
  /** `reaction.toggled {targetKind, targetId, emoji, added}`: a reaction on a comment (taskId set) or a message. */
  'reaction.toggled',
  'pr.merged',
  /**
   * `project.imported {source, fileName?, tasks, subtasks, labelsCreated, milestonesCreated, skipped, warnings}`
   * (taskId null): a task import (`POST /api/projects/:id/import`) was written.
   */
  'project.imported',
  // Due notifications (CONTRACT "Due dates", Notifications): written by the server's due scanner, no actor.
  // Payloads: `task.due_soon` {dueDate, daysLeft}; `task.overdue` {dueDate, daysOverdue}.
  'task.due_soon',
  'task.overdue',
  /**
   * Scheduled database backups (CONTRACT "Scheduled backups"): one row of each type per run in EVERY project (no task,
   * no agent, no user; the UI shows "AWM"). Never an absolute local path.
   * `backup.completed {file, bytes, durationMs, pruned, copied?, retentionError?}`: `file` = basename, `pruned` = number
   * of files retention deleted, `copied` = off-host target (cut to 200 chars) when the copy succeeded, `retentionError` =
   * why retention failed (the backup exists).
   * `backup.failed {stage, file?, error, copyTarget?}`: `stage` = `backup` | `copy`, `file` = basename when one was
   * written, `error` cut to 500 chars, `copyTarget` (cut to 200 chars) when the off-host copy failed.
   */
  'backup.completed',
  'backup.failed',
  'worker.started',
  'worker.stopped',
  'worker.phase',
  'worker.run_finished',
  'task.gate_checked',
  /** `task.review_recorded` {verdict, sha (7 chars), focus, model, confirmed, filed}: CONTRACT "Gates". */
  'task.review_recorded',
  'pr.linked',
  /** `task.check_reported` {checkId, kind, status, failures: count, retriedPass: count, subtaskId?}: a test / lint / typecheck run was reported. */
  'task.check_reported',
  /**
   * `task.budget_warned {pct, spentUsd, budgetUsd, threshold}` (CONTRACT "Budgets"): the task's measured effort cost
   * reached `threshold`% (BUDGET_WARN_THRESHOLDS) of its effective budget; at most one row per task and threshold.
   */
  'task.budget_warned',
  /**
   * Orphan auto-resume (server job `orphan-resume`, no agent, no user): `task.auto_resumed {attempt, maxAttempts,
   * labelId, labelAdded, staleAgentId}` = the orphaned task was handed to the project's workers (marker label);
   * `task.auto_resume_gave_up {attempts, maxAttempts, removedLabelIds}` = out of attempts, the task stays orphaned.
   */
  'task.auto_resumed',
  'task.auto_resume_gave_up',
  /**
   * `task.overlap_warned {taskId, otherTaskId, otherKey, files}` (AWM-578): written on BOTH tasks of a pair (each row's
   * `taskId` = its own task) when files newly overlap with another open task; once per (task pair, file).
   */
  'task.overlap_warned',
  /**
   * Advisory path reservations (reserve_paths / release_paths). `task.paths_reserved` {patterns};
   * `task.paths_released` {patterns, reason?}; `task.path_conflict` {pattern, otherTaskId, otherTaskKey, otherPattern}
   * (a warning on both tasks, never an error).
   */
  'task.paths_reserved',
  'task.paths_released',
  'task.path_conflict',
  /**
   * An agent waits (park record). `task.parked` {kind, target, deadline}; `task.unparked` {reason, waitedSec}: the
   * record was removed.
   */
  'task.parked',
  'task.unparked',
] as const;
export const ActivityTypeSchema = z.enum(ACTIVITY_TYPES);
export type ActivityType = z.infer<typeof ActivityTypeSchema>;

export const ActivitySchema = z.object({
  id: Id,
  projectId: Id,
  taskId: Id.nullable(),
  subtaskId: Id.nullable(),
  agentId: Id.nullable(),
  agentName: z.string().nullable(),
  /** The named user behind a human row (agentId null), CONTRACT "Users"; null = an agent, a sweep or an anonymous UI. */
  userId: Id.nullable(),
  userName: z.string().nullable(),
  type: ActivityTypeSchema,
  payload: z.record(z.string(), z.unknown()),
  createdAt: Timestamp,
});
export type Activity = z.infer<typeof ActivitySchema>;

/** Max length of a user name (CONTRACT "Users"). */
export const USER_NAME_MAX = 40;

// ---------------------------------------------------------------------------
// Questions (human-in-the-loop, CONTRACT "Questions")
// ---------------------------------------------------------------------------

export const QUESTION_STATUSES = ['open', 'answered', 'cancelled'] as const;
export const QuestionStatusSchema = z.enum(QUESTION_STATUSES);
export type QuestionStatus = z.infer<typeof QuestionStatusSchema>;

/** Max `open` questions per task; asking more is a conflict. */
export const MAX_OPEN_QUESTIONS_PER_TASK = 5;
/**
 * Longest an MCP long-poll (`wait_for_answer`, `acquire_lease` with wait) may block: the MCP client
 * aborts a tool call after ~60 s, so the server clamps to this and the caller repeats the call.
 */
export const MCP_LONG_POLL_MAX_SEC = 50;
/** Upper bound and default of `wait_for_answer`'s `timeoutSec` (larger input is clamped, not rejected). */
export const WAIT_FOR_ANSWER_MAX_SEC = MCP_LONG_POLL_MAX_SEC;
export const WAIT_FOR_ANSWER_DEFAULT_SEC = 45;
/** Max choices in `options` and max length of each. */
export const MAX_QUESTION_OPTIONS = 6;
export const MAX_QUESTION_OPTION_LENGTH = 80;

/**
 * What a question needs from the human (optional `ask_human` arg, shown as a chip on the board):
 * - `decision`: pick between options (usually with `options`).
 * - `approval`: a yes / no sign-off before the agent acts.
 * - `info`: a fact, credential or pointer only the human has.
 * - `blocker`: the human must act outside the board before the agent can continue.
 */
export const QUESTION_KINDS = ['decision', 'approval', 'info', 'blocker'] as const;
export const QuestionKindSchema = z.enum(QUESTION_KINDS);
export type QuestionKind = z.infer<typeof QuestionKindSchema>;

/** Where a provisional answer (taken while the owner was away, CONTRACT "Owner away") stands. */
export const QUESTION_PROVISIONAL = ['pending', 'confirmed', 'overturned'] as const;
export const QuestionProvisionalSchema = z.enum(QUESTION_PROVISIONAL);
export type QuestionProvisional = z.infer<typeof QuestionProvisionalSchema>;
/** Max length of `ask_human` `ifNoAnswer`. */
export const QUESTION_IF_NO_ANSWER_MAX = 500;

export const QuestionSchema = z.object({
  id: Id,
  projectId: Id,
  taskId: Id,
  subtaskId: Id.nullable(),
  askedByAgentId: Id.nullable(),
  /** Name of the asking agent (joined), null if unknown. */
  askedByName: z.string().nullable(),
  question: z.string(),
  /** Suggested one-click answers, or null for free text only. */
  options: z.array(z.string()).nullable(),
  /**
   * What the question needs (`QUESTION_KINDS`); null = not given (asked without `kind`, or before
   * migration `0068_question_kind`). Defaults to null for old payloads without the field; always sent.
   */
  kind: QuestionKindSchema.nullable().default(null),
  status: QuestionStatusSchema,
  answer: z.string().nullable(),
  /** The user the question is addressed to (`toUser`, CONTRACT "Users"); null = anyone. */
  toUserId: Id.nullable(),
  toUserName: z.string().nullable(),
  /** Agent that answered via REST with `x-awm-agent-id`; null = the human (UI) or not answered. */
  answeredByAgentId: Id.nullable(),
  /** The named user who answered; null = an agent, an anonymous UI or not answered. */
  answeredByUserId: Id.nullable(),
  answeredByUserName: z.string().nullable(),
  /** When the question was answered or cancelled (resolvedAt). */
  answeredAt: Timestamp.nullable(),
  /** Why the question was cancelled (`cancel_question {reason}`); null = none given. Defaults to null for old payloads. */
  cancelReason: z.string().nullable().default(null),
  /** The option the agent advises (one of `options`); null = not given. */
  recommended: z.string().nullable().default(null),
  /** What the agent does meanwhile; null = not given. */
  ifNoAnswer: z.string().nullable().default(null),
  /**
   * `pending` = answered with `recommended` while the owner was away (`answeredAt` is null), waiting for the owner;
   * then `confirmed` or `overturned`. null = an ordinary question.
   */
  provisional: QuestionProvisionalSchema.nullable().default(null),
  /** The topic a standing grant can answer (CONTRACT "Standing grants"); null = not given. */
  topic: z.string().nullable().default(null),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Question = z.infer<typeof QuestionSchema>;

// ---------------------------------------------------------------------------
// Messages (project inbox, CONTRACT "Messages")
// ---------------------------------------------------------------------------

/** Max length of a message text. */
export const MESSAGE_TEXT_MAX = 2000;
/** Retention, applied to a project each time a message is posted there. */
export const MESSAGE_RETENTION = { maxPerProject: 1000, maxAgeDays: 14 } as const;
/** `read_messages` default / max `limit`. */
export const READ_MESSAGES_DEFAULT_LIMIT = 20;
export const READ_MESSAGES_MAX_LIMIT = 100;

// ---------------------------------------------------------------------------
// Reactions (CONTRACT "Reactions")
// ---------------------------------------------------------------------------

/** The emoji a reaction may use. */
export const REACTION_EMOJIS = ['👍', '👎', '✅', '👀'] as const;
export const ReactionEmojiSchema = z.enum(REACTION_EMOJIS);
export type ReactionEmoji = z.infer<typeof ReactionEmojiSchema>;

/** What a reaction is attached to. */
export const REACTION_TARGET_KINDS = ['comment', 'message'] as const;
export const ReactionTargetKindSchema = z.enum(REACTION_TARGET_KINDS);
export type ReactionTargetKind = z.infer<typeof ReactionTargetKindSchema>;

/** Max reactor names listed per emoji in `ReactionSummary.by`. */
export const REACTION_NAMES_MAX = 10;

/** One emoji's reactions on a comment or message: count, whether the viewer reacted, the first reactor names. */
export const ReactionSummarySchema = z.object({
  emoji: ReactionEmojiSchema,
  count: z.number().int(),
  /** The viewer (the requesting user over REST, the calling agent over MCP) reacted with this emoji. */
  mine: z.boolean(),
  /** Reactor names, oldest first, at most REACTION_NAMES_MAX (null names = the anonymous owner, shown as "You"). */
  by: z.array(z.string()),
});
export type ReactionSummary = z.infer<typeof ReactionSummarySchema>;

/** `POST /api/comments/:id/reactions` / `POST /api/messages/:id/reactions`: toggles the viewer's reaction. */
export const ToggleReactionInput = z.object({ emoji: ReactionEmojiSchema });
export type ToggleReactionInput = z.infer<typeof ToggleReactionInput>;

/** Toggle result: `added` false = the viewer's reaction was removed; `reactions` = the target's summaries after it. */
export const ReactResultSchema = z.object({
  targetKind: ReactionTargetKindSchema,
  targetId: Id,
  emoji: ReactionEmojiSchema,
  added: z.boolean(),
  reactions: z.array(ReactionSummarySchema),
});
export type ReactResult = z.infer<typeof ReactResultSchema>;

export const MessageSchema = z.object({
  id: Id,
  projectId: Id,
  /** Sending agent; null = a human (UI). */
  fromAgentId: Id.nullable(),
  /** The human sender's user (CONTRACT "Users"); null = an agent or an anonymous UI. */
  fromUserId: Id.nullable(),
  /** The agent's name, or the human sender's user name (null = an anonymous UI). */
  fromName: z.string().nullable(),
  /** Recipient agent; null = everyone in the project (broadcast). */
  toAgentId: Id.nullable(),
  toName: z.string().nullable(),
  text: z.string(),
  createdAt: Timestamp,
  /** Reactions per emoji (CONTRACT "Reactions"); set on `GET /api/projects/:id/messages` only. */
  reactions: z.array(ReactionSummarySchema).optional(),
});
export type Message = z.infer<typeof MessageSchema>;

/** Message as returned by MCP `read_messages` (the project is implied). */
export const MessageBriefSchema = MessageSchema.omit({ projectId: true });
export type MessageBrief = z.infer<typeof MessageBriefSchema>;

/** Small agent reference (`register_agent` liveAgents). */
export const AgentRefSchema = z.object({ id: Id, name: z.string() });
export type AgentRef = z.infer<typeof AgentRefSchema>;

/** `GET /api/agents/:id/inbox` (hooks): unread count and newest unread message; never marks read. */
export const InboxSummarySchema = z.object({
  unread: z.number().int(),
  latest: MessageSchema.nullable(),
  /** Unread messages that need the agent: addressed to it or sent by a human (`read_messages` kind "direct"). */
  unreadDirect: z.number().int(),
  /** Unread messages sent by a human (fromAgentId null), broadcast or not. */
  unreadHuman: z.number().int(),
  /** Newest unread "direct" message, or null. */
  latestDirect: MessageSchema.nullable(),
  /** Newest unread agent broadcast (from an agent, to nobody), or null. */
  latestBroadcast: MessageSchema.nullable(),
});
export type InboxSummary = z.infer<typeof InboxSummarySchema>;

/**
 * `read_messages` result: one page of messages, oldest first (the newest `limit` of what is left to read).
 * `skipped`: matching messages older than the returned ones (what further pages return). `nextCursor`: pass it as
 * `cursor` (with the same mode: `since` or not) for the next, older page; null = nothing older is left.
 */
export const ReadMessagesResultSchema = z.object({
  messages: z.array(MessageBriefSchema),
  skipped: z.number().int(),
  nextCursor: z.string().nullable(),
});
export type ReadMessagesResult = z.infer<typeof ReadMessagesResultSchema>;

/** Small task reference used for dependency lists. */
export const TaskRefSchema = z.object({
  id: Id,
  /** Task key (`AWM-12`), when the task has one. */
  key: z.string().nullish(),
  title: z.string(),
  status: StatusSchema,
});
export type TaskRef = z.infer<typeof TaskRefSchema>;

/** A related task on the detail (CONTRACT "Task relations"): the other task plus the relation seen from this task. */
export const TaskRelationRefSchema = TaskRefSchema.extend({
  relation: TaskRelationSideSchema,
  createdAt: Timestamp,
});
export type TaskRelationRef = z.infer<typeof TaskRelationRefSchema>;

// ---------------------------------------------------------------------------
// Project notes (durable project memory, CONTRACT "Project notes")
// ---------------------------------------------------------------------------

/** Max length of a project's notes. */
export const PROJECT_NOTES_MAX = 10_000;
/** Max length of the short form returned by `register_agent` / injected by the plugin's SessionStart. */
export const PROJECT_NOTES_SHORT_MAX = 1_500;

/** `get_project_notes` / `GET /api/projects/:id/notes`. Missing or cleared notes: `notes: null`. */
export const ProjectNotesSchema = z.object({
  projectId: Id,
  notes: z.string().nullable(),
  /** 0 = never written; +1 per effective write (pass it as `baseVersion` to detect concurrent edits). */
  version: z.number().int().min(0),
  updatedAt: Timestamp.nullable(),
  /** Name of the agent that wrote last; null = the human (UI) or never written. */
  updatedByName: z.string().nullable(),
});
export type ProjectNotes = z.infer<typeof ProjectNotesSchema>;

/** Short form of the notes (`register_agent` projectNotes). */
export const ProjectNotesShortSchema = z.object({
  text: z.string(),
  /** True when `text` is only the start of the notes: call get_project_notes for the rest. */
  truncated: z.boolean(),
  version: z.number().int(),
});
export type ProjectNotesShort = z.infer<typeof ProjectNotesShortSchema>;

/** `set_project_notes` / `PUT /api/projects/:id/notes`. */
export const SetProjectNotesInput = z.object({
  text: z.string().max(PROJECT_NOTES_MAX),
  /** `replace` (default) rewrites the notes; `append` adds a paragraph. */
  mode: z.enum(['replace', 'append']).optional(),
  /** Optimistic concurrency: the write fails (409) when the notes' current version differs. */
  baseVersion: z.number().int().min(0).optional(),
});
export type SetProjectNotesInput = z.infer<typeof SetProjectNotesInput>;

/**
 * Short form of project notes: text up to `max` chars is returned as-is; longer text is cut at the last
 * line break before `max` when that break lies in the last third, else hard-cut at `max`; the cut text's
 * trailing whitespace is trimmed.
 */
export function shortenProjectNotes(
  text: string,
  max: number = PROJECT_NOTES_SHORT_MAX,
): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const nl = text.lastIndexOf('\n', max - 1);
  const cut = nl >= (max * 2) / 3 ? nl : max;
  return { text: text.slice(0, cut).trimEnd(), truncated: true };
}

// ---------------------------------------------------------------------------
// Task templates (named per-project subtask lists, CONTRACT "Task templates")
// ---------------------------------------------------------------------------

/** Max steps per template. */
export const TEMPLATE_STEPS_MAX = 50;
/** Max template names listed by the plugin's SessionStart line. */
export const TEMPLATE_NAMES_SHOWN_MAX = 10;

/** Template name: free text, trimmed; unique per project case-insensitively. */
export const TemplateName = z.string().trim().min(1).max(50);
/** Template step title: trimmed, 1..300 characters. */
export const TemplateStepTitle = z.string().trim().min(1).max(300);

/** A stored template step: its title plus the estimate and model (null = none) copied onto the created subtask. */
export const TemplateStepSchema = z.object({
  title: z.string(),
  estimate: EstimateSchema.nullable(),
  model: SubtaskModel.nullable(),
});
export type TemplateStep = z.infer<typeof TemplateStepSchema>;

/**
 * A template step in an input: its title, or `{title, estimate?, model?}` (like a create_task subtask). `null`
 * estimate / model is accepted so a stored `TemplateStep` round-trips as input.
 */
export const TemplateStepSpec = z.union([
  TemplateStepTitle,
  z.object({
    title: TemplateStepTitle,
    estimate: EstimateSchema.nullable().optional(),
    model: SubtaskModel.nullable().optional(),
  }),
]);
export type TemplateStepSpec = z.infer<typeof TemplateStepSpec>;

/** Normalises an input step to a stored `TemplateStep` (missing estimate / model = null). */
export const templateStepOf = (spec: TemplateStepSpec): TemplateStep =>
  typeof spec === 'string'
    ? { title: spec, estimate: null, model: null }
    : { title: spec.title, estimate: spec.estimate ?? null, model: spec.model ?? null };

/** Ordered steps (copied into subtasks, with their estimate and model, when a task is created from the template). */
export const TemplateSteps = z.array(TemplateStepSpec).min(1).max(TEMPLATE_STEPS_MAX);

/** Max parameters per template. */
export const MAX_TEMPLATE_PARAMS = 20;
/** Max verification items per template (each up to the step title length). */
export const MAX_TEMPLATE_VERIFICATION = 20;
/** Max entries / value length of `templateParams` in create_task. */
export const MAX_TEMPLATE_PARAM_VALUES = 50;
export const MAX_TEMPLATE_PARAM_VALUE_LENGTH = 2000;

/** A template parameter, substituted as `{{name}}` at create time. */
export const TemplateParam = z.object({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,39}$/, 'identifier: letters, digits, _ and -, max 40'),
  description: z.string().max(500).nullable().optional(),
  default: z.string().max(2000).nullable().optional(),
  required: z.boolean().default(false),
});
export type TemplateParam = z.infer<typeof TemplateParam>;

const uniqueParamNames = (params: TemplateParam[]) => new Set(params.map((p) => p.name)).size === params.length;
/** Template parameters: unique names, at most `MAX_TEMPLATE_PARAMS`. */
export const TemplateParams = z
  .array(TemplateParam)
  .max(MAX_TEMPLATE_PARAMS)
  .refine(uniqueParamNames, 'Parameter names must be unique');
/** Verification checklist texts, at most `MAX_TEMPLATE_VERIFICATION`. */
export const TemplateVerification = z.array(TemplateStepTitle).max(MAX_TEMPLATE_VERIFICATION);
/** `create_task` `templateParams`: parameter name to value. */
export const TemplateParamValues = z
  .record(z.string(), z.string().max(MAX_TEMPLATE_PARAM_VALUE_LENGTH))
  .refine((r) => Object.keys(r).length <= MAX_TEMPLATE_PARAM_VALUES, 'Too many template params');

export const TaskTemplateSchema = z.object({
  id: Id,
  projectId: Id,
  name: z.string(),
  description: z.string().nullable(),
  /** Step titles, in order (kept for older clients; `steps` carries the same steps with estimate and model). */
  subtasks: z.array(z.string()),
  /** The steps with their estimate and model; same order and length as `subtasks`. */
  steps: z.array(TemplateStepSchema),
  /** Names of the labels added to tasks created from the template (labels deleted since are left out). */
  labels: z.array(z.string()),
  /** Markdown description copied into tasks created from the template; null = none. */
  taskDescription: z.string().nullable(),
  /** Acceptance criteria texts added (unticked) to tasks created from the template. */
  criteria: z.array(z.string()),
  /** Parameters substituted as `{{name}}` in step titles, taskDescription and criteria on create. */
  params: z.array(TemplateParam),
  /** Verification checklist, appended after the steps as `Verify: ...` subtasks on create. */
  verification: z.array(z.string()),
  /** Priority of tasks created from the template; null = not set. */
  priority: PrioritySchema.nullable(),
  /** Estimate of tasks created from the template; null = not set. */
  estimate: EstimateSchema.nullable(),
  /**
   * Name of the app type tasks created from the template get (CONTRACT "App types"); null = none (an explicit
   * create_task app type wins). Absent on servers older than app types.
   */
  appType: z.string().nullish(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type TaskTemplate = z.infer<typeof TaskTemplateSchema>;

/** `POST /api/projects/:id/templates`. */
export const CreateTemplateInput = z.object({
  name: TemplateName,
  description: z.string().max(2000).optional(),
  subtasks: TemplateSteps,
  /** Label names (case-insensitive; must exist) added to tasks created from the template. */
  labels: LabelNames.optional(),
  /** Markdown description copied into tasks created from the template. */
  taskDescription: z.string().max(10000).optional(),
  /** Acceptance criteria texts added (unticked) to tasks created from the template. */
  criteria: CriteriaTexts.optional(),
  /** Priority of tasks created from the template (an explicit create_task priority wins). */
  priority: PrioritySchema.optional(),
  /** Estimate of tasks created from the template (an explicit create_task estimate wins). */
  estimate: EstimateSchema.optional(),
  /** App type name (case-insensitive; must exist) of tasks created from the template (an explicit one wins). */
  appType: AppTypeName.optional(),
  params: TemplateParams.optional(),
  verification: TemplateVerification.optional(),
});
export type CreateTemplateInput = z.infer<typeof CreateTemplateInput>;

/**
 * `PATCH /api/templates/:id`; `description` / `taskDescription` / `priority` / `estimate` / `appType`: `null` clears, omitted
 * keeps; `labels` / `criteria` replace (`[]` clears).
 */
export const UpdateTemplateInput = z.object({
  name: TemplateName.optional(),
  description: z.string().max(2000).nullable().optional(),
  subtasks: TemplateSteps.optional(),
  labels: LabelNames.optional(),
  taskDescription: z.string().max(10000).nullable().optional(),
  criteria: CriteriaTexts.optional(),
  priority: PrioritySchema.nullable().optional(),
  estimate: EstimateSchema.nullable().optional(),
  appType: AppTypeName.nullable().optional(),
  params: TemplateParams.optional(),
  verification: TemplateVerification.optional(),
});
export type UpdateTemplateInput = z.infer<typeof UpdateTemplateInput>;

/**
 * MCP `set_template` (upsert by name): `description` / `taskDescription` / `priority` / `estimate` omitted = keep,
 * `null` = clear; `labels` / `criteria` omitted = keep, given = replace (`[]` clears).
 */
export const SetTemplateInput = z.object({
  projectId: Id,
  name: TemplateName,
  description: z.string().max(2000).nullable().optional(),
  subtasks: TemplateSteps,
  labels: LabelNames.optional(),
  taskDescription: z.string().max(10000).nullable().optional(),
  criteria: CriteriaTexts.optional(),
  priority: PrioritySchema.nullable().optional(),
  estimate: EstimateSchema.nullable().optional(),
  /** App type name of tasks created from the template; omitted = keep, `null` = clear. */
  appType: AppTypeName.nullable().optional(),
  params: TemplateParams.optional(),
  verification: TemplateVerification.optional(),
});
export type SetTemplateInput = z.infer<typeof SetTemplateInput>;

// ---------------------------------------------------------------------------
// Milestones (named per-project groups of tasks, CONTRACT "Milestones")
// ---------------------------------------------------------------------------

/** Milestone name: free text, trimmed; unique per project case-insensitively. */
export const MilestoneName = z.string().trim().min(1).max(80);
/** Calendar date `YYYY-MM-DD` (no time zone); compared as a string. Same schema as the task `DueDate`. */
export const MilestoneDueDate = DueDate;

export const MilestoneSchema = z.object({
  id: Id,
  projectId: Id,
  name: z.string(),
  description: z.string().nullable(),
  /** Target date `YYYY-MM-DD`, or null. Informational only (no status rule depends on it). */
  dueDate: z.string().nullable(),
  /** The milestone's app type (CONTRACT "App types"), inherited by its tasks without their own; absent on older servers. */
  appTypeId: Id.nullish(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Milestone = z.infer<typeof MilestoneSchema>;

/** Live (non-deleted) tasks of the milestone, in total and by status. */
export const MilestoneTaskCountsSchema = z.object({
  total: z.number().int(),
  todo: z.number().int(),
  in_progress: z.number().int(),
  in_review: z.number().int(),
  done: z.number().int(),
  blocked: z.number().int(),
});
export type MilestoneTaskCounts = z.infer<typeof MilestoneTaskCountsSchema>;

/** Milestone as listed (`GET /api/projects/:id/milestones`): with its task counts. */
export const MilestoneWithCountsSchema = MilestoneSchema.extend({
  taskCounts: MilestoneTaskCountsSchema,
});
export type MilestoneWithCounts = z.infer<typeof MilestoneWithCountsSchema>;

/** `POST /api/projects/:id/milestones`. */
export const CreateMilestoneInput = z.object({
  name: MilestoneName,
  description: z.string().max(2000).optional(),
  dueDate: MilestoneDueDate.optional(),
  /** App type by id (CONTRACT "App types"). */
  appTypeId: Id.optional(),
  /** App type by name (case-insensitive); wins over `appTypeId`. */
  appType: AppTypeName.optional(),
});
export type CreateMilestoneInput = z.infer<typeof CreateMilestoneInput>;

/** `PATCH /api/milestones/:id`; `description: null` / `dueDate: null` clear them. */
export const UpdateMilestoneInput = z.object({
  name: MilestoneName.optional(),
  description: z.string().max(2000).nullable().optional(),
  dueDate: MilestoneDueDate.nullable().optional(),
  /** App type by id; `null` clears it. */
  appTypeId: Id.nullable().optional(),
  /** App type by name (case-insensitive); `null` clears it. Wins over `appTypeId`. */
  appType: AppTypeName.nullable().optional(),
});
export type UpdateMilestoneInput = z.infer<typeof UpdateMilestoneInput>;

/** MCP `set_milestone` (upsert by name): `description` / `dueDate` / `appType` omitted = keep, `null` = clear. */
export const SetMilestoneInput = z.object({
  projectId: Id,
  name: MilestoneName,
  description: z.string().max(2000).nullable().optional(),
  dueDate: MilestoneDueDate.nullable().optional(),
  /** App type name (case-insensitive; must exist); `null` clears it. */
  appType: AppTypeName.nullable().optional(),
});
export type SetMilestoneInput = z.infer<typeof SetMilestoneInput>;

/** Forecast risk against the due date (CONTRACT "Milestone forecast"). */
export const MILESTONE_RISKS = ['ok', 'at_risk', 'late'] as const;
export const MilestoneRiskSchema = z.enum(MILESTONE_RISKS);
export type MilestoneRisk = z.infer<typeof MilestoneRiskSchema>;

/** Fewer days of data than this make a forecast `uncertain`. */
export const FORECAST_MIN_DATA_DAYS = 3;
/** Velocity window (days). */
export const FORECAST_VELOCITY_DAYS = 7;

/** One day of the burn-down: `open` + `done` = `total` (tasks in the milestone at the end of that UTC day). */
export const MilestoneForecastPointSchema = z.object({
  date: z.iso.date(),
  total: z.number().int(),
  open: z.number().int(),
  done: z.number().int(),
});
export type MilestoneForecastPoint = z.infer<typeof MilestoneForecastPointSchema>;

/** Bucket size (minutes) of the intraday burn-down. */
export const FORECAST_INTRADAY_STEP_MINUTES = 30;
/** The intraday burn-down is only returned while the drawn range (start to max(now, end of the due day)) is at most this many hours. */
export const FORECAST_INTRADAY_MAX_HOURS = 48;

/** One 30-minute bucket of the intraday burn-down: counts at `at` (the bucket end, capped at now). */
export const MilestoneForecastIntradayPointSchema = z.object({
  at: Timestamp,
  total: z.number().int(),
  open: z.number().int(),
  done: z.number().int(),
});
export type MilestoneForecastIntradayPoint = z.infer<typeof MilestoneForecastIntradayPointSchema>;

/** `GET /api/milestones/:id/forecast`. */
export const MilestoneForecastSchema = z.object({
  milestoneId: Id,
  name: z.string(),
  dueDate: z.string().nullable(),
  /** Daily points from the day the milestone was created through today (UTC). */
  points: z.array(MilestoneForecastPointSchema),
  /** Ideal burn: open count at the first point down to 0 on the due date; null without a due date. */
  ideal: z.array(z.object({ date: z.iso.date(), open: z.number().int() })).nullable(),
  /**
   * 30-minute burn-down for short milestones (range <= FORECAST_INTRADAY_MAX_HOURS); null / absent otherwise. `ideal`
   * runs from the first bucket to the end of the due day (UTC).
   */
  intraday: z
    .object({
      stepMinutes: z.number().int(),
      points: z.array(MilestoneForecastIntradayPointSchema),
      ideal: z.array(z.object({ at: Timestamp, open: z.number().int() })).nullable(),
      /** End of the drawn range (end of the due day, or the last bucket when later). */
      to: Timestamp,
    })
    .nullable()
    .optional(),
  /** Tasks closed per day over the velocity window. */
  velocityPerDay: z.number(),
  /** Open tasks now. */
  open: z.number().int(),
  /** Linear projection `YYYY-MM-DD`; today when nothing is open; null without throughput. */
  etaDate: z.string().nullable(),
  risk: MilestoneRiskSchema,
  /** True when fewer than FORECAST_MIN_DATA_DAYS days of data back the numbers. */
  uncertain: z.boolean(),
  generatedAt: Timestamp,
});
export type MilestoneForecast = z.infer<typeof MilestoneForecastSchema>;

/** Compact forecast fields (MCP `list_milestones`, overview tile). */
export const MilestoneForecastSummarySchema = MilestoneForecastSchema.pick({
  etaDate: true,
  risk: true,
  uncertain: true,
});
export type MilestoneForecastSummary = z.infer<typeof MilestoneForecastSummarySchema>;

// ---------------------------------------------------------------------------
// Sprints (time boxes per project: planned -> active -> completed, CONTRACT "Sprints")
// ---------------------------------------------------------------------------

export const SPRINT_STATES = ['planned', 'active', 'completed'] as const;
export const SprintStateSchema = z.enum(SPRINT_STATES);
export type SprintState = z.infer<typeof SprintStateSchema>;

/** Length of a sprint created without an end date (days, start day included). */
export const SPRINT_DEFAULT_DAYS = 14;
/** Max sprints per project (all states). */
export const MAX_SPRINTS_PER_PROJECT = 200;
/** Names a sprint cannot have: they are filter values (`sprint=none|active`) or mean "no sprint". */
export const SPRINT_RESERVED_NAMES = ['none', 'active', 'backlog'] as const;

/** Sprint name: free text, trimmed; unique per project case-insensitively; not a reserved name (case-insensitive). */
export const SprintName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((n) => !(SPRINT_RESERVED_NAMES as readonly string[]).includes(n.toLowerCase()), {
    message: `sprint name cannot be ${SPRINT_RESERVED_NAMES.join(' / ')}`,
  });
/** Sprint start / end date `YYYY-MM-DD` (no time zone); compared as a string. */
export const SprintDate = z.iso.date();
/** A sprint by name (case-insensitive), or `active` for the project's active sprint (task create / update). */
export const SprintRef = z.string().trim().min(1).max(80);

/**
 * Task counts and estimate sums of a sprint: its live tasks (deleted excluded, archived included). Minutes via
 * `estimateMinutes` (sizes through ESTIMATE_SIZE_MINUTES); unestimated tasks count only in the counts.
 */
export const SprintStatsSchema = z.object({
  total: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  /** total - done (status != done). */
  open: z.number().int().nonnegative(),
  /** Sum of the estimates of all tasks. */
  estimatedMinutes: z.number().int().nonnegative(),
  /** Sum of the estimates of the done tasks (velocity). */
  doneMinutes: z.number().int().nonnegative(),
  /** Tasks without an estimate. */
  unestimated: z.number().int().nonnegative(),
});
export type SprintStats = z.infer<typeof SprintStatsSchema>;

/** What `complete` does with the open tasks: to the backlog, keep them in the completed sprint, or move them. */
export const SPRINT_CARRY_OVER = ['backlog', 'keep', 'move'] as const;
export const SprintCarryOverSchema = z.enum(SPRINT_CARRY_OVER);
export type SprintCarryOver = z.infer<typeof SprintCarryOverSchema>;

/** Stats snapshot frozen at completion (taken before the open tasks are carried over). */
export const SprintCompletedStatsSchema = SprintStatsSchema.extend({
  /** Open tasks at completion. */
  carriedOver: z.number().int().nonnegative(),
  openTasks: SprintCarryOverSchema,
  /** The sprint the open tasks moved to (`openTasks: move`), else null. */
  toSprintId: Id.nullable(),
});
export type SprintCompletedStats = z.infer<typeof SprintCompletedStatsSchema>;

export const SprintSchema = z.object({
  id: Id,
  projectId: Id,
  name: z.string(),
  goal: z.string().nullable(),
  /** `YYYY-MM-DD`. */
  startDate: z.string(),
  /** `YYYY-MM-DD`, >= startDate. */
  endDate: z.string(),
  state: SprintStateSchema,
  startedAt: Timestamp.nullable(),
  completedAt: Timestamp.nullable(),
  /** Planned capacity in hours; null = unset. Optional for old payloads, the server always sends it. */
  capacityHours: z.number().positive().max(10000).nullable().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Sprint = z.infer<typeof SprintSchema>;

/**
 * Sprint as listed (`GET /api/projects/:id/sprints`): `stats` are live for planned / active sprints and the frozen
 * snapshot for completed ones; `completedStats` is the snapshot (null until completed).
 */
export const SprintWithStatsSchema = SprintSchema.extend({
  stats: SprintStatsSchema,
  completedStats: SprintCompletedStatsSchema.nullable(),
});
export type SprintWithStats = z.infer<typeof SprintWithStatsSchema>;

/** `POST /api/projects/:id/sprints`; dates default (CONTRACT "Sprints"); `endDate` >= `startDate`. */
export const CreateSprintInput = z
  .object({
    name: SprintName,
    goal: z.string().max(2000).optional(),
    startDate: SprintDate.optional(),
    endDate: SprintDate.optional(),
    capacityHours: z.number().positive().max(10000).optional(),
  })
  .refine((s) => s.startDate === undefined || s.endDate === undefined || s.endDate >= s.startDate, {
    message: 'endDate must not be before startDate',
    path: ['endDate'],
  });
export type CreateSprintInput = z.infer<typeof CreateSprintInput>;

/** `PATCH /api/sprints/:id`; `goal: null` clears it. Planned / active sprints only (completed = read-only). */
export const UpdateSprintInput = z.object({
  name: SprintName.optional(),
  goal: z.string().max(2000).nullable().optional(),
  startDate: SprintDate.optional(),
  endDate: SprintDate.optional(),
  /** `null` clears the capacity. */
  capacityHours: z.number().positive().max(10000).nullable().optional(),
});
export type UpdateSprintInput = z.infer<typeof UpdateSprintInput>;

/** `POST /api/sprints/:id/complete`: `move` needs `toSprintId` (a planned sprint of the same project). */
export const CompleteSprintInput = z
  .object({
    openTasks: SprintCarryOverSchema,
    toSprintId: Id.optional(),
  })
  .refine((c) => c.openTasks !== 'move' || c.toSprintId !== undefined, {
    message: 'toSprintId is required when openTasks is move',
    path: ['toSprintId'],
  });
export type CompleteSprintInput = z.infer<typeof CompleteSprintInput>;

/** `POST /api/sprints/:id/complete` result: the completed sprint and the ids of the tasks moved out of it. */
export const CompleteSprintResultSchema = z.object({
  sprint: SprintWithStatsSchema,
  moved: z.array(Id),
});
export type CompleteSprintResult = z.infer<typeof CompleteSprintResultSchema>;

/**
 * MCP `set_sprint` (upsert by name): `goal` / `capacityHours` omitted = keep, `null` = clear; `start: true` starts it.
 */
export const SetSprintInput = z.object({
  projectId: Id,
  name: SprintName,
  goal: z.string().max(2000).nullable().optional(),
  startDate: SprintDate.optional(),
  endDate: SprintDate.optional(),
  start: z.boolean().optional(),
  /** Planned capacity in hours (> 0, <= 10000); `null` clears it. */
  capacityHours: z.number().positive().max(10000).nullable().optional(),
});
export type SetSprintInput = z.infer<typeof SetSprintInput>;

// ---------------------------------------------------------------------------
// Recurring tasks (per-project cron schedules that create a task per run, CONTRACT "Recurring tasks")
// ---------------------------------------------------------------------------

/** Schedule name: free text, trimmed; unique per project case-insensitively. */
export const ScheduleName = z.string().trim().min(1).max(80);
/** Max chars of a schedule's task title: the run date ` YYYY-MM-DD` is appended (tasks allow 300). */
export const SCHEDULE_TITLE_MAX = 280;
/** Time zone of a schedule created without one. */
export const DEFAULT_SCHEDULE_TIMEZONE = 'UTC';
/** Next runs shown by the Settings preview. */
export const SCHEDULE_PREVIEW_RUNS = 3;
/** Consecutive failed runs after which the scheduler disables a schedule (activity `schedule.disabled`). */
export const SCHEDULE_AUTO_DISABLE_AFTER = 10;
/** Retry delay after the first failed run; it doubles per further failure up to SCHEDULE_RETRY_MAX_MS. */
export const SCHEDULE_RETRY_BASE_MS = 60_000;
/** Cap of the retry delay of a failing schedule. */
export const SCHEDULE_RETRY_MAX_MS = 60 * 60_000;

/** 5-field cron expression or `@` macro (see `parseCron`) that fires at least once. */
export const CronExpression = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .superRefine((value, ctx) => {
    const problem = cronProblem(value);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });
/** IANA time zone name, e.g. `UTC` or `Europe/Warsaw`. */
export const TimeZoneName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(isValidTimeZone, { message: 'Unknown time zone (use an IANA name such as UTC or Europe/Warsaw)' });
export const ScheduleTitle = z.string().trim().min(1).max(SCHEDULE_TITLE_MAX);

export const ScheduleSchema = z.object({
  id: Id,
  projectId: Id,
  name: z.string(),
  cron: z.string(),
  timezone: z.string(),
  /** Task title; each run appends its date (` YYYY-MM-DD` in `timezone`). */
  title: z.string(),
  description: z.string().nullable(),
  /** Template whose steps each task gets; null = none (also after the template was deleted). */
  templateId: Id.nullable(),
  template: z.string().nullable(),
  /** Milestone each task is filed under; null = none (also after the milestone was deleted). */
  milestoneId: Id.nullable(),
  milestone: z.string().nullable(),
  /** Names of the labels each task gets (labels deleted since are left out). */
  labels: z.array(z.string()),
  enabled: z.boolean(),
  /** Scheduled runs that failed in a row (reset by a successful run or re-enabling); 0 = healthy. */
  consecutiveFailures: z.number().int(),
  /** The error of the last failed run while `consecutiveFailures > 0`, else null. */
  lastError: z.string().nullable(),
  /** When the last failed run happened while `consecutiveFailures > 0`, else null. */
  lastFailedAt: Timestamp.nullable(),
  /** When the last task was created (scheduled or "run now"), else null. */
  lastRunAt: Timestamp.nullable(),
  /** The next scheduled run; null while disabled (or when the expression never fires again). */
  nextRunAt: Timestamp.nullable(),
  /** The task the last run created (null once it is purged). */
  lastTaskId: Id.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Schedule = z.infer<typeof ScheduleSchema>;

/** `POST /api/projects/:id/schedules`; template / milestone / labels by name (case-insensitive). */
export const CreateScheduleInput = z.object({
  name: ScheduleName,
  cron: CronExpression,
  timezone: TimeZoneName.optional(),
  title: ScheduleTitle,
  description: z.string().max(10000).optional(),
  template: TemplateName.optional(),
  milestone: MilestoneName.optional(),
  /** Label names (case-insensitive; must exist) each task gets. */
  labels: LabelNames.optional(),
  enabled: z.boolean().optional(),
});
export type CreateScheduleInput = z.infer<typeof CreateScheduleInput>;

/** `PATCH /api/schedules/:id`; `null` clears description / template / milestone; `labels` replaces. */
export const UpdateScheduleInput = z.object({
  name: ScheduleName.optional(),
  cron: CronExpression.optional(),
  timezone: TimeZoneName.optional(),
  title: ScheduleTitle.optional(),
  description: z.string().max(10000).nullable().optional(),
  template: TemplateName.nullable().optional(),
  milestone: MilestoneName.nullable().optional(),
  /** Replaces the label names (`[]` clears). */
  labels: LabelNames.optional(),
  enabled: z.boolean().optional(),
});
export type UpdateScheduleInput = z.infer<typeof UpdateScheduleInput>;

/** MCP `set_schedule` (upsert by name): omitted = keep, `null` = clear; a new schedule needs `cron` and `title`. */
export const SetScheduleInput = UpdateScheduleInput.omit({ name: true }).extend({ projectId: Id, name: ScheduleName });
export type SetScheduleInput = z.infer<typeof SetScheduleInput>;

/** `POST /api/schedules/:id/run`: the schedule after the run and the created task. */
export const ScheduleRunResultSchema = z.object({ schedule: ScheduleSchema, taskId: Id });
export type ScheduleRunResult = z.infer<typeof ScheduleRunResultSchema>;

// ---------------------------------------------------------------------------
// Decision log (per-project ADRs next to the project notes, CONTRACT "Decision log")
// ---------------------------------------------------------------------------

/**
 * `proposed` (an agent's or the human's draft) -> `accepted` | `rejected` (the human decides); `accepted` ->
 * `superseded` when a decision that supersedes it is accepted. Only accepted decisions reach register_agent.
 */
export const DECISION_STATUSES = ['proposed', 'accepted', 'rejected', 'superseded'] as const;
export const DecisionStatusSchema = z.enum(DECISION_STATUSES);
export type DecisionStatus = z.infer<typeof DecisionStatusSchema>;

/** Limits of a decision's texts. */
export const DECISION_TITLE_MAX = 200;
export const DECISION_TEXT_MAX = 5000;
/** One accepted decision's line in the register_agent short form is clipped to this many chars. */
export const DECISION_LINE_MAX = 240;
/**
 * When the project notes and the accepted decisions do not both fit into PROJECT_NOTES_SHORT_MAX, the decisions
 * keep at least this many chars of it (or all they need when less) and the notes get the rest.
 */
export const DECISIONS_SHORT_MIN = 500;

/** A vote on a proposed decision (CONTRACT "Decision log", Votes); advisory, the human still accepts or rejects. */
export const DECISION_VOTES = ['for', 'against'] as const;
export const DecisionVoteSchema = z.enum(DECISION_VOTES);
export type DecisionVote = z.infer<typeof DecisionVoteSchema>;

/** Who cast a vote: an agent (agentId) or a user (user id; the anonymous UI owner votes as `ui`). */
export const DECISION_VOTER_KINDS = ['agent', 'user'] as const;
export const DecisionVoterKindSchema = z.enum(DECISION_VOTER_KINDS);
export type DecisionVoterKind = z.infer<typeof DecisionVoterKindSchema>;

/**
 * `Decision.votes`: the tally and the caller's own vote. `mine` = the vote of the agent of `x-awm-agent-id` / the MCP
 * `agentId`, else of the request user, else of the anonymous UI owner; null = the caller has not voted.
 */
export const DecisionVoteCountsSchema = z.object({
  for: z.number().int().min(0),
  against: z.number().int().min(0),
  mine: DecisionVoteSchema.nullable(),
});
export type DecisionVoteCounts = z.infer<typeof DecisionVoteCountsSchema>;

/** Limits of a standing grant's texts. */
export const GRANT_TOPIC_MAX = 80;
export const GRANT_LIMITS_MAX = 1000;
const GrantTopic = z.string().trim().min(1).max(GRANT_TOPIC_MAX);

/** `Decision.grant`: the owner's standing consent on `topic` (CONTRACT "Standing grants"). */
export const DecisionGrantSchema = z.object({
  topic: z.string(),
  /** What the consent is limited to, as text; null = no limits given. */
  limits: z.string().nullable(),
  validUntil: Timestamp,
  revokedAt: Timestamp.nullable(),
  /** Accepted, not revoked and not expired when the server read it. */
  live: z.boolean(),
});
export type DecisionGrant = z.infer<typeof DecisionGrantSchema>;

export const DecisionSchema = z.object({
  id: Id,
  projectId: Id,
  /** Sequential per project, from 1 (shown as `ADR-<number>`). */
  number: z.number().int().min(1),
  title: z.string(),
  /** Why the decision is needed (Markdown), or null. */
  context: z.string().nullable(),
  /** What was decided (Markdown). */
  decision: z.string(),
  /** What follows from it (Markdown), or null. */
  consequences: z.string().nullable(),
  status: DecisionStatusSchema,
  /** The accepted decision this one replaces once accepted, else null. */
  supersedesId: Id.nullable(),
  supersedesNumber: z.number().int().nullable(),
  /** The decision that replaced this one (status `superseded`), else null. */
  supersededById: Id.nullable(),
  supersededByNumber: z.number().int().nullable(),
  /** The task the decision came from, else null (cleared when the task is purged). */
  taskId: Id.nullable(),
  taskTitle: z.string().nullable(),
  /** Author; null = the human (UI). */
  agentId: Id.nullable(),
  agentName: z.string().nullable(),
  /** The named user of a human-written row (CONTRACT "Users"); null = an agent or an anonymous UI. */
  userId: Id.nullable(),
  userName: z.string().nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  /** When it was accepted or rejected; null while proposed. */
  decidedAt: Timestamp.nullable(),
  /** Vote tally (for / against) and the caller's own vote; always filled by the server. */
  votes: DecisionVoteCountsSchema,
  /** Set on a standing grant; null = an ordinary decision. */
  grant: DecisionGrantSchema.nullable().default(null),
});
export type Decision = z.infer<typeof DecisionSchema>;

/** One voter of a decision (`GET /api/decisions/:id/votes`), oldest vote first. */
export const DecisionVoterSchema = z.object({
  voterKind: DecisionVoterKindSchema,
  /** The agentId, the user id, or `ui` for the anonymous UI owner. */
  voterId: Id,
  /** Agent or user name at vote time; null for the anonymous UI owner. */
  voterName: z.string().nullable(),
  vote: DecisionVoteSchema,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type DecisionVoter = z.infer<typeof DecisionVoterSchema>;

/** `PUT /api/decisions/:id/vote`: cast or change the caller's vote (only while the decision is `proposed`). */
export const DecisionVoteInput = z.object({ vote: DecisionVoteSchema });
export type DecisionVoteInput = z.infer<typeof DecisionVoteInput>;

/** MCP `vote_decision`: vote on ADR-<number> of a project; `none` withdraws the agent's vote. */
export const VoteDecisionInput = z.object({
  projectId: Id,
  number: z.number().int().min(1),
  vote: z.enum(['for', 'against', 'none']),
});
export type VoteDecisionInput = z.infer<typeof VoteDecisionInput>;

const DecisionTitle = z.string().trim().min(1).max(DECISION_TITLE_MAX);
const DecisionText = z.string().trim().min(1).max(DECISION_TEXT_MAX);
const DecisionOptionalText = z.string().trim().max(DECISION_TEXT_MAX);

/** MCP `propose_decision`: always created `proposed`; `supersedes` = the number of an accepted decision. */
export const ProposeDecisionInput = z.object({
  projectId: Id,
  title: DecisionTitle,
  context: DecisionOptionalText.optional(),
  decision: DecisionText,
  consequences: DecisionOptionalText.optional(),
  taskId: Id.optional(),
  supersedes: z.number().int().min(1).optional(),
});
export type ProposeDecisionInput = z.infer<typeof ProposeDecisionInput>;

/** `POST /api/projects/:id/decisions`: the human may record a decision as `accepted` right away. */
export const CreateDecisionInput = z.object({
  title: DecisionTitle,
  context: DecisionOptionalText.optional(),
  decision: DecisionText,
  consequences: DecisionOptionalText.optional(),
  taskId: Id.optional(),
  /** The accepted decision (id) this one replaces. */
  supersedesId: Id.optional(),
  status: z.enum(['proposed', 'accepted']).optional(),
});
export type CreateDecisionInput = z.infer<typeof CreateDecisionInput>;

/** `POST /api/projects/:id/grants` (humans only). */
export const CreateGrantInput = z.object({
  /** Default: the topic of `questionId`. */
  topic: GrantTopic.optional(),
  limits: z.string().trim().max(GRANT_LIMITS_MAX).optional(),
  /** UTC, in the future. */
  validUntil: z.string().datetime(),
  /** The question the grant comes from. */
  questionId: Id.optional(),
});
export type CreateGrantInput = z.infer<typeof CreateGrantInput>;

/**
 * `PATCH /api/decisions/:id`: text edits (not on an accepted decision, which is locked: 409; `''` / `null` clears `context` / `consequences`, `taskId: null`
 * unlinks the task) and the human's verdict on a proposed decision (`status: accepted | rejected`).
 */
export const UpdateDecisionInput = z.object({
  title: DecisionTitle.optional(),
  context: DecisionOptionalText.nullable().optional(),
  decision: DecisionText.optional(),
  consequences: DecisionOptionalText.nullable().optional(),
  taskId: Id.nullable().optional(),
  status: z.enum(['accepted', 'rejected']).optional(),
});
export type UpdateDecisionInput = z.infer<typeof UpdateDecisionInput>;

const emptyAsUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

/** `GET /api/projects/:id/decisions?status=&taskId=&grants=` (and MCP `list_decisions` `status`). */
export const ListDecisionsQuery = z.object({
  status: z.preprocess(emptyAsUndefined, DecisionStatusSchema.optional()),
  taskId: z.preprocess(emptyAsUndefined, Id.optional()),
  /** Only standing grants: all of them, or the live ones. */
  grants: z.preprocess(emptyAsUndefined, z.enum(['all', 'live']).optional()),
});
export type ListDecisionsQuery = z.infer<typeof ListDecisionsQuery>;

/** Short form of the accepted decisions (`register_agent` decisions): one line per decision, newest first. */
export const ProjectDecisionsShortSchema = z.object({
  /** `ADR-<n> <title>: <decision>` lines (each clipped to DECISION_LINE_MAX chars), joined with `\n`. */
  text: z.string(),
  /** True when lines were left out: call list_decisions for the rest. */
  truncated: z.boolean(),
  /** Number of accepted decisions in the project. */
  count: z.number().int(),
});
export type ProjectDecisionsShort = z.infer<typeof ProjectDecisionsShortSchema>;

/** `ADR-<number>`. */
export const decisionLabel = (number: number): string => `ADR-${number}`;

/** The register_agent line of one accepted decision: `ADR-<n> <title>: <decision>` (whitespace collapsed, clipped). */
export function decisionLine(
  d: Pick<Decision, 'number' | 'title' | 'decision'>,
  max: number = DECISION_LINE_MAX,
): string {
  const line = `${decisionLabel(d.number)} ${d.title}: ${d.decision}`.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * register_agent's combined short form of the project notes and the accepted decisions: together at most `max`
 * chars of text. Both fit: both whole. Otherwise the decisions get what the notes leave, but at least
 * DECISIONS_SHORT_MIN (or all they need when less), and the notes get the rest (shortenProjectNotes). Decision lines
 * are taken whole, in the given order (newest first), while they fit. `lines` = the lines of all accepted decisions.
 */
export function shortenNotesAndDecisions(
  notes: string | null,
  lines: string[],
  max: number = PROJECT_NOTES_SHORT_MAX,
): {
  notes: { text: string; truncated: boolean } | null;
  decisions: { text: string; truncated: boolean } | null;
} {
  const notesText = notes ? notes : null;
  let decisions: { text: string; truncated: boolean } | null = null;
  if (lines.length > 0) {
    const full = lines.join('\n').length;
    const budget = Math.min(full, Math.max(max - (notesText?.length ?? 0), DECISIONS_SHORT_MIN));
    const shown: string[] = [];
    let used = 0;
    for (const line of lines) {
      const cost = line.length + (shown.length > 0 ? 1 : 0);
      if (used + cost > budget) break;
      shown.push(line);
      used += cost;
    }
    decisions = { text: shown.join('\n'), truncated: shown.length < lines.length };
  }
  const notesBudget = max - (decisions?.text.length ?? 0);
  return { notes: notesText === null ? null : shortenProjectNotes(notesText, notesBudget), decisions };
}

// ---------------------------------------------------------------------------
// Note entries and task documents (CONTRACT "Note entries", "Documents")
// ---------------------------------------------------------------------------

/** Max UTF-8 bytes of one document's content (REST / the plugin script `awm-doc.mjs`). */
export const DOCUMENT_MAX_BYTES = 262_144;
/** Max chars of `attach_document` content over MCP; longer files go through the plugin script. */
export const DOCUMENT_MCP_MAX_CHARS = 20_000;
/** Previous versions kept per document; older ones are pruned. */
export const DOCUMENT_VERSIONS_KEPT = 20;
/** Newest note entries embedded in TaskDetail (`noteEntriesTotal` counts all of them). */
export const NOTE_ENTRIES_IN_DETAIL = 100;
/** `GET /api/tasks/:id/note-entries` default / max `limit`. */
export const NOTE_ENTRIES_PAGE_DEFAULT = 50;
export const NOTE_ENTRIES_PAGE_MAX = 200;

/** UTF-8 byte length of `text` (a lone surrogate counts 3 bytes, as TextEncoder writes U+FFFD); runs anywhere. */
export function utf8Bytes(text: string): number {
  let n = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}

/**
 * Document name: a file name ending in `.md` (case-insensitive), 1-120 chars after trimming. No path separators,
 * none of the characters Windows forbids in file names (`:*?"<>|`) and no control characters: the name is sent
 * back in a `Content-Disposition` header (`?raw=1`).
 */
export const DocumentName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(
    /^[^/\\:*?"<>|\x00-\x1f\x7f]+\.md$/i,
    'name must be a file name ending in .md (no path, no control characters)',
  );

/** One note written by add_note / a release_task note / `POST /api/tasks/:id/notes` (one row per call). */
export const NoteEntrySchema = z.object({
  id: Id,
  taskId: Id,
  /** null = a task-level entry. */
  subtaskId: Id.nullable(),
  /** Markdown. */
  body: z.string(),
  /** Author; null = the human (UI). */
  agentId: Id.nullable(),
  agentName: z.string().nullable(),
  /** The named user who wrote a human entry (CONTRACT "Users"); null = an agent or an anonymous UI. */
  userId: Id.nullable(),
  userName: z.string().nullable(),
  createdAt: Timestamp,
});
export type NoteEntry = z.infer<typeof NoteEntrySchema>;

// ---------------------------------------------------------------------------
// Comments (CONTRACT "Comments")
// ---------------------------------------------------------------------------

/** Max chars of a comment body (Markdown). */
export const COMMENT_BODY_MAX = 20_000;
/** Max mentions resolved per comment (`parseMentions` keeps the first ones). */
export const COMMENT_MENTIONS_MAX = 20;
/** Max `@tokens` that matched nobody reported per comment (`parseMentions().unresolved`). */
export const COMMENT_UNRESOLVED_MAX = 10;
/** Newest not-deleted comments embedded in TaskDetail (`commentsTotal` counts all not-deleted ones). */
export const COMMENTS_IN_DETAIL = 10;
/** `GET /api/tasks/:id/comments` default / max `limit`. */
export const COMMENTS_PAGE_DEFAULT = 50;
export const COMMENTS_PAGE_MAX = 200;
/** Max chars of the comment excerpt in activity payloads, hints and notifications (longer ones end with `…`). */
export const COMMENT_EXCERPT_MAX = 200;

/** What an `@mention` points at: a named user or an agent. */
export const MENTION_KINDS = ['user', 'agent'] as const;
export const MentionKindSchema = z.enum(MENTION_KINDS);
export type MentionKind = z.infer<typeof MentionKindSchema>;

/** One resolved `@mention` (the name as it was when the comment was written). */
export const MentionRefSchema = z.object({
  kind: MentionKindSchema,
  id: Id,
  name: z.string(),
});
export type MentionRef = z.infer<typeof MentionRefSchema>;

/** One comment of a task's discussion thread. A deleted comment stays as a placeholder (`body` '', `deletedAt` set). */
export const CommentSchema = z.object({
  id: Id,
  taskId: Id,
  /** The thread root this comment replies to (one level: a root is never a reply); null = a top-level comment. */
  parentCommentId: Id.nullable(),
  /** Markdown; '' once deleted. */
  body: z.string(),
  /** Agent author; null = a human. */
  agentId: Id.nullable(),
  agentName: z.string().nullable(),
  /** The named user who wrote it (CONTRACT "Users"); all three author ids null = the anonymous local owner. */
  userId: Id.nullable(),
  userName: z.string().nullable(),
  createdAt: Timestamp,
  /** Last edit by the author; null = never edited. */
  editedAt: Timestamp.nullable(),
  /** Soft delete by the author or an admin; null = live. */
  deletedAt: Timestamp.nullable(),
  /** Users and agents mentioned in the body (empty once deleted). */
  mentions: z.array(MentionRefSchema),
  /** Reactions per emoji, in REACTION_EMOJIS order; only emoji with at least one reaction. */
  reactions: z.array(ReactionSummarySchema),
});
export type Comment = z.infer<typeof CommentSchema>;

/** `GET /api/tasks/:id/comments` response: newest first; `total` counts the not-deleted comments of the task. */
export const CommentsPageSchema = z.object({ comments: z.array(CommentSchema), total: z.number().int() });
export type CommentsPage = z.infer<typeof CommentsPageSchema>;

const CommentBody = z.string().trim().min(1).max(COMMENT_BODY_MAX);

/** `POST /api/tasks/:id/comments` / add_comment. */
export const AddCommentInput = z.object({
  body: CommentBody,
  /** Reply to this top-level comment of the same task (MCP `replyTo`). */
  parentCommentId: Id.optional(),
});
export type AddCommentInput = z.infer<typeof AddCommentInput>;

/** `PATCH /api/comments/:id` / edit_comment (the author only). */
export const EditCommentInput = z.object({ body: CommentBody });
export type EditCommentInput = z.infer<typeof EditCommentInput>;

/**
 * `GET /api/tasks/:id/comments`: newest first. Paging: `beforeId` = the oldest comment loaded so far (exclusive; exact
 * also for comments of the same millisecond).
 */
export const ListCommentsQuery = z.object({
  beforeId: Id.optional(),
  limit: z.coerce.number().int().min(1).max(COMMENTS_PAGE_MAX).default(COMMENTS_PAGE_DEFAULT),
});
export type ListCommentsQuery = z.output<typeof ListCommentsQuery>;

/** `GET /api/projects/:id/mentionables`: who can be `@mentioned` (composer suggestions). */
export const MentionableSchema = MentionRefSchema.extend({
  /** A short hint next to the name: the user's role, or the agent's role / "stale". */
  detail: z.string().nullable(),
});
export type Mentionable = z.infer<typeof MentionableSchema>;

/** add_comment result (MCP): the comment plus the `@tokens` that matched nobody. */
export const AddCommentResultSchema = CommentSchema.extend({ unresolvedMentions: z.array(z.string()) });
export type AddCommentResult = z.infer<typeof AddCommentResultSchema>;

/** `parseMentions` result: resolved mentions in order of appearance, and the `@tokens` that matched no candidate. */
export interface ParsedMentions {
  mentions: MentionRef[];
  unresolved: string[];
}

/**
 * Fenced code blocks (``` or ~~~ up to the closing fence, else to the end of the text; a backtick fence line has no
 * other backticks, as in CommonMark) and inline code spans (a backtick run closed by a run of the same length).
 */
const FENCED_CODE_RE =
  /^ {0,3}(`{3,}(?=[^`\n]*$)|~{3,})[^\n]*(?:(?:\n[\s\S]*?)?\n {0,3}\1[`~]*[ \t]*(?=\n|$)|[\s\S]*$)/gm;
const INLINE_CODE_RE = /(`+)[\s\S]*?(?<!`)\1(?!`)/g;
/** A char that glues an `@` to the word before it (so `a@b.com` is no mention). */
const MENTION_GLUE_BEFORE_RE = /[\p{L}\p{N}._-]/u;
/** A char that continues a name after the match (so `@bob` matches neither `@bobby` nor `@bob/sub-1`). */
const MENTION_GLUE_AFTER_RE = /[\p{L}\p{N}_/-]/u;
const TRAILING_PUNCT_RE = /[.,;:!?)\]}"'”’»]+$/u;

/**
 * Finds the `@mentions` of `body` among `candidates` (pure; CONTRACT "Comments"). Code (fenced blocks, inline spans)
 * is ignored. An `@` counts at the start or after a char outside `[\p{L}\p{N}._-]`; the mention is the longest
 * candidate name (case-insensitive) the text after it starts with, followed by the end or a char outside
 * `[\p{L}\p{N}_/-]`, so names with spaces or `/` work without markup. A user and an agent with the same name are both
 * mentioned. Mentions are deduped in order and capped at COMMENT_MENTIONS_MAX; `unresolved` holds up to
 * COMMENT_UNRESOLVED_MAX distinct `@tokens` (trailing punctuation dropped) that matched nobody.
 */
export function parseMentions(body: string, candidates: readonly MentionRef[]): ParsedMentions {
  const text = body.replace(FENCED_CODE_RE, ' ').replace(INLINE_CODE_RE, ' ');
  const named = candidates
    .map((ref) => {
      const name = ref.name.trim();
      return { ref, len: name.length, lower: name.toLowerCase() };
    })
    .filter((c) => c.len > 0)
    .sort((a, b) => b.len - a.len);
  const mentions: MentionRef[] = [];
  const seen = new Set<string>();
  const unresolved: string[] = [];
  const seenUnresolved = new Set<string>();
  let at = text.indexOf('@');
  while (at !== -1) {
    let next = at + 1;
    const before = at > 0 ? text[at - 1]! : '';
    if (!before || !MENTION_GLUE_BEFORE_RE.test(before)) {
      const rest = text.slice(at + 1);
      let matchLen = 0;
      for (const c of named) {
        if (matchLen && c.len < matchLen) break;
        if (rest.slice(0, c.len).toLowerCase() !== c.lower) continue;
        const after = rest[c.len];
        if (after !== undefined && MENTION_GLUE_AFTER_RE.test(after)) continue;
        matchLen = c.len;
        const key = `${c.ref.kind}:${c.ref.id}`;
        if (!seen.has(key) && mentions.length < COMMENT_MENTIONS_MAX) {
          seen.add(key);
          mentions.push(c.ref);
        }
      }
      if (matchLen) next = at + 1 + matchLen;
      else {
        const token = (/^[^\s@]+/.exec(rest)?.[0] ?? '').replace(TRAILING_PUNCT_RE, '');
        const lower = token.toLowerCase();
        if (token && !seenUnresolved.has(lower) && unresolved.length < COMMENT_UNRESOLVED_MAX) {
          seenUnresolved.add(lower);
          unresolved.push(`@${token}`);
        }
      }
    }
    at = text.indexOf('@', next);
  }
  return { mentions, unresolved };
}

/** A document's metadata (lists, TaskDetail, attach results). Never carries the content. */
export const DocumentMetaSchema = z.object({
  id: Id,
  taskId: Id,
  /** null = attached to the task itself. */
  subtaskId: Id.nullable(),
  name: z.string(),
  /** UTF-8 bytes of the content. */
  size: z.number().int(),
  /** 1 for the first upload, +1 per re-upload with different content under the same name. */
  version: z.number().int(),
  /** Who wrote this version; null = the human (UI). */
  agentId: Id.nullable(),
  agentName: z.string().nullable(),
  /** The named user of a human-written row (CONTRACT "Users"); null = an agent or an anonymous UI. */
  userId: Id.nullable(),
  userName: z.string().nullable(),
  createdAt: Timestamp,
  /** When this version was written. */
  updatedAt: Timestamp,
});
export type DocumentMeta = z.infer<typeof DocumentMetaSchema>;

/** `get_document` / `GET /api/documents/:id`: a version's metadata plus its Markdown. */
export const TaskDocumentSchema = DocumentMetaSchema.extend({ content: z.string() });
export type TaskDocument = z.infer<typeof TaskDocumentSchema>;

/** Document content one `get_document` call returns: Claude Code saves a result over 50,000 chars to a file. */
export const DOCUMENT_GET_DEFAULT_CHARS = 20_000;
export const DOCUMENT_GET_MAX_CHARS = 45_000;

/** MCP `get_document` input: a version plus an optional slice (`offset` / `maxChars`, in JS string chars). */
export const GetDocumentMcpInput = z.object({
  documentId: Id,
  version: z.number().int().min(1).optional(),
  offset: z.number().int().min(0).default(0),
  maxChars: z.number().int().min(1).max(DOCUMENT_GET_MAX_CHARS).default(DOCUMENT_GET_DEFAULT_CHARS),
});
export type GetDocumentMcpInput = z.infer<typeof GetDocumentMcpInput>;

/** MCP `get_document` result: the document's metadata with `content` = the requested slice. */
export const DocumentChunkSchema = TaskDocumentSchema.extend({
  offset: z.number().int(),
  /** Length of the whole content in JS chars. */
  totalChars: z.number().int(),
  truncated: z.boolean(),
  /** Pass as `offset` to read on; null when the slice reaches the end. */
  nextOffset: z.number().int().nullable(),
});
export type DocumentChunk = z.infer<typeof DocumentChunkSchema>;

/** One entry of `GET /api/documents/:id/versions`(newest first, the current version included). */
export const DocumentVersionMetaSchema = z.object({
  version: z.number().int(),
  size: z.number().int(),
  agentId: Id.nullable(),
  agentName: z.string().nullable(),
  /** The named user of a human-written row (CONTRACT "Users"); null = an agent or an anonymous UI. */
  userId: Id.nullable(),
  userName: z.string().nullable(),
  /** When this version was written. */
  createdAt: Timestamp,
});
export type DocumentVersionMeta = z.infer<typeof DocumentVersionMetaSchema>;

/** `POST /api/tasks/:id/documents`: the same `name` on the same task / subtask stores a new version. */
export const AttachDocumentInput = z.object({
  name: DocumentName,
  content: z
    .string()
    .min(1)
    .refine((s) => utf8Bytes(s) <= DOCUMENT_MAX_BYTES, `content must be at most ${DOCUMENT_MAX_BYTES} bytes (UTF-8)`),
  subtaskId: Id.optional(),
});
export type AttachDocumentInput = z.infer<typeof AttachDocumentInput>;

/** MCP `attach_document`: inline content is capped lower; files go through the plugin script. */
export const AttachDocumentMcpInput = AttachDocumentInput.extend({
  content: z
    .string()
    .min(1)
    .max(
      DOCUMENT_MCP_MAX_CHARS,
      `content over ${DOCUMENT_MCP_MAX_CHARS} chars: upload the file with the plugin script awm-doc.mjs instead`,
    ),
});

/** Result of an attach: the document's metadata; `unchanged: true` when the content equalled the current version. */
export const AttachDocumentResultSchema = DocumentMetaSchema.extend({ unchanged: z.boolean() });
export type AttachDocumentResult = z.infer<typeof AttachDocumentResultSchema>;

// ---------------------------------------------------------------------------
// Handoff summaries (CONTRACT "Handoff summary")
// ---------------------------------------------------------------------------

/** Limits of a handoff summary. */
export const SUMMARY_TEXT_MAX = 2000;
export const SUMMARY_MAX_FILES = 50;
export const SUMMARY_FILE_MAX = 500;
/** `changed` / `remaining` of a HandoffBrief are truncated to this many chars (with "…"). */
export const HANDOFF_BRIEF_TEXT_MAX = 300;
/** `register_agent` recentHandoffs size. */
export const REGISTER_HANDOFF_LIMIT = 3;
/** `claim_task` dependencyHandoffs size (handoffs of the claimed task's blockedBy tasks). */
export const CLAIM_DEPENDENCY_HANDOFF_LIMIT = 5;

/** Per-task retro written with the handoff: friction points met while working, plus free notes. */
export const RetroSchema = z.object({
  friction: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
  notes: z.string().trim().max(5000).optional(),
});
export type Retro = z.infer<typeof RetroSchema>;

/** Limits of the typed handoff lists (`followUps`, `ownerActions`, `notVerified`). */
export const HANDOFF_LIST_MAX = 20;
export const HANDOFF_LIST_TITLE_MAX = 300;
export const HANDOFF_LIST_TEXT_MAX = 500;
/** Work left for a later task. */
export const HandoffFollowUpSchema = z.object({
  title: z.string().trim().min(1).max(HANDOFF_LIST_TITLE_MAX),
  why: z.string().trim().min(1).max(HANDOFF_LIST_TEXT_MAX),
});
export type HandoffFollowUp = z.infer<typeof HandoffFollowUpSchema>;
/** Something only the owner (a human) can do. */
export const HandoffOwnerActionSchema = z.object({
  text: z.string().trim().min(1).max(HANDOFF_LIST_TEXT_MAX),
});
export type HandoffOwnerAction = z.infer<typeof HandoffOwnerActionSchema>;
/** Typed lists next to the free-text `remaining`. Absent = not stated, `[]` = stated as none. */
const handoffLists = {
  followUps: z.array(HandoffFollowUpSchema).max(HANDOFF_LIST_MAX).optional(),
  ownerActions: z.array(HandoffOwnerActionSchema).max(HANDOFF_LIST_MAX).optional(),
  notVerified: z.array(z.string().trim().min(1).max(HANDOFF_LIST_TEXT_MAX)).max(HANDOFF_LIST_MAX).optional(),
};

// Reported checks (test / lint / typecheck results) and flaky tests
export const CheckKindSchema = z.enum(['test', 'lint', 'typecheck', 'check']);
export type CheckKind = z.infer<typeof CheckKindSchema>;
export const CheckStatusSchema = z.enum(['passed', 'failed']);
export type CheckStatus = z.infer<typeof CheckStatusSchema>;
export const CheckFailureSchema = z.object({
  file: z.string().max(500).optional(),
  name: z.string().max(500),
  message: z.string().max(2000).optional(),
});
export type CheckFailure = z.infer<typeof CheckFailureSchema>;
export const RetriedPassSchema = z.object({ file: z.string().max(500), name: z.string().max(500) });
export type RetriedPass = z.infer<typeof RetriedPassSchema>;
/** Body of `POST /api/tasks/:id/checks` and the MCP `report_check` args (minus taskId / agentId). */
export const ReportCheckInputSchema = z.object({
  subtaskId: Id.optional(),
  kind: CheckKindSchema,
  status: CheckStatusSchema,
  command: z.string().min(1).max(1000),
  durationMs: z.number().int().min(0).optional(),
  total: z.number().int().min(0).optional(),
  failures: z.array(CheckFailureSchema).max(200).default([]),
  retriedPass: z.array(RetriedPassSchema).max(200).default([]),
});
export type ReportCheckInput = z.infer<typeof ReportCheckInputSchema>;
export const TaskCheckSchema = z.object({
  id: Id,
  taskId: Id,
  subtaskId: Id.nullable(),
  agentId: Id.nullable(),
  kind: CheckKindSchema,
  status: CheckStatusSchema,
  command: z.string(),
  durationMs: z.number().int().nullable(),
  total: z.number().int().nullable(),
  failures: z.array(CheckFailureSchema),
  retriedPass: z.array(RetriedPassSchema),
  createdAt: Timestamp,
});
export type TaskCheck = z.infer<typeof TaskCheckSchema>;
export const FlakyTestSchema = z.object({
  id: Id,
  projectId: Id,
  file: z.string(),
  name: z.string(),
  count: z.number().int(),
  firstSeen: Timestamp,
  lastSeen: Timestamp,
  taskIds: z.array(Id),
});
export type FlakyTest = z.infer<typeof FlakyTestSchema>;
/** Query of `GET /api/projects/:id/flaky-tests`: page size (default 50, max 200). */
export const ListFlakyTestsQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() });
export type ListFlakyTestsQuery = z.infer<typeof ListFlakyTestsQuery>;

// ---------------------------------------------------------------------------
// Features tips: daily report per project and one across all projects (migration 0083)
// ---------------------------------------------------------------------------

export const TipsItemSchema = z.object({
  label: z.string(),
  count: z.number().int().min(0),
  detail: z.string().optional(),
  taskIds: z.array(Id).optional(),
  /** Set in the all-projects report: the project the item comes from. */
  projectId: Id.optional(),
});
export type TipsItem = z.infer<typeof TipsItemSchema>;
export const TIPS_SECTION_IDS = [
  'friction',
  'checks',
  'flaky',
  'budget',
  'overlaps',
  'path_conflicts',
  'auto_resume',
] as const;
export const TipsSectionIdSchema = z.enum(TIPS_SECTION_IDS);
export type TipsSectionId = z.infer<typeof TipsSectionIdSchema>;
export const TipsSectionSchema = z.object({
  id: TipsSectionIdSchema,
  title: z.string(),
  items: z.array(TipsItemSchema),
});
export type TipsSection = z.infer<typeof TipsSectionSchema>;
export const TipsReportDataSchema = z.object({
  windowStart: Timestamp,
  windowEnd: Timestamp,
  totals: z.object({
    checks: z.number().int().min(0),
    checkFailures: z.number().int().min(0),
    flakyTests: z.number().int().min(0),
    retros: z.number().int().min(0),
    warnings: z.number().int().min(0),
  }),
  sections: z.array(TipsSectionSchema),
});
export type TipsReportData = z.infer<typeof TipsReportDataSchema>;
export const TipsReportSchema = z.object({
  id: Id,
  /** null = the report across all projects. */
  projectId: Id.nullable(),
  /** `YYYY-MM-DD` in the project timezone. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  data: TipsReportDataSchema,
  markdown: z.string(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type TipsReport = z.infer<typeof TipsReportSchema>;
export const TipsReportListSchema = z.object({ reports: z.array(TipsReportSchema) });
export type TipsReportList = z.infer<typeof TipsReportListSchema>;

/** Handoff written by an agent (update_task / PATCH `summary`). */
export const SummaryInput = z.object({
  /** What was done (1-3 sentences). */
  changed: z.string().trim().min(1).max(SUMMARY_TEXT_MAX),
  /** Paths touched, repo-relative; trimmed and de-duplicated on write. */
  files: z.array(z.string().trim().min(1).max(SUMMARY_FILE_MAX)).max(SUMMARY_MAX_FILES).default([]),
  /** Follow-ups / known issues; '' = none. */
  remaining: z.string().trim().max(SUMMARY_TEXT_MAX).default(''),
  /** Optional per-task retro (friction points, notes). */
  retro: RetroSchema.optional(),
  ...handoffLists,
});
export type SummaryInput = z.infer<typeof SummaryInput>;

/** MCP `update_task` accepts a longer `changed` / `remaining`; over SUMMARY_TEXT_MAX it is cut and the full text goes to a task document. */
export const SUMMARY_OVERFLOW_MAX = 20000;
export const SummaryMcpInput = SummaryInput.extend({
  changed: z.string().trim().min(1).max(SUMMARY_OVERFLOW_MAX),
  remaining: z.string().trim().max(SUMMARY_OVERFLOW_MAX).default(''),
});
export type SummaryMcpInput = z.infer<typeof SummaryMcpInput>;

/** `update_task` result `summaryOverflow`: the document that holds the full handoff. */
export interface SummaryOverflow {
  documentId: string;
  name: string;
}

/** Stored handoff: the input plus author and time (set by the server). */
export const TaskSummarySchema = z.object({
  changed: z.string(),
  files: z.array(z.string()),
  remaining: z.string(),
  retro: RetroSchema.optional(),
  ...handoffLists,
  /** Author agent; null = the human (UI). */
  agentId: Id.nullable(),
  agentName: z.string().nullable(),
  /** The named user of a human handoff (CONTRACT "Users"); null = an agent, an anonymous UI or a handoff written before. */
  userId: Id.nullable().default(null),
  userName: z.string().nullable().default(null),
  createdAt: Timestamp,
});
export type TaskSummary = z.infer<typeof TaskSummarySchema>;

/** Handoff feedback (CONTRACT "Handoff feedback"): a thumbs up / down on the latest handoff of a task. */
export const HandoffFeedbackKindSchema = z.enum(['up', 'down']);
export type HandoffFeedbackKind = z.infer<typeof HandoffFeedbackKindSchema>;
export const HANDOFF_FEEDBACK_REASONS = ['unclear', 'missing_files', 'too_long', 'other'] as const;
export const HandoffFeedbackReasonSchema = z.enum(HANDOFF_FEEDBACK_REASONS);
export type HandoffFeedbackReason = z.infer<typeof HandoffFeedbackReasonSchema>;
export const HANDOFF_FEEDBACK_COMMENT_MAX = 500;

/** `PUT /api/tasks/:id/handoff-feedback`; `reason` / `comment` only count for `down` (dropped for `up`). */
export const SetHandoffFeedbackInput = z.object({
  kind: HandoffFeedbackKindSchema,
  reason: HandoffFeedbackReasonSchema.optional(),
  comment: z.string().trim().max(HANDOFF_FEEDBACK_COMMENT_MAX).optional(),
});
export type SetHandoffFeedbackInput = z.infer<typeof SetHandoffFeedbackInput>;

export const HandoffFeedbackSchema = z.object({
  taskId: Id,
  /** The `createdAt` of the handoff (`TaskSummary.createdAt`) the rating is about. */
  handoffCreatedAt: Timestamp,
  kind: HandoffFeedbackKindSchema,
  reason: HandoffFeedbackReasonSchema.nullable(),
  comment: z.string().nullable(),
  userId: Id.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type HandoffFeedback = z.infer<typeof HandoffFeedbackSchema>;

/** `ProjectMetrics.handoffFeedback`: ratings updated in the window. */
export const HandoffFeedbackStatsSchema = z.object({
  up: z.number().int().nonnegative(),
  down: z.number().int().nonnegative(),
  /** Reasons of the `down` ratings, most frequent first (ties by reason code). */
  topReasons: z.array(z.object({ reason: HandoffFeedbackReasonSchema, count: z.number().int().positive() })),
});
export type HandoffFeedbackStats = z.infer<typeof HandoffFeedbackStatsSchema>;

/** Compact, token-cheap handoff of a task (register_agent recentHandoffs, claim_task, `/handoffs`). */
export const HandoffBriefSchema = z.object({
  taskId: Id,
  title: z.string(),
  status: StatusSchema,
  agentName: z.string().nullable(),
  /** Named user of a human handoff (null = agent or anonymous). */
  userName: z.string().nullable().default(null),
  createdAt: Timestamp,
  /** Truncated to HANDOFF_BRIEF_TEXT_MAX chars. */
  changed: z.string(),
  /** Truncated to HANDOFF_BRIEF_TEXT_MAX chars; '' = nothing left open. */
  remaining: z.string(),
});
export type HandoffBrief = z.infer<typeof HandoffBriefSchema>;

/** One handoff of a task, read from its `task.handoff` activity rows (`GET /api/tasks/:id/handoffs`). */
export const TaskHandoffSchema = z.object({
  /** Id of the `task.handoff` activity row. */
  id: Id,
  agentId: Id.nullable(),
  agentName: z.string().nullable(),
  userName: z.string().nullable(),
  createdAt: Timestamp,
  changed: z.string(),
  files: z.array(z.string()),
  remaining: z.string(),
  retro: RetroSchema.optional(),
  ...handoffLists,
});
export type TaskHandoff = z.infer<typeof TaskHandoffSchema>;

/** A claim or release between handoffs (`task.claimed` / `task.released` rows). */
export const TaskHandoffEventSchema = z.object({
  id: Id,
  type: z.enum(['claimed', 'released']),
  agentId: Id.nullable(),
  agentName: z.string().nullable(),
  createdAt: Timestamp,
});
export type TaskHandoffEvent = z.infer<typeof TaskHandoffEventSchema>;

/** `GET /api/tasks/:id/handoffs`: both lists oldest first. */
export const TaskHandoffHistorySchema = z.object({
  handoffs: z.array(TaskHandoffSchema),
  events: z.array(TaskHandoffEventSchema),
});
export type TaskHandoffHistory = z.infer<typeof TaskHandoffHistorySchema>;

/** `GET /api/projects/:id/handoffs?limit=`. */
export const ListHandoffsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(20).default(5),
});
export type ListHandoffsQuery = z.infer<typeof ListHandoffsQuery>;

/**
 * How a PR got linked to a task (CONTRACT "Links"): `manual` (a human or agent via add_links / PATCH, also every PR
 * without a source record), `key-match` (the server's PR sync found the task key in the branch or title), `plugin`
 * (the plugin's commit / `gh pr` hook resolved the task from a marker, branch or title).
 */
export const PR_LINK_SOURCES = ['manual', 'key-match', 'plugin'] as const;
export const PrLinkSourceSchema = z.enum(PR_LINK_SOURCES);
export type PrLinkSource = z.infer<typeof PrLinkSourceSchema>;

/** Where a task key matched for a PR link: the head branch name, the PR title, or a `[AWM-12]` commit marker. */
export const PR_MATCHED_IN = ['branch', 'title', 'marker'] as const;
export const PrMatchedInSchema = z.enum(PR_MATCHED_IN);
export type PrMatchedIn = z.infer<typeof PrMatchedInSchema>;

/** `TaskDetail.prSources[]`: the link source of one PR still linked to the task. */
export const PrSourceSchema = z.object({
  /** The normalized PR URL, the same string as in `prs`. */
  url: z.string(),
  source: PrLinkSourceSchema,
  /** The task key that matched (`AWM-12`); null for `manual`. */
  matchedKey: z.string().nullable(),
  matchedIn: PrMatchedInSchema.nullable(),
  linkedAt: Timestamp,
});
export type PrSource = z.infer<typeof PrSourceSchema>;

export const TaskDetailSchema = TaskWithCountsSchema.extend({
  /** The notes scratchpad (only on the detail; list items carry `hasNotes`). */
  notes: z.string().nullable(),
  /** The latest handoff (null = none written). Only on the detail, never on list items. */
  summary: TaskSummarySchema.nullable(),
  /** The caller's rating of the latest handoff (null = none, or no handoff); absent in older servers. */
  handoffFeedback: HandoffFeedbackSchema.nullable().optional(),
  /** Files linked to the task itself (subtasks carry their own); only on the detail. */
  files: z.array(z.string()),
  /** Commit SHAs linked to the task itself; only on the detail. */
  commits: z.array(z.string()),
  /** Pull request URLs linked to the task (task-level only); only on the detail. */
  prs: z.array(z.string()),
  /**
   * How the PRs in `prs` were linked (CONTRACT "Links"); a PR without an entry was linked manually. Default `[]`
   * (absent from an older server).
   */
  prSources: z.array(PrSourceSchema).default([]),
  /** Cached statuses of the linked github.com PRs, in `prs` order (PRs without a status are absent); detail only. */
  prStatuses: z.array(PrStatusSchema).default([]),
  /**
   * Stored metadata of the commits linked to the task and its live subtasks (CONTRACT "Commit metadata"); commits
   * without metadata are absent. Default `[]` (absent from an older server).
   */
  commitMeta: z.array(CommitMetaSchema).default([]),
  subtasks: z.array(SubtaskSchema),
  /** Acceptance criteria (CONTRACT "Acceptance criteria"), in position order; only on the detail. */
  criteria: z.array(CriterionSchema),
  /** Reported test / lint / typecheck runs, newest first (at most 20); only on the detail. Absent from an older server. */
  checks: z.array(TaskCheckSchema).optional(),
  activity: z.array(ActivitySchema),
  /** Prerequisites (same order as blockedBy). */
  blockedByTasks: z.array(TaskRefSchema),
  /** Dependents: tasks that wait on this one. */
  blocks: z.array(TaskRefSchema),
  /**
   * Non-blocking relations with live tasks (CONTRACT "Task relations"): relates first, then duplicates (the original),
   * then duplicatedBy; by createdAt within each.
   */
  relations: z.array(TaskRelationRefSchema),
  /** Questions to the human about this task, newest first. */
  questions: z.array(QuestionSchema),
  /**
   * Newest NOTE_ENTRIES_IN_DETAIL note entries of the task and its live subtasks, oldest first (CONTRACT "Note
   * entries"). MCP task results keep only the newest 20.
   */
  noteEntries: z.array(NoteEntrySchema),
  /** Count of all visible note entries of the task. */
  noteEntriesTotal: z.number().int(),
  /** Newest COMMENTS_IN_DETAIL not-deleted comments, oldest first (CONTRACT "Comments"). */
  comments: z.array(CommentSchema),
  /** Count of the task's not-deleted comments. */
  commentsTotal: z.number().int(),
  /** Orphan auto-resume attempts so far: count of the task's `task.auto_resumed` activity rows. */
  autoResumeAttempts: z.number().int().optional(),
  /** Parked agents with their resume text; absent when there are none. */
  parked: z.array(TaskParkDetailSchema).optional(),
  /** Metadata of the task's and its live subtasks' documents (never the content; CONTRACT "Documents"). */
  documents: z.array(DocumentMetaSchema),
  /** Effort summed over the live subtasks (CONTRACT "Subtask effort"); null when none has effort. */
  effort: EffortTotalsSchema.nullable(),
  /** Budget status (CONTRACT "Budgets"); absent when neither the task nor its project has a budget. */
  budget: TaskBudgetSchema.optional(),
  /** Where `actualMinutes` comes from; null when it is null. */
  actualSource: ActualSourceSchema.nullable(),
  /**
   * Actual minutes per live subtask with one (CONTRACT "Estimates and actual time"): its measured effort, else its time
   * spent `in_progress`. Subtasks without either are absent.
   */
  subtaskActualMinutes: z.record(z.string(), z.number().int().nonnegative()),
  /**
   * The parent chain (CONTRACT "Parent tasks (epics)"): root first, the last one is the direct parent; stops at an
   * ancestor in the trash. Empty for a top-level task.
   */
  ancestors: z.array(TaskRefSchema),
  /** Live direct children (archived ones included), in board order. Empty when the task is not an epic. */
  children: z.array(TaskRefSchema),
});
export type TaskDetail = z.infer<typeof TaskDetailSchema>;

// ---------------------------------------------------------------------------
// Task relations (CONTRACT "Task relations")
// ---------------------------------------------------------------------------

/**
 * One stored relation (`GET /api/projects/:id/relations`, the Graph tab). `relates`: taskId is the side it was created
 * from; `duplicates`: taskId is the duplicate and relatedTaskId the original.
 */
export const TaskRelationEdgeSchema = z.object({
  taskId: Id,
  relatedTaskId: Id,
  kind: TaskRelationKindSchema,
  createdAt: Timestamp,
});
export type TaskRelationEdge = z.infer<typeof TaskRelationEdgeSchema>;

/**
 * `POST /api/tasks/:id/relations` / MCP `link_tasks`: relate the task to each target. `duplicates` takes exactly one
 * target (the original); `close: true` (only with `duplicates`) also sets the task to done.
 */
export const LinkTasksInput = z
  .object({
    kind: TaskRelationKindSchema,
    targets: z.array(Id).min(1).max(MAX_RELATION_TARGETS),
    close: z.boolean().optional(),
  })
  .refine((v) => v.kind !== 'duplicates' || v.targets.length === 1, {
    message: 'duplicates takes exactly one target (the original)',
    path: ['targets'],
  })
  .refine((v) => v.close === undefined || v.kind === 'duplicates', {
    message: 'close is only allowed with kind "duplicates"',
    path: ['close'],
  });
export type LinkTasksInput = z.infer<typeof LinkTasksInput>;

/** MCP `unlink_tasks` (REST: `DELETE /api/tasks/:id/relations/:otherId`): remove the relation with each target. */
export const UnlinkTasksInput = z.object({
  targets: z.array(Id).min(1).max(MAX_RELATION_TARGETS),
});
export type UnlinkTasksInput = z.infer<typeof UnlinkTasksInput>;

/** Result of link / unlink: the task's relations after the call and what changed. */
export const LinkTasksResultSchema = z.object({
  taskId: Id,
  relations: z.array(TaskRelationRefSchema),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  /** True when this call moved the task to done (`close: true`). */
  closed: z.boolean(),
});
export type LinkTasksResult = z.infer<typeof LinkTasksResultSchema>;

/** One changed relation in a `task.relations_changed` payload, seen from the activity row's own task. */
export const RelationChangeSchema = z.object({
  taskId: Id,
  title: z.string(),
  relation: TaskRelationSideSchema,
});
export type RelationChange = z.infer<typeof RelationChangeSchema>;

/**
 * Payload of `task.relations_changed`. `mirror: true` marks the copy on the other task of the change (not delivered to
 * webhooks: one action, one delivery).
 */
export const TaskRelationsChangedPayloadSchema = z.object({
  added: z.array(RelationChangeSchema),
  removed: z.array(RelationChangeSchema),
  mirror: z.literal(true).optional(),
});
export type TaskRelationsChangedPayload = z.infer<typeof TaskRelationsChangedPayloadSchema>;

// ---------------------------------------------------------------------------
// Inputs (shared by MCP tools and REST)
// ---------------------------------------------------------------------------

export const CreateProjectInput = z.object({
  name: z.string().min(1).max(200),
  /** Project key; derived from the name when omitted. */
  key: ProjectKeySchema.optional(),
  rootPath: z.string().max(1000).optional(),
  repoUrl: RepoUrl.optional(),
  githubRepo: GithubRepoSchema.optional(),
  description: z.string().max(5000).optional(),
});
export type CreateProjectInput = z.infer<typeof CreateProjectInput>;

export const UpdateProjectInput = z.object({
  name: z.string().min(1).max(200).optional(),
  /** New project key (changes every task key of the project). */
  key: ProjectKeySchema.optional(),
  rootPath: z.string().max(1000).nullable().optional(),
  /** REPLACES the other checkout paths (CONTRACT "Root paths"); `[]` clears. Blank entries and `rootPath` are dropped. */
  rootPaths: z.array(z.string().max(1000)).max(ROOT_PATHS_MAX).optional(),
  /** null clears it. */
  repoUrl: RepoUrl.nullable().optional(),
  /** `owner/repo`; null clears it. */
  githubRepo: GithubRepoSchema.nullable().optional(),
  description: z.string().max(5000).nullable().optional(),
  /** REPLACES the Definition of Done (items in order; `[]` clears). Unchanged texts keep their ids. */
  definitionOfDone: DodItemsInput.optional(),
  /** Merged into the project's agent cleanup setting (CONTRACT "Agent cleanup"). */
  agentCleanup: AgentCleanupPatchInput.optional(),
  /** Merged into the project's orphan auto-resume setting. */
  autoResume: UpdateAutoResumeInputSchema.optional(),
  /** Max live in_progress tasks per agent before claim_task warns; 0 turns the warning off. */
  wipLimit: z.number().int().min(0).max(WIP_LIMIT_MAX).optional(),
  /** Turns the review gate on / off (CONTRACT "Review gate"). */
  reviewRequired: z.boolean().optional(),
  /** Turns the acceptance criteria gate on / off (CONTRACT "Acceptance criteria"). */
  requireCriteria: z.boolean().optional(),
  /**
   * Merged into the project's gate settings (CONTRACT "Gates"; arrays replace). Changing `buildCommand` /
   * `testCommand` needs an admin (or the local owner) and no agent: 403 otherwise.
   */
  gates: ProjectGatesPatchInput.optional(),
  /** What a merge of a linked PR does to the task (CONTRACT "PR status"); `in_review` needs the review gate. */
  prMergeAction: PrMergeActionSchema.optional(),
  /** Turns the live tool-call trace on / off (CONTRACT "Tool-call trace"). */
  toolTrace: z.boolean().optional(),
  /** Turns PR linking by task key on / off (CONTRACT "Links"). */
  prKeyMatch: z.boolean().optional(),
  /** Default budget per task in USD (CONTRACT "Budgets"); null clears it. */
  budgetUsd: BudgetUsd.nullable().optional(),
  /** REPLACES the owner-away setting (CONTRACT "Owner away"); null = the owner is back. Humans only: 403 for an agent. */
  ownerAway: z.object({ until: z.string().datetime().nullable() }).nullable().optional(),
});
export type UpdateProjectInput = z.infer<typeof UpdateProjectInput>;

export const RegisterAgentInput = z.object({
  name: z.string().min(1).max(200),
  project: z.string().min(1).max(200),
  rootPath: z.string().max(1000).optional(),
  sessionLabel: z.string().max(200).optional(),
  /** Protocol version the client's AWM instructions declare (absent = unversioned, treated as 0). */
  protocolVersion: z.number().int().min(0).max(1000).optional(),
  /** The agent's role (CONTRACT "Agent roles"); absent = keep the stored role (none for a new agent), null = clear it. */
  role: AgentRoleSchema.nullable().optional(),
  /**
   * The client's `git remote get-url origin`, in any form (ssh, scp-like, https, with or without `.git`). The server
   * canonicalises it with `canonicalRepoUrl` and ignores it when unparseable (registration never fails because of it).
   */
  repoUrl: z.string().trim().max(500).optional(),
  /**
   * The agent that started this one (an agent of the same project; never itself or one of its descendants). Stored
   * only while the agent has none; absent = derived from a `<parent name>/sub-<8 chars>` name (CONTRACT "Agent parent").
   */
  parentAgentId: z.string().min(1).max(200).optional(),
});
export type RegisterAgentInput = z.infer<typeof RegisterAgentInput>;

/** A live custom field as `register_agent` lists it (CONTRACT "Custom fields", MCP): `options` (names) only for choice types. */
export const FieldBriefSchema = z.object({
  name: z.string(),
  type: FieldTypeSchema,
  required: z.boolean(),
  options: z.array(z.string()).optional(),
});
export type FieldBrief = z.infer<typeof FieldBriefSchema>;

// ---------------------------------------------------------------------------
// Agent credentials (CONTRACT "Agent credentials")
// ---------------------------------------------------------------------------

/** Verification of the acting agent's identity (`AWM_AGENT_AUTH`): off | warn (log + count only) | on (reject). */
export const AGENT_AUTH_MODES = ['off', 'warn', 'on'] as const;
export type AgentAuthMode = (typeof AGENT_AUTH_MODES)[number];
/** Outcome of verifying the acting agent: ok | missing (no secret presented) | mismatch | legacy (agent has no secret). */
export const AGENT_AUTH_OUTCOMES = ['ok', 'missing', 'mismatch', 'legacy'] as const;
export type AgentAuthOutcome = (typeof AGENT_AUTH_OUTCOMES)[number];
/** What a registration did with the agent's secret: issued (returned now) | kept (proof presented) | withheld. */
export const AGENT_CREDENTIAL_STATES = ['issued', 'kept', 'withheld'] as const;
export type AgentCredentialState = (typeof AGENT_CREDENTIAL_STATES)[number];
/** REST / MCP request header carrying the acting agent's secret. */
export const AGENT_SECRET_HEADER = 'x-awm-agent-secret';
/** Shape of an issued agent secret: 16 random bytes, base64url (22 characters). */
export const AGENT_SECRET_RE = /^[A-Za-z0-9_-]{22}$/;

/**
 * Splits an agent credential `<agentId>.<secret>` at its first `.` (agent ids never contain one); null for a plain id
 * or an empty part. The secret is not shape-checked here: a malformed one is a mismatch, not a plain id.
 */
export function splitAgentCredential(value: string): { agentId: string; secret: string } | null {
  const i = value.indexOf('.');
  if (i <= 0 || i === value.length - 1) return null;
  return { agentId: value.slice(0, i), secret: value.slice(i + 1) };
}

/** The plain agent id of a plain id or a compound `<agentId>.<secret>`. */
export const plainAgentId = (value: string): string => splitAgentCredential(value)?.agentId ?? value;

/** `<agentId>.<secret>`. */
export const agentCredentialOf = (agentId: string, secret: string): string => `${agentId}.${secret}`;

/** Credential fields of the register results (`register_agent`, `POST /api/agents/register`, `POST /api/workers/register`). */
const AgentCredentialFields = {
  /** The agent's new secret: present only when this call issued one (`credential: 'issued'`); returned once. */
  agentSecret: z.string().optional(),
  /** `<agentId>.<agentSecret>`: pass it where you pass your agentId; present only with `agentSecret`. */
  agentCredential: z.string().optional(),
  /** issued (new secret above) | kept (you presented the valid secret) | withheld (live agent, no proof: none returned). */
  credential: z.enum(AGENT_CREDENTIAL_STATES).optional(),
};

/** Result of the `register_agent` MCP tool. */
export const RegisterAgentResultSchema = z.object({
  agentId: Id,
  projectId: Id,
  projectName: z.string(),
  /** The agent's stored role after this call (CONTRACT "Agent roles"); null = none. */
  role: AgentRoleSchema.nullable(),
  /** The agent that started this one (CONTRACT "Agent parent"); null = none. */
  parentAgentId: Id.nullable().default(null),
  /**
   * A human paused this agent (CONTRACT "Agent pause and stop"): start no work and claim nothing until resumed; tell
   * the user. `pauseReason` = the human's reason (null = none).
   */
  paused: z.boolean(),
  pauseReason: z.string().nullable(),
  /** A human asked this agent to stop: record your state, hand the task back with release_task and a note and close this turn. */
  stopRequested: z.boolean(),
  stopReason: z.string().nullable(),
  protocolVersion: z.number().int(),
  /** Present only when the client's protocol differs from the server's; relay it to the user once. */
  protocolNotice: z.string().optional(),
  /**
   * Open tasks you may claim: todo/in_progress, ready (all blockedBy done) and unassigned, yours, or held
   * by a stale agent. Yours first, then by priority (p0 first), then position (board order).
   */
  claimableTasks: z.array(TaskWithCountsSchema),
  /** Open tasks not in claimableTasks (blocked, waiting on dependencies, or held by a live other agent). */
  otherOpenCount: z.number().int(),
  /** Unread project messages for this agent (broadcasts + direct to it); > 0 means call read_messages. */
  unreadMessages: z.number().int(),
  /** Other live agents of the project (seen within AGENT_LIVE_WINDOW_MS), for post_message toAgentId. */
  liveAgents: z.array(AgentRefSchema),
  /** Latest handoffs in the project (newest first, at most REGISTER_HANDOFF_LIMIT, texts truncated). */
  recentHandoffs: z.array(HandoffBriefSchema),
  /**
   * Short form of the project's notes (durable decisions/conventions; first PROJECT_NOTES_SHORT_MAX chars),
   * null when there are none. Call get_project_notes when `truncated`.
   */
  projectNotes: ProjectNotesShortSchema.nullable(),
  /**
   * Short form of the project's accepted decisions (ADRs), newest first, null when there are none. Shares the
   * PROJECT_NOTES_SHORT_MAX chars with `projectNotes` (see shortenNotesAndDecisions); call list_decisions when
   * `truncated`.
   */
  decisions: ProjectDecisionsShortSchema.nullable(),
  /** Names of the project's task templates (sorted); pass one as create_task `template`. */
  templates: z.array(z.string()),
  /** Names of the project's milestones (sorted); pass one as create_task / update_task / list_tasks `milestone`. */
  milestones: z.array(z.string()),
  /** Names of the project's labels (sorted case-insensitively); pass them as create_task / update_task `labels`. */
  labels: z.array(z.string()),
  /**
   * Names of the project's app types (sorted case-insensitively); pass one as create_task / update_task /
   * set_milestone `appType`. Omitted when none are defined (and on servers older than app types).
   */
  appTypes: z.array(z.string()).optional(),
  /** The project's live custom fields in position order; omitted when none are defined (CONTRACT "Custom fields"). */
  fields: z.array(FieldBriefSchema).optional(),
  /** The project's Definition of Done ([] = none); confirm verified items with update_task dodConfirmed. */
  definitionOfDone: z.array(DodItemSchema),
  /** The project's review gate: true = finish with update_task status "in_review" (a human approves), never "done". */
  reviewRequired: z.boolean(),
  /**
   * The project's acceptance criteria gate: true = update_task done / in_review is rejected while the task has
   * unticked criteria (tick verified ones with update_criterion first).
   */
  requireCriteria: z.boolean().default(false),
  /** The project's tool-call trace opt-in (CONTRACT "Tool-call trace"): the plugin hook sends tool calls only when true. */
  toolTrace: z.boolean().default(false),
  /** The project's gate settings (CONTRACT "Gates"): what the plugin checks before git push / gh pr create / gh pr merge. */
  gates: ProjectGatesSchema,
  /** Names of the active users (CONTRACT "Users", sorted); pass one as ask_human `toUser`. [] = no named users. */
  users: z.array(z.string()),
  ...AgentCredentialFields,
});
export type RegisterAgentResult = z.infer<typeof RegisterAgentResultSchema>;

/** Tool-call trace (CONTRACT "Tool-call trace"): max length of a call's summary. */
export const TOOL_CALL_SUMMARY_MAX = 120;
/** Tool-call trace: calls kept per agent (in memory, newest win); also the max batch size. */
export const TOOL_CALLS_PER_AGENT = 50;
export const TOOL_CALL_STATUSES = ['ok', 'error'] as const;
export const ToolCallStatusSchema = z.enum(TOOL_CALL_STATUSES);
export type ToolCallStatus = z.infer<typeof ToolCallStatusSchema>;
/**
 * One finished tool call as the plugin hook sends it. Only these fields are kept (unknown keys are stripped), so no
 * arguments or results ever reach the store. A longer `summary` is cut, not rejected.
 */
export const ToolCallInputSchema = z.object({
  tool: z.string().trim().min(1).max(200),
  summary: z
    .string()
    .default('')
    .transform((v) => v.slice(0, TOOL_CALL_SUMMARY_MAX)),
  /** Duration in ms; null = unknown. */
  ms: z.number().int().min(0).max(86_400_000).nullable().default(null),
  status: ToolCallStatusSchema,
  /** When the call finished (ISO 8601). */
  at: z.iso.datetime({ offset: true }),
  /** Claude Code's id of the call: ends the running call with this id. Absent from an older plugin. */
  toolUseId: z.string().min(1).max(200).optional(),
});
export type ToolCallInput = z.infer<typeof ToolCallInputSchema>;
/** `POST /api/agents/:id/tool-calls/start` (PreToolUse): one call that has started. */
export const ToolCallStartInput = z.object({
  toolUseId: z.string().min(1).max(200),
  tool: z.string().trim().min(1).max(200),
  summary: z
    .string()
    .default('')
    .transform((v) => v.slice(0, TOOL_CALL_SUMMARY_MAX)),
  /** When the call started (ISO 8601). */
  at: z.iso.datetime({ offset: true }),
});
export type ToolCallStartInput = z.infer<typeof ToolCallStartInput>;
/** `POST /api/agents/:id/tool-calls`: one batch (1..50 calls, oldest first). */
export const ToolCallsBatchInput = z.object({ calls: z.array(ToolCallInputSchema).min(1).max(TOOL_CALLS_PER_AGENT) });
export type ToolCallsBatch = z.infer<typeof ToolCallsBatchInput>;
/** A stored call: the input plus a sequence id (string, for list keys). */
export const ToolCallSchema = z.object({
  id: z.string(),
  tool: z.string(),
  summary: z.string(),
  ms: z.number().int().nullable(),
  status: ToolCallStatusSchema,
  at: Timestamp,
  /** Pairs the call with the running call it ended; null from an older plugin. */
  toolUseId: z.string().nullable().default(null),
});
export type ToolCall = z.infer<typeof ToolCallSchema>;
/** A call that has started and not ended yet. */
export const RunningToolCallSchema = z.object({
  toolUseId: z.string(),
  tool: z.string(),
  summary: z.string(),
  at: Timestamp,
});
export type RunningToolCall = z.infer<typeof RunningToolCallSchema>;
/** `GET /api/agents/:id/tool-calls`: the agent's buffered calls, newest first. */
export const ToolCallsResultSchema = z.object({
  agentId: Id,
  /** The project's opt-in; false = the server ignores batches and `calls` is []. */
  enabled: z.boolean(),
  calls: z.array(ToolCallSchema),
  /** Calls still running, oldest first. Absent from an older server. */
  running: z.array(RunningToolCallSchema).default([]),
});
export type ToolCallsResult = z.infer<typeof ToolCallsResultSchema>;
/** `POST /api/agents/:id/tool-calls`: the GET result plus how many calls of the batch were kept. */
export const ToolCallsPostResultSchema = ToolCallsResultSchema.extend({ accepted: z.number().int() });
export type ToolCallsPostResult = z.infer<typeof ToolCallsPostResultSchema>;

/** `POST /api/agents/:id/secret` (CONTRACT "Agent credentials"): a new secret for the agent, returned once. */
export const RotateAgentSecretResultSchema = z.object({
  agentId: Id,
  agentSecret: z.string(),
  /** `<agentId>.<agentSecret>`. */
  agentCredential: z.string(),
});
export type RotateAgentSecretResult = z.infer<typeof RotateAgentSecretResultSchema>;

/**
 * A file-overlap warning (AWM-578): another open task (in_progress / in_review) of the project links some of the same
 * files. Informational only: it never asks a human, pauses an agent or changes a status. `message` reads like
 * `packages/x.ts also linked by AWM-123 (in_progress)`.
 */
export const OverlapWarningSchema = z.object({
  kind: z.literal('file_overlap'),
  otherTaskId: Id,
  /** `AWM-123`; the task id when the task has no key. */
  otherKey: z.string(),
  otherTitle: z.string(),
  otherStatus: StatusSchema,
  /** The shared files, sorted. */
  files: z.array(z.string()),
  message: z.string(),
});
export type OverlapWarning = z.infer<typeof OverlapWarningSchema>;

/** A task detail plus the current file-overlap `warnings` (only when there are any): `GET /api/tasks/:id`, `POST /api/tasks/:id/links`. */
export const TaskDetailWithWarningsSchema = TaskDetailSchema.extend({
  warnings: z.array(OverlapWarningSchema).optional(),
});
export type TaskDetailWithWarnings = z.infer<typeof TaskDetailWithWarningsSchema>;

/**
 * `POST /api/tasks/:id/claim` response: the task detail plus `wipWarning` when the agent now holds more live
 * in_progress tasks than the project's `wipLimit` (the claim is never blocked by it).
 */
export const ClaimTaskResultSchema = TaskDetailSchema.extend({
  wipWarning: z.string().optional(),
  warnings: z.array(OverlapWarningSchema).optional(),
});
export type ClaimTaskResult = z.infer<typeof ClaimTaskResultSchema>;

/** `claim_task`: agentId is required (unlike the optional agentId of other tools). */
export const ClaimTaskInput = z.object({ agentId: Id });
export type ClaimTaskInput = z.infer<typeof ClaimTaskInput>;

/** `release_task`: give your task back, optionally with a handoff note. */
export const ReleaseTaskInput = z.object({
  agentId: Id,
  note: z.string().min(1).max(20000).optional(),
});
export type ReleaseTaskInput = z.infer<typeof ReleaseTaskInput>;

/** `POST /api/tasks/:id/release` body (the agent comes from the `x-awm-agent-id` header); the body may be omitted. */
export const ReleaseTaskBody = ReleaseTaskInput.omit({ agentId: true });
export type ReleaseTaskBody = z.infer<typeof ReleaseTaskBody>;

export const ListTasksInput = z.object({
  projectId: Id,
  status: StatusSchema.optional(),
  includeArchived: z.boolean().optional().describe('Archived too.'),
  includeDone: z.boolean().optional().describe('Done too.'),
  deleted: z.boolean().optional().describe('Only deleted (trash).'),
  milestone: z.string().trim().min(1).max(80).optional().describe('Name or "none".'),
  priority: PrioritySchema.optional(),
  label: z.string().trim().min(1).max(40).optional().describe('Name or "none".'),
  appType: z.string().trim().min(1).max(40).optional().describe('Name or "none".'),
  role: AgentRoleSchema.optional().describe('Role of the assigned agent.'),
  parentId: z
    .string()
    .trim()
    .min(1)
    .max(50)
    .optional()
    .describe('Children of this task (id or key), or "none" = top-level.'),
  due: z.enum(['overdue', 'soon', 'none', 'any']).optional().describe('soon = open, due in 2 days.'),
  fields: z
    .record(
      z.string().trim().min(1).max(60),
      z.union([
        z.string().max(200),
        z.number(),
        z.boolean(),
        z.array(z.string().max(100)).min(1).max(MAX_FIELD_OPTIONS),
      ]),
    )
    .refine((r) => Object.keys(r).length <= FIELD_FILTER_MAX, { message: `at most ${FIELD_FILTER_MAX} field filters` })
    .optional()
    .describe('{field: "none"|"any"|option(s)|bool|"min..max"}, ANDed.'),
  sprint: SprintRef.optional().describe('Name, "active" or "none".'),
  assignee: z.string().trim().min(1).max(50).optional().describe('Agent id or "none".'),
  orphaned: z.boolean().optional().describe('Only orphaned.'),
  needsInput: z.boolean().optional().describe('Only with open questions.'),
  updatedSince: z.string().trim().min(1).max(40).optional().describe('ISO datetime.'),
  limit: z.number().int().min(1).max(200).default(25),
  cursor: z.string().max(1000).optional().describe('Previous nextCursor.'),
  compact: z.boolean().default(true).describe('false = fuller items.'),
});
export type ListTasksInput = z.infer<typeof ListTasksInput>;

// ---------------------------------------------------------------------------
// Soft delete (CONTRACT "Soft delete")
// ---------------------------------------------------------------------------

/** MCP `restore_task`: restore the task, or with `subtaskId` one deleted subtask of the (live) task. */
export const RestoreTaskInput = z.object({ subtaskId: Id.optional() });
export type RestoreTaskInput = z.infer<typeof RestoreTaskInput>;

/** A deleted subtask of a live task, with its task's title (trash listing). */
export const DeletedSubtaskSchema = SubtaskSchema.extend({ taskTitle: z.string() });
export type DeletedSubtask = z.infer<typeof DeletedSubtaskSchema>;

/** `GET /api/projects/:id/trash`: deleted tasks and deleted subtasks of live tasks, newest deleted first. */
export const TrashSchema = z.object({
  tasks: z.array(TaskWithCountsSchema),
  subtasks: z.array(DeletedSubtaskSchema),
});
export type Trash = z.infer<typeof TrashSchema>;

/**
 * `GET /api/projects/:id/counts`: cheap counts for badges. `trash` = what `/trash` lists, `archived` = `archivedCount`
 * of `/api/projects`, `byStatus` = live, non-archived tasks per status.
 */
export const ProjectCountsSchema = z.object({
  trash: z.object({ tasks: z.number().int(), subtasks: z.number().int() }),
  archived: z.number().int(),
  byStatus: z.object({
    todo: z.number().int(),
    in_progress: z.number().int(),
    in_review: z.number().int(),
    done: z.number().int(),
    blocked: z.number().int(),
  }),
});
export type ProjectCounts = z.infer<typeof ProjectCountsSchema>;

/** Max (and default) `activity` entries on a TaskDetail. */
export const TASK_DETAIL_ACTIVITY_LIMIT = 50;

/**
 * `GET /api/tasks/:id?includeDeleted=true`: return a deleted task too (the UI's trash view). `activityLimit` (0..50,
 * default 50) caps `activity`; 0 = none (the UI pages it via `GET /api/tasks/:id/activity`).
 */
export const GetTaskQuery = z.object({
  includeDeleted: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.stringbool().optional(),
  ),
  activityLimit: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.coerce.number().int().min(0).max(TASK_DETAIL_ACTIVITY_LIMIT).optional(),
  ),
});
export type GetTaskQuery = z.infer<typeof GetTaskQuery>;

// ---------------------------------------------------------------------------
// Archiving (CONTRACT "Archiving")
// ---------------------------------------------------------------------------

/** Default age in days after which the server's sweep archives done tasks (`0` disables the sweep). */
export const DEFAULT_ARCHIVE_AFTER_DAYS = 14;

/** `POST /api/projects/:id/archive-done`: archive done tasks untouched for at least `olderThanDays` days (0 = all). */
export const ArchiveDoneInput = z.object({
  olderThanDays: z.number().int().min(0).max(3650),
});
export type ArchiveDoneInput = z.infer<typeof ArchiveDoneInput>;

/** `GET /api/projects` / MCP `list_projects` item. */
export const ProjectWithCountsSchema = ProjectSchema.extend({
  /** Task counts per status, archived tasks excluded. */
  taskCounts: TaskCountsSchema,
  /** Archived tasks of the project. */
  archivedCount: z.number().int(),
  /** Open questions to the human across the project's tasks. */
  openQuestions: z.number().int(),
  /**
   * The project's `GET /api/waiting` items: open questions, owner-action tasks and handoff owner actions (CONTRACT "Owner inbox"). Optional
   * for old payloads, the server always sends it.
   */
  waitingCount: z.number().int().nonnegative().optional(),
  /** Project members whose user is active. Optional for old payloads, the server always sends it. */
  memberCount: z.number().int().nonnegative().optional(),
  /**
   * Orphaned tasks of the project (same rule as `TaskWithCounts.orphaned`: not done / in review, assignee marked
   * stale; archived and deleted tasks excluded). Optional for old payloads, the server always sends it.
   */
  orphanedCount: z.number().int().nonnegative().optional(),
});
export type ProjectWithCounts = z.infer<typeof ProjectWithCountsSchema>;

// ---------------------------------------------------------------------------
// Task list filters (CONTRACT "Task list filters")
// ---------------------------------------------------------------------------

export const TASK_FILTER_Q_MAX = 200;
/** Whitespace-separated search terms beyond this many are ignored. */
export const TASK_FILTER_MAX_TERMS = 5;

/** Query-string values: `''` / whitespace-only are treated as absent, so a half-cleared URL never 400s. */
const emptyAsAbsent = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

/** A query-string comma list (`a, b`) split into its non-empty trimmed parts; no parts = absent. Non-strings pass. */
const splitCommaList = (v: unknown) => {
  if (typeof v !== 'string') return v;
  const parts = v
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
};

const dedupe = <T>(list: T[]): T[] => [...new Set(list)];

/** One value or a comma list of `item`, or an array; deduplicated; an empty list is absent. */
const commaList = <T extends z.ZodType>(item: T) =>
  z.preprocess(splitCommaList, z.array(item).min(1).transform(dedupe).optional());

/** One status or a comma list (`todo,blocked`), or an array; deduplicated; an empty list is absent. */
const StatusList = commaList(StatusSchema);

/** One priority or a comma list (`p0,p1`), or an array; deduplicated; an empty list is absent. */
const PriorityList = commaList(PrioritySchema);

/**
 * `none` (tasks without labels), or one label id / a comma list of ids (tasks carrying any of them), or an array;
 * deduplicated; an empty list is absent. `none` mixed with ids is invalid.
 */
const AppTypeFilter = z.preprocess(
  splitCommaList,
  z
    .array(Id)
    .min(1)
    .max(MAX_APP_TYPES_PER_PROJECT)
    .transform(dedupe)
    .refine((ids) => !ids.includes('none') || ids.length === 1, {
      message: "appType 'none' cannot be combined with app type ids",
    })
    .transform((ids): 'none' | string[] => (ids[0] === 'none' ? 'none' : ids))
    .optional(),
);
const LabelFilter = z.preprocess(
  splitCommaList,
  z
    .array(Id)
    .min(1)
    .max(MAX_LABELS_PER_TASK)
    .transform(dedupe)
    .refine((ids) => !ids.includes('none') || ids.length === 1, {
      message: "label 'none' cannot be combined with label ids",
    })
    .transform((ids): 'none' | string[] => (ids[0] === 'none' ? 'none' : ids))
    .optional(),
);

export const DUE_FILTERS = ['overdue', 'soon', 'none', 'any'] as const;
export const DueFilterSchema = z.enum(DUE_FILTERS);
export type DueFilter = z.infer<typeof DueFilterSchema>;

/** ISO-8601 datetime (offset allowed), normalised to UTC `toISOString()` form for string comparison. */
const FilterDatetime = z.iso.datetime({ offset: true }).transform((v) => new Date(v).toISOString());

/** `GET /api/projects/:id/fields?includeArchived=`: archived fields are listed only with the flag (default false). */
export const ListFieldsQuery = z.object({
  includeArchived: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
});
export type ListFieldsQuery = z.output<typeof ListFieldsQuery>;

/**
 * One clause of the `fields` task filter (CONTRACT "Custom fields"): `none` (no value), `any` (has a value), `in`
 * (choice / multi-choice: any of these option ids), `bool` (`false` also matches unset) or `range` (number or date,
 * inclusive, either bound may be missing). The parse is type-agnostic: the server checks the clause against the
 * field's type.
 */
export const FieldFilterClauseSchema = z.discriminatedUnion('op', [
  z.object({ fieldId: Id, op: z.literal('none') }),
  z.object({ fieldId: Id, op: z.literal('any') }),
  z.object({ fieldId: Id, op: z.literal('in'), values: z.array(Id).min(1).max(MAX_FIELD_OPTIONS) }),
  z.object({ fieldId: Id, op: z.literal('bool'), bool: z.boolean() }),
  z.object({
    fieldId: Id,
    op: z.literal('range'),
    min: z.string().min(1).optional(),
    max: z.string().min(1).optional(),
  }),
]);
export type FieldFilterClause = z.infer<typeof FieldFilterClauseSchema>;

/** Max length of the `fields` filter param. */
export const FIELD_FILTER_PARAM_MAX = 1000;

export type ParseFieldFiltersResult = { ok: true; clauses: FieldFilterClause[] } | { ok: false; error: string };

/**
 * Parses the `fields` filter param: `<fieldId>:<expr>[;<fieldId>:<expr>...]` (at most FIELD_FILTER_MAX clauses,
 * empty segments ignored). `expr`: `none`, `any`, `true` | `false`, `<min>..<max>` (either side may be empty, not
 * both), or a comma list of option ids. Pure and never throws (the web ignores an invalid param; the server 400s).
 */
export function parseFieldFilters(raw: string): ParseFieldFiltersResult {
  if (raw.length > FIELD_FILTER_PARAM_MAX)
    return { ok: false, error: `fields filter longer than ${FIELD_FILTER_PARAM_MAX} characters` };
  const clauses: FieldFilterClause[] = [];
  for (const segment of raw.split(';')) {
    const part = segment.trim();
    if (part === '') continue;
    const colon = part.indexOf(':');
    const fieldId = colon < 0 ? '' : part.slice(0, colon).trim();
    const expr = colon < 0 ? '' : part.slice(colon + 1).trim();
    if (fieldId === '' || expr === '')
      return { ok: false, error: `fields filter "${part}": expected <fieldId>:<expr>` };
    const range = expr.indexOf('..');
    if (expr === 'none' || expr === 'any') clauses.push({ fieldId, op: expr });
    else if (expr === 'true' || expr === 'false') clauses.push({ fieldId, op: 'bool', bool: expr === 'true' });
    else if (range >= 0) {
      const min = expr.slice(0, range).trim();
      const max = expr.slice(range + 2).trim();
      if (min === '' && max === '')
        return { ok: false, error: `fields filter "${part}": a range needs a lower or an upper bound` };
      if (min.includes('..') || max.includes('..'))
        return { ok: false, error: `fields filter "${part}": invalid range` };
      clauses.push({ fieldId, op: 'range', ...(min === '' ? {} : { min }), ...(max === '' ? {} : { max }) });
    } else {
      const values = dedupe(
        expr
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean),
      );
      if (values.length === 0) return { ok: false, error: `fields filter "${part}": expected option ids` };
      if (values.includes('none') || values.includes('any')) {
        return { ok: false, error: `fields filter "${part}": none / any cannot be combined with option ids` };
      }
      if (values.length > MAX_FIELD_OPTIONS)
        return { ok: false, error: `fields filter "${part}": at most ${MAX_FIELD_OPTIONS} options` };
      clauses.push({ fieldId, op: 'in', values });
    }
    if (clauses.length > FIELD_FILTER_MAX) return { ok: false, error: `at most ${FIELD_FILTER_MAX} field filters` };
  }
  return { ok: true, clauses };
}

/** Encodes clauses as the `fields` filter param (the inverse of `parseFieldFilters`); '' for none. */
export function encodeFieldFilters(clauses: readonly FieldFilterClause[]): string {
  return clauses
    .map((c) => {
      switch (c.op) {
        case 'none':
        case 'any':
          return `${c.fieldId}:${c.op}`;
        case 'bool':
          return `${c.fieldId}:${c.bool}`;
        case 'in':
          return `${c.fieldId}:${c.values.join(',')}`;
        case 'range':
          return `${c.fieldId}:${c.min ?? ''}..${c.max ?? ''}`;
      }
    })
    .join(';');
}

/** The `fields` filter param parsed into clauses; '' / only empty segments = absent; invalid = an issue (400). */
const FieldFilterParam = z.preprocess(
  emptyAsAbsent,
  z
    .union([
      z.string().transform((s, ctx) => {
        const parsed = parseFieldFilters(s);
        if (!parsed.ok) {
          ctx.issues.push({ code: 'custom', message: parsed.error, input: s });
          return z.NEVER;
        }
        return parsed.clauses;
      }),
      z.array(FieldFilterClauseSchema).max(FIELD_FILTER_MAX),
    ])
    .transform((clauses) => (clauses.length === 0 ? undefined : clauses))
    .optional(),
);

/**
 * `GET /api/projects/:id/tasks` filters without the cross-field check, for schemas that extend it
 * (zod v4 objects with refinements cannot be extended). Use `TaskFilterSchema` to validate.
 */
export const TaskFilterBaseSchema = z.object({
  status: StatusList,
  /** Case-insensitive (ASCII) substring terms, ANDed, over task title/description/notes, subtask title/notes, note entries and document names/contents. */
  q: z.preprocess(emptyAsAbsent, z.string().trim().min(1).max(TASK_FILTER_Q_MAX).optional()),
  /** An agent id, or `none` for unassigned tasks. */
  agent: z.preprocess(emptyAsAbsent, z.union([z.literal('none'), Id]).optional()),
  /** A milestone id, or `none` for tasks without a milestone. */
  milestone: z.preprocess(emptyAsAbsent, z.union([z.literal('none'), Id]).optional()),
  /** A sprint id, `none` for the backlog (no sprint), or `active` for the active sprint (matches nothing when none). */
  sprint: z.preprocess(emptyAsAbsent, z.union([z.literal('none'), z.literal('active'), Id]).optional()),
  /** One priority or a comma list (`p0,p1`, OR within the list). */
  priority: PriorityList,
  /** `none` (tasks without labels), or one label id / a comma list of ids (tasks carrying any of them). */
  label: LabelFilter,
  /**
   * `none` (tasks without an effective app type), or one app type id / a comma list of ids (tasks whose effective app
   * type, own or inherited, is any of them); CONTRACT "App types".
   */
  appType: AppTypeFilter,
  /** Only tasks whose assigned agent has this role (CONTRACT "Agent roles"). */
  role: z.preprocess(emptyAsAbsent, AgentRoleSchema.optional()),
  /** Custom field clauses `<fieldId>:<expr>;...` (at most FIELD_FILTER_MAX, ANDed; see `parseFieldFilters`). */
  fields: FieldFilterParam,
  /** Inclusive lower bound on `updatedAt`. */
  updatedFrom: z.preprocess(emptyAsAbsent, FilterDatetime.optional()),
  /** Inclusive upper bound on `updatedAt`. */
  updatedTo: z.preprocess(emptyAsAbsent, FilterDatetime.optional()),
  /** Include archived tasks (default false): `true|false|1|0|yes|no|on|off`. */
  includeArchived: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
  /** Only deleted tasks (the trash), newest deleted first; archived ones included. Default false. */
  deleted: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
  /**
   * A task id (its direct children), or `none` for top-level tasks (no parent, or a parent in the trash); CONTRACT
   * "Parent tasks (epics)".
   */
  parent: z.preprocess(emptyAsAbsent, z.union([z.literal('none'), Id]).optional()),
  /** true = only epics (tasks with live children); false = no filter. */
  epic: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
  /**
   * Due date (CONTRACT "Due dates"): `overdue` / `soon` (open, not archived, past due / due within `DUE_SOON_DAYS`),
   * `none` (no due date), `any` (has one).
   */
  due: z.preprocess(emptyAsAbsent, DueFilterSchema.optional()),
  /** The caller's calendar day for `due=overdue|soon` (`YYYY-MM-DD`); default the server's UTC date. */
  today: z.preprocess(emptyAsAbsent, DueDate.optional()),
});

const updatedRangeOk = (f: { updatedFrom?: string; updatedTo?: string }) =>
  !f.updatedFrom || !f.updatedTo || f.updatedFrom <= f.updatedTo;

/**
 * Slim task list views (CONTRACT "Task list items"): `card` = `TaskCard` items (web Board / List / Sprint planning),
 * `graph` = `TaskGraphNode` items (web Graph tab). No `view` = the full `TaskWithCounts` items (MCP, older clients).
 */
export const TASK_LIST_VIEWS = ['card', 'graph'] as const;
export const TaskListViewSchema = z.enum(TASK_LIST_VIEWS);
export type TaskListView = z.infer<typeof TaskListViewSchema>;
/** The `view` query param of the task lists; `''` / whitespace-only = absent (the full items). */
const TaskListViewParam = z.preprocess(emptyAsAbsent, TaskListViewSchema.optional());

export const TaskFilterSchema = TaskFilterBaseSchema.refine(updatedRangeOk, {
  message: 'updatedFrom must be <= updatedTo',
  path: ['updatedFrom'],
});
/** Parsed filter (status as a deduplicated list, dates in UTC ISO form). */
export type TaskFilter = z.output<typeof TaskFilterSchema>;

/**
 * `GET /api/projects/:id/tasks` query: the task list filters plus the optional `view` (`card` | `graph`, see
 * `TASK_LIST_VIEWS`). A separate schema so `view` stays out of `TaskFilter`, which the services and MCP share.
 */
export const TaskListQuerySchema = TaskFilterBaseSchema.extend({
  view: TaskListViewParam,
}).refine(updatedRangeOk, { message: 'updatedFrom must be <= updatedTo', path: ['updatedFrom'] });
export type TaskListQuery = z.output<typeof TaskListQuerySchema>;

// ---------------------------------------------------------------------------
// Pagination (CONTRACT "Pagination"): paged lists for the web UI; the full lists stay unchanged
// ---------------------------------------------------------------------------

/** An int query param with a default; `''` / whitespace-only is the default. */
const IntParam = (min: number, max: number, dflt: number) =>
  z.preprocess(emptyAsAbsent, z.coerce.number().int().min(min).max(max).default(dflt));

export const TASK_PAGE_DEFAULT_LIMIT = 50;
export const TASK_PAGE_MAX_LIMIT = 200;

/**
 * `GET /api/projects/:id/tasks/page`: the task list filters plus `limit`, the opaque `cursor` of the previous page
 * (`nextCursor`; a malformed one is a 400) and the derived-field filters `orphaned` / `needsInput`.
 */
export const TaskPageQuerySchema = TaskFilterBaseSchema.extend({
  limit: IntParam(1, TASK_PAGE_MAX_LIMIT, TASK_PAGE_DEFAULT_LIMIT),
  cursor: z.preprocess(emptyAsAbsent, z.string().max(1000).optional()),
  /** Only `orphaned: true` tasks (not done, assignee marked stale). Default false. */
  orphaned: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
  /** Only tasks with open questions (`openQuestions > 0`). Default false. */
  needsInput: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
  /**
   * `position` (board order, default), `priority` or `due` (then board order), or `field:<fieldId>` (the value of a
   * live, sortable custom field ascending, tasks without one last, then board order); the cursor is bound to the sort.
   */
  sort: z.preprocess(emptyAsAbsent, TaskPageSortSchema.default('position')),
  /** Slim items: `card` (`TaskCardPage`) or `graph` (`TaskGraphPage`); absent = the full items (`TaskPage`). */
  view: TaskListViewParam,
}).refine(updatedRangeOk, { message: 'updatedFrom must be <= updatedTo', path: ['updatedFrom'] });
export type TaskPageQuery = z.output<typeof TaskPageQuerySchema>;

/** A task page schema (`items`, `nextCursor`, `total`) for one item type: the full, card or graph items. */
const taskPageOf = <T extends z.ZodType>(item: T) =>
  z.object({
    items: z.array(item),
    nextCursor: z.string().nullable(),
    total: z.number().int(),
  });

/**
 * One page of tasks, in `GET /tasks` order. `nextCursor`: pass it as `cursor` for the next page (null = last page).
 * `total`: tasks matching all filters (every page, not just this one). Built by `taskPageOf` for each item type.
 */
export const TaskPageSchema = taskPageOf(TaskWithCountsSchema);
export type TaskPage = z.infer<typeof TaskPageSchema>;
/** A page of `view=card` items (same order, cursor and total as `TaskPage`). */
export const TaskCardPageSchema = taskPageOf(TaskCardSchema);
export type TaskCardPage = z.infer<typeof TaskCardPageSchema>;
/** A page of `view=graph` items (same order, cursor and total as `TaskPage`). */
export const TaskGraphPageSchema = taskPageOf(TaskGraphNodeSchema);
export type TaskGraphPage = z.infer<typeof TaskGraphPageSchema>;

/**
 * `GET /api/agents` and `GET /api/projects/:id/agents`: `includeRemoved=true` lists removed agents too.
 * `removedRelatives=true` (the agent tree) lists only the removed agents that share a parent tree with an agent still
 * on the board; `includeRemoved=true` wins.
 */
export const ListAgentsQuery = z.object({
  includeRemoved: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
  removedRelatives: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
});
export type ListAgentsQuery = z.output<typeof ListAgentsQuery>;

// ---------------------------------------------------------------------------
// Workers (`awm worker`: runs Claude Code on approved tasks; CONTRACT "Workers")
// ---------------------------------------------------------------------------

/**
 * Phase of a worker run, in order of a normal run; `waiting` (open question to the human) and `paused` (agent paused
 * from the board) can interrupt any phase. Validated here only (no CHECK in the DDL: new phases need no rebuild).
 */
export const WORKER_PHASES = [
  'claim',
  'worktree',
  'agent',
  'gates',
  'push',
  'pr',
  'review',
  'waiting',
  'paused',
] as const;
export const WorkerPhaseSchema = z.enum(WORKER_PHASES);
export type WorkerPhase = z.infer<typeof WorkerPhaseSchema>;

/**
 * How a worker run ended (null while it runs). `failed`, `timeout` and `abandoned` (the agent went stale: the lease)
 * count as attempts; `interrupted`, `stopped` and `usage_limit` do not.
 */
export const WORKER_OUTCOMES = [
  'in_review',
  'failed',
  'timeout',
  'interrupted',
  'stopped',
  'usage_limit',
  'abandoned',
] as const;
export const WorkerOutcomeSchema = z.enum(WORKER_OUTCOMES);
export type WorkerOutcome = z.infer<typeof WorkerOutcomeSchema>;
/** Outcomes that count as an attempt (CONTRACT "Workers": the attempt rule); the others never do. */
export const WORKER_COUNTED_OUTCOMES = ['failed', 'timeout', 'abandoned'] as const satisfies readonly WorkerOutcome[];

/** Defaults of `awm worker` (CLI flags and the `.claude/awm.json` key `worker` override them) and of the web phase chip. */
export const WORKER_DEFAULTS = {
  /** Marker label a human gives a task to approve it for a worker. */
  label: 'ready-for-agent',
  maxAttempts: 3,
  /** Minutes without progress before a step times out. */
  stepTimeoutMin: 30,
  /** Minutes of wall time (excluding waiting / paused) before a run times out. */
  runTimeoutMin: 90,
  pollSec: 30,
  /** Minutes without output before the web phase chip turns amber. */
  silenceWarnMin: 5,
  /** Claude Code `--permission-mode` of the headless run: auto mode (classifier approvals). */
  permissionMode: 'auto',
} as const;
/** Max slots (`--concurrency`) of one worker process. */
export const WORKER_MAX_CONCURRENCY = 8;
/** Max length of `WorkerRun.error`. */
export const WORKER_ERROR_MAX = 2000;
/** Max finished runs per worker slot in `Worker.recentRuns`. */
export const WORKER_RECENT_RUNS = 5;

/** One attempt of a worker on a task (a `worker_runs` row). */
export const WorkerRunSchema = z.object({
  id: Id,
  agentId: Id,
  projectId: Id,
  taskId: Id,
  /** 1-based; CONTRACT "Workers" says which earlier runs count. */
  attempt: z.number().int(),
  phase: WorkerPhaseSchema,
  /** When the run entered `phase`. */
  phaseAt: Timestamp,
  /** Last output seen from the Claude session; null = none yet. */
  lastOutputAt: Timestamp.nullable(),
  branch: z.string().nullable(),
  worktree: z.string().nullable(),
  /** Claude Code session id (for `--resume`). */
  sessionId: z.string().nullable(),
  prUrl: z.string().nullable(),
  /** Null while the run is open. */
  outcome: WorkerOutcomeSchema.nullable(),
  error: z.string().nullable(),
  /**
   * Process exit code of the Claude session, sent by the runner with the `outcome`. Null = no exit known: the run is
   * open, the session was killed, no session ran (failure before it), or the row predates the field.
   */
  exitCode: z.number().int().nullable(),
  /** The task was escalated (set to blocked) after this run, the last allowed attempt. */
  escalated: z.boolean(),
  startedAt: Timestamp,
  finishedAt: Timestamp.nullable(),
});
export type WorkerRun = z.infer<typeof WorkerRunSchema>;

/** A worker's run with its task title and key (`Worker.currentRun`, `Worker.recentRuns`). */
export const WorkerCurrentRunSchema = WorkerRunSchema.extend({
  taskTitle: z.string(),
  /** Task key (`AWM-12`); null while the project or the task has no key. */
  taskKey: z.string().nullable(),
});
export type WorkerCurrentRun = z.infer<typeof WorkerCurrentRunSchema>;

/** A worker slot as listed by `GET /api/workers`: a normal agent plus its `workers` row. */
export const WorkerSchema = z.object({
  agent: AgentSchema,
  projectId: Id,
  host: z.string(),
  slot: z.number().int(),
  pid: z.number().int().nullable(),
  /** AWM version of the worker process. */
  version: z.string(),
  labelId: Id.nullable(),
  /** Name of the marker label; null = none given, or deleted since. */
  labelName: z.string().nullable(),
  /** Display config of the worker (model, permissionMode, maxAttempts, timeouts, pr). */
  config: z.record(z.string(), z.unknown()),
  startedAt: Timestamp,
  /** Null = running (or crashed: see the agent's staleness). */
  stoppedAt: Timestamp.nullable(),
  /** The open run; null when idle. */
  currentRun: WorkerCurrentRunSchema.nullable(),
  /** Finished runs of the slot agent, newest `finishedAt` first, at most `WORKER_RECENT_RUNS`. */
  recentRuns: z.array(WorkerCurrentRunSchema).default([]),
});
export type Worker = z.infer<typeof WorkerSchema>;

/** `POST /api/workers/register`: registers (or re-registers) the slot agent `worker-<host>-<slot>`. */
export const RegisterWorkerInput = z.object({
  /** Project id or name. */
  project: z.string().min(1).max(200),
  host: z.string().trim().min(1).max(100),
  slot: z.number().int().min(1).max(WORKER_MAX_CONCURRENCY),
  pid: z.number().int().min(0).optional(),
  version: z.string().min(1).max(100),
  /** Marker label name; absent = none. */
  label: LabelName.optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  rootPath: z.string().max(1000).optional(),
  protocolVersion: z.number().int().min(0).max(1000).optional(),
  /**
   * The client's `git remote get-url origin`, in any form (ssh, scp-like, https, with or without `.git`). The server
   * canonicalises it with `canonicalRepoUrl` and ignores it when unparseable (registration never fails because of it).
   */
  repoUrl: z.string().trim().max(500).optional(),
});
export type RegisterWorkerInput = z.infer<typeof RegisterWorkerInput>;

export const RegisterWorkerResultSchema = z.object({
  agentId: Id,
  agentName: z.string(),
  projectId: Id,
  /** The project's review gate (CONTRACT "Review gate"); the worker refuses to run without it. */
  reviewRequired: z.boolean(),
  /** Id of the marker label; null when no label was given. */
  labelId: Id.nullable(),
  ...AgentCredentialFields,
});
export type RegisterWorkerResult = z.infer<typeof RegisterWorkerResultSchema>;

/** `POST /api/workers/:agentId/runs`: opens a run (phase `claim`) on a task the agent holds. */
export const StartWorkerRunInput = z.object({
  taskId: Id,
  branch: z.string().min(1).max(500).optional(),
  worktree: z.string().min(1).max(1000).optional(),
});
export type StartWorkerRunInput = z.infer<typeof StartWorkerRunInput>;

/** `PATCH /api/worker-runs/:id` (the run's agent only): at least one field; an `outcome` finishes the run. */
export const UpdateWorkerRunInput = z
  .object({
    phase: WorkerPhaseSchema.optional(),
    lastOutputAt: Timestamp.optional(),
    sessionId: z.string().min(1).max(200).optional(),
    branch: z.string().min(1).max(500).optional(),
    worktree: z.string().min(1).max(1000).optional(),
    prUrl: z.string().min(1).max(500).optional(),
    outcome: WorkerOutcomeSchema.optional(),
    error: z.string().max(WORKER_ERROR_MAX).optional(),
    escalated: z.boolean().optional(),
    /** Exit code of the Claude session (null = killed); only together with `outcome` (the service answers 409 otherwise). */
    exitCode: z.number().int().nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'At least one field is required' });
export type UpdateWorkerRunInput = z.infer<typeof UpdateWorkerRunInput>;

/** `POST /api/workers/:agentId/stopped`: the worker process exits. */
export const WorkerStoppedInput = z.object({ reason: z.string().min(1).max(500) });
export type WorkerStoppedInput = z.infer<typeof WorkerStoppedInput>;

/** `GET /api/workers?projectId=&includeStopped=`: `includeStopped=true` lists stopped workers too. */
export const WorkersQuery = z.object({
  projectId: z.preprocess(emptyAsAbsent, Id.optional()),
  includeStopped: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
});
export type WorkersQuery = z.output<typeof WorkersQuery>;

/** `GET /api/projects/:id/tasks/index?includeArchived=`. */
export const TaskIndexQuerySchema = z.object({
  includeArchived: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
});
export type TaskIndexQuery = z.output<typeof TaskIndexQuerySchema>;

export const TaskIndexEntrySchema = z.object({
  id: Id,
  /**
   * The task key (`AWM-12`, CONTRACT "Task keys"), null while the project or task has none yet. Absent on servers older
   * than keys in the index.
   */
  key: z.string().nullable().optional(),
  title: z.string(),
  status: StatusSchema,
  archivedAt: Timestamp.nullable(),
  priority: PrioritySchema,
  /** The assignee (per-agent WIP counts in the web), else null. */
  assignedAgentId: Id.nullable(),
  /** The effective parent task (CONTRACT "Parent tasks (epics)"), else null. */
  parentId: Id.nullable(),
  /** The task's milestone, else null (swimlane row counts in the web). */
  milestoneId: Id.nullable(),
  /** The task's sprint, else null = backlog (sprint swimlane row counts in the web). Absent on servers older than sprint grouping. */
  sprintId: Id.nullable().optional(),
  /** The task's label ids in the order of `TaskWithCounts.labels` (name, then id), [] when none (swimlane row counts in the web). */
  labelIds: z.array(Id),
  /**
   * Values of the live groupable custom fields (`GROUPABLE_FIELD_TYPES`: choice = option id, boolean) by field id,
   * only fields with a value (field swimlane row counts in the web). Absent on servers older than field grouping.
   */
  fields: z.record(Id, z.union([z.string(), z.boolean()])).optional(),
});
export type TaskIndexEntry = z.infer<typeof TaskIndexEntrySchema>;

/** Counts over the index's tasks: all, per status, orphaned, needing input (open questions) and archived. */
export const TaskIndexCountsSchema = z.object({
  all: z.number().int(),
  todo: z.number().int(),
  in_progress: z.number().int(),
  in_review: z.number().int(),
  blocked: z.number().int(),
  done: z.number().int(),
  orphaned: z.number().int(),
  needsInput: z.number().int(),
  archived: z.number().int(),
});
export type TaskIndexCounts = z.infer<typeof TaskIndexCountsSchema>;

/**
 * The project's live tasks without the list payload (board order), archived ones only with `includeArchived`, and
 * their counts. Deleted tasks are never included.
 */
export const TaskIndexSchema = z.object({
  tasks: z.array(TaskIndexEntrySchema),
  counts: TaskIndexCountsSchema,
});
export type TaskIndex = z.infer<typeof TaskIndexSchema>;

/** `GET /api/projects/:id/activity?limit=&before=`: `before` = an activity id; only strictly older entries. */
export const ProjectActivityQuerySchema = z.object({
  limit: IntParam(1, 500, 50),
  before: z.preprocess(emptyAsAbsent, Id.optional()),
});
export type ProjectActivityQuery = z.output<typeof ProjectActivityQuerySchema>;

/**
 * `GET /api/tasks/:id/activity?limit=&before=&includeDeleted=`: the task's (and its subtasks') activity, newest
 * first. A deleted task is a 404 unless `includeDeleted` (like `GET /api/tasks/:id`).
 */
export const TaskActivityQuerySchema = z.object({
  limit: IntParam(1, 200, 50),
  before: z.preprocess(emptyAsAbsent, Id.optional()),
  includeDeleted: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
});
export type TaskActivityQuery = z.output<typeof TaskActivityQuerySchema>;

/** `GET /api/projects/:id/milestones/page?limit=&offset=`. */
export const MilestonesPageQuerySchema = z.object({
  limit: IntParam(1, 100, 10),
  offset: IntParam(0, Number.MAX_SAFE_INTEGER, 0),
});
export type MilestonesPageQuery = z.output<typeof MilestonesPageQuerySchema>;

/** One page of milestones in `GET /milestones` order; `total` = all milestones of the project. */
export const MilestonePageItemSchema = MilestoneWithCountsSchema.extend({
  /** ETA / risk; null without a due date or open work. Optional for older servers. */
  forecast: MilestoneForecastSummarySchema.nullable().optional(),
});
export type MilestonePageItem = z.infer<typeof MilestonePageItemSchema>;

export const MilestonesPageSchema = z.object({
  items: z.array(MilestonePageItemSchema),
  total: z.number().int(),
});
export type MilestonesPage = z.infer<typeof MilestonesPageSchema>;

/** A subtask title in a create / add input. */
export const SubtaskTitle = z.string().min(1).max(300);

/** A step of a create input: its title, or `{title, estimate, model}`. */
export type SubtaskSpec = string | { title: string; estimate?: Estimate; model?: SubtaskModel };
/** Zod form of `SubtaskSpec`. */
export const SubtaskSpecSchema = z.union([
  SubtaskTitle,
  z.object({ title: SubtaskTitle, estimate: EstimateSchema.optional(), model: SubtaskModel.optional() }),
]);
/** Title, estimate and model (null = none) of a create-input step. */
export const subtaskSpecOf = (
  s: SubtaskSpec,
): { title: string; estimate: Estimate | null; model: SubtaskModel | null } =>
  typeof s === 'string'
    ? { title: s, estimate: null, model: null }
    : { title: s.title, estimate: s.estimate ?? null, model: s.model ?? null };

export const CreateTaskInput = z.object({
  projectId: Id,
  title: z.string().min(1).max(300),
  description: z.string().max(10000).optional(),
  status: StatusSchema.optional(),
  /** Step titles, or `{title, estimate, model}` for a step with an estimate and / or a model. */
  subtasks: z.array(SubtaskSpecSchema).max(100).optional(),
  /** Acceptance criteria texts, created unticked, before a template's. */
  criteria: CriteriaTexts.optional(),
  agentId: Id.optional(),
  /** Ids of tasks (same project) that must be done before this task can start. */
  blockedBy: z.array(Id).max(MAX_DEPENDENCIES).optional(),
  /** Template name (case-insensitive); its steps are appended after `subtasks`. */
  template: TemplateName.optional(),
  /** Values for the template's parameters (`{{name}}`); see TemplateParam. */
  templateParams: TemplateParamValues.optional(),
  /** Milestone to file the task under, by id (UI / REST). */
  milestoneId: Id.optional(),
  /** Milestone to file the task under, by name (case-insensitive); wins over `milestoneId` when both are given. */
  milestone: MilestoneName.optional(),
  /** Sprint to plan the task into, by id (UI / REST); omitted = backlog. */
  sprintId: Id.optional(),
  /** Sprint by name (case-insensitive) or `active`; wins over `sprintId` when both are given. */
  sprint: SprintRef.optional(),
  /** `p0` urgent | `p1` high | `p2` normal (default) | `p3` low. */
  priority: PrioritySchema.optional(),
  /** Label names (case-insensitive; must exist in the project); win over `labelIds` when both are given. */
  labels: LabelNames.optional(),
  /** Label ids (UI / REST). */
  labelIds: LabelIds.optional(),
  /** The task's own app type by id (UI / REST, CONTRACT "App types"). */
  appTypeId: Id.optional(),
  /** The task's own app type by name (case-insensitive; must exist); wins over `appTypeId`. */
  appType: AppTypeName.optional(),
  /** Custom field values by field id (UI / REST; choice values are option ids); null = unset. */
  fieldValues: FieldValuesById.optional(),
  /** Custom field values by field name (any case; choice values are option names); win over `fieldValues` per field. */
  fields: FieldValuesByName.optional(),
  /** Estimate: `S` | `M` | `L` | `XL` or minutes (CONTRACT "Estimates and actual time"). */
  estimate: EstimateSchema.optional(),
  /** Parent task (an epic, CONTRACT "Parent tasks (epics)") by id; same project. */
  parentId: Id.optional(),
  /** Due date `YYYY-MM-DD` (CONTRACT "Due dates"). */
  dueDate: DueDate.optional(),
  /** Budget in USD for this task (CONTRACT "Budgets"), overriding the project default. */
  budgetUsd: BudgetUsd.optional(),
  /** Only the human can do it (CONTRACT "Owner inbox"). Default false. */
  ownerAction: z.boolean().optional(),
});
export type CreateTaskInput = z.infer<typeof CreateTaskInput>;

/** Max tasks per bulk create (`create_tasks` / `POST /api/projects/:id/tasks/bulk`). */
export const MAX_BULK_TASKS = 200;
/** Max length of a bulk-create item `key`. */
export const BULK_TASK_KEY_MAX = 64;

/** One task of a bulk create: `CreateTaskInput` without `projectId` / `agentId` (given once for the batch), plus `key`. */
export const CreateTasksItem = CreateTaskInput.omit({ projectId: true, agentId: true }).extend({
  /** Batch-local name other items can put in their `blockedBy` (unique within the batch). */
  key: z.string().trim().min(1).max(BULK_TASK_KEY_MAX).optional(),
  /** Task ids (same project) or `key`s of other items of the batch (earlier or later) that must be done first. */
  blockedBy: z.array(Id).max(MAX_DEPENDENCIES).optional(),
  /** Parent task: an existing task id (same project) or the `key` of another item of the batch (earlier or later). */
  parentId: Id.optional(),
});
export type CreateTasksItem = z.infer<typeof CreateTasksItem>;

const uniqueKeys = (items: { key?: string }[]) => {
  const keys = items.flatMap((i) => (i.key === undefined ? [] : [i.key]));
  return new Set(keys).size === keys.length;
};

export const CreateTasksInput = z.object({
  projectId: Id,
  /** Assigns every created task to this agent (like `create_task`). */
  agentId: Id.optional(),
  tasks: z
    .array(CreateTasksItem)
    .min(1)
    .max(MAX_BULK_TASKS)
    .refine(uniqueKeys, { message: 'task keys must be unique within the batch' }),
});
export type CreateTasksInput = z.infer<typeof CreateTasksInput>;

/** `POST /api/projects/:id/tasks/bulk` body: the project comes from the path, the agent from `x-awm-agent-id`. */
export const CreateTasksBody = CreateTasksInput.omit({ projectId: true, agentId: true });
export type CreateTasksBody = z.infer<typeof CreateTasksBody>;

/** A task created by a bulk create (lean: `get_task` / `GET /api/tasks/:id` return the full detail). */
export const CreatedTaskRefSchema = z.object({
  /** The item's `key`, when it had one. */
  key: z.string().optional(),
  id: Id,
  /** The created task's key (`AWM-12`, CONTRACT "Task keys"); `key` above is the batch-local item key. */
  taskKey: z.string().nullish(),
  title: z.string(),
  status: StatusSchema,
  position: z.number().int(),
  /** Resolved prerequisite task ids (keys replaced by the new ids). */
  blockedBy: z.array(Id),
  isReady: z.boolean(),
  /** Ids of the created subtasks, in order (explicit subtasks, then template steps). */
  subtaskIds: z.array(Id),
});
export type CreatedTaskRef = z.infer<typeof CreatedTaskRefSchema>;

/** Bulk create result: one entry per input item, in input order. */
export const CreateTasksResultSchema = z.object({
  tasks: z.array(CreatedTaskRefSchema),
  /** New steps without a `model` (CONTRACT "Subtask model"); absent when none. */
  modelWarning: z.string().optional(),
});
export type CreateTasksResult = z.infer<typeof CreateTasksResultSchema>;

export const UpdateTaskInput = z.object({
  title: z.string().min(1).max(300).optional(),
  description: z.string().max(10000).nullable().optional(),
  status: StatusSchema.optional(),
  notes: z.string().max(20000).nullable().optional(),
  assignedAgentId: Id.nullable().optional(),
  position: z.number().int().optional(),
  /** Replaces the task's prerequisites; `[]` clears them. */
  blockedBy: z.array(Id).max(MAX_DEPENDENCIES).optional(),
  /** Handoff {changed, files, remaining}; null clears it. Its `files` are also merged into the task's linked files. */
  summary: SummaryInput.nullable().optional(),
  /** REPLACES the task's linked files (`[]` clears); use add_links to append. */
  files: z.array(FilePathSchema).max(LINK_LIMITS.filesPerEntity).optional(),
  /** REPLACES the task's linked commits (`[]` clears); use add_links to append. */
  commits: z.array(CommitShaSchema).max(LINK_LIMITS.commitsPerEntity).optional(),
  /** REPLACES the task's linked pull request URLs (`[]` clears); use add_links to append. */
  prs: z.array(PrUrlSchema).max(LINK_LIMITS.prsPerEntity).optional(),
  /** Ids of the Definition-of-Done items verified; only when the task is or becomes done. REPLACES the confirmed set. */
  dodConfirmed: z.array(Id).max(MAX_DOD_ITEMS).optional(),
  /** DoD items that do not apply to this task, each with a reason; same rules as `dodConfirmed`. REPLACES the set. */
  dodNotApplicable: z.array(DodNotApplicableSchema).max(MAX_DOD_ITEMS).optional(),
  /** true archives a done task (409 otherwise), false restores it (CONTRACT "Archiving"). */
  archived: z.boolean().optional(),
  /** Moves the task to a milestone by id; `null` removes it from its milestone. */
  milestoneId: Id.nullable().optional(),
  /** Moves the task to a milestone by name (case-insensitive); `null` removes it. Wins over `milestoneId`. */
  milestone: MilestoneName.nullable().optional(),
  /** Moves the task to a sprint by id; `null` moves it to the backlog. */
  sprintId: Id.nullable().optional(),
  /** Moves the task to a sprint by name (case-insensitive) or `active`; `null` = backlog. Wins over `sprintId`. */
  sprint: SprintRef.nullable().optional(),
  /** `p0` urgent | `p1` high | `p2` normal | `p3` low. */
  priority: PrioritySchema.optional(),
  /** REPLACES the task's labels by name (case-insensitive; `[]` clears). Wins over `labelIds`. */
  labels: LabelNames.optional(),
  /** REPLACES the task's labels by id (`[]` clears). */
  labelIds: LabelIds.optional(),
  /** Sets the task's own app type by id; `null` clears it (the task then inherits, CONTRACT "App types"). */
  appTypeId: Id.nullable().optional(),
  /** Sets the task's own app type by name (case-insensitive); `null` clears it. Wins over `appTypeId`. */
  appType: AppTypeName.nullable().optional(),
  /** MERGES custom field values by field id (only the named fields change; null clears). */
  fieldValues: FieldValuesById.optional(),
  /** MERGES custom field values by field name (any case; option names); win over `fieldValues` per field. */
  fields: FieldValuesByName.optional(),
  /** Estimate: `S` | `M` | `L` | `XL` or minutes; null clears it. */
  estimate: EstimateSchema.nullable().optional(),
  /** Moves the task under this parent task (CONTRACT "Parent tasks (epics)"); `null` makes it top-level. */
  parentId: Id.nullable().optional(),
  /** Due date `YYYY-MM-DD` (CONTRACT "Due dates"); null clears it. */
  dueDate: DueDate.nullable().optional(),
  /** Budget in USD for this task (CONTRACT "Budgets"), overriding the project default; null clears it. */
  budgetUsd: BudgetUsd.nullable().optional(),
  /** Marks / unmarks the task as something only the human can do (CONTRACT "Owner inbox"). */
  ownerAction: z.boolean().optional(),
});
export type UpdateTaskInput = z.infer<typeof UpdateTaskInput>;

/** MCP `update_task` input: `summary` may exceed SUMMARY_TEXT_MAX (see SummaryMcpInput). */
export const UpdateTaskMcpInput = UpdateTaskInput.extend({ summary: SummaryMcpInput.nullable().optional() });
export type UpdateTaskMcpInput = z.infer<typeof UpdateTaskMcpInput>;

/**
 * The fields a bulk update (`PATCH /api/projects/:id/tasks/bulk`, CONTRACT "Bulk update") sets on every selected task.
 * Omitted = unchanged. Labels are added / removed (not replaced), so each task keeps its other labels.
 */
export const BulkTaskPatch = z
  .object({
    status: StatusSchema.optional(),
    priority: PrioritySchema.optional(),
    /** Assigns every task to this agent; `null` unassigns. */
    assignedAgentId: Id.nullable().optional(),
    /** Moves every task to this milestone (id); `null` removes them from their milestone. */
    milestoneId: Id.nullable().optional(),
    /** Moves every task to this sprint (id); `null` moves them to the backlog. */
    sprintId: Id.nullable().optional(),
    estimate: EstimateSchema.nullable().optional(),
    /** Sets every task's due date (`YYYY-MM-DD`); `null` clears it. */
    dueDate: DueDate.nullable().optional(),
    /** true archives (every task must be, or become, done), false unarchives. */
    archived: z.boolean().optional(),
    /** Label ids to add to every task (a task over the label cap is a 409). */
    addLabelIds: LabelIds.optional(),
    /** Label ids to remove from every task (absent ones are ignored). */
    removeLabelIds: LabelIds.optional(),
    /** Custom field values (by field id) MERGED into every task; null clears. */
    fieldValues: FieldValuesById.optional(),
    /** Custom field values (by field name, option names) MERGED into every task; win over `fieldValues` per field. */
    fields: FieldValuesByName.optional(),
    /** Moves every task under this parent task (id); `null` makes them top-level. */
    parentId: Id.nullable().optional(),
  })
  .refine((p) => Object.values(p).some((v) => v !== undefined), { message: 'patch must set at least one field' })
  .refine((p) => !(p.addLabelIds ?? []).some((id) => (p.removeLabelIds ?? []).includes(id)), {
    message: 'a label cannot be added and removed at once',
  });
export type BulkTaskPatch = z.infer<typeof BulkTaskPatch>;

/** `PATCH /api/projects/:id/tasks/bulk`: applies `patch` to every task in `ids` (same project), all or nothing. */
export const BulkUpdateTasksInput = z.object({
  ids: z.array(Id).min(1).max(MAX_BULK_TASKS),
  patch: BulkTaskPatch,
});
export type BulkUpdateTasksInput = z.infer<typeof BulkUpdateTasksInput>;

/** `POST /api/projects/:id/tasks/bulk-delete`: moves every task in `ids` (same project) to the trash, all or nothing. */
export const BulkDeleteTasksInput = z.object({
  ids: z.array(Id).min(1).max(MAX_BULK_TASKS),
});
export type BulkDeleteTasksInput = z.infer<typeof BulkDeleteTasksInput>;

/** Result of a bulk update / delete: the ids of the tasks that changed (a no-op task is left out), in input order. */
export const BulkTasksResultSchema = z.object({
  changed: z.array(Id),
});
export type BulkTasksResult = z.infer<typeof BulkTasksResultSchema>;

/** Prefix of a cloned task's default title. */
export const CLONE_TITLE_PREFIX = 'Copy: ';

/**
 * `POST /api/tasks/:id/clone` / MCP `clone_task` (CONTRACT "Cloning"): a copy of the task as a new `todo` task.
 * Omitted fields keep the original's milestone and the default title `Copy: <title>`.
 */
export const CloneTaskInput = z.object({
  title: z.string().min(1).max(300).optional(),
  /** Milestone of the copy by id; `null` = none. Omitted = the original's. */
  milestoneId: Id.nullable().optional(),
  /** Milestone of the copy by name (case-insensitive); `null` = none. Wins over `milestoneId`. */
  milestone: MilestoneName.nullable().optional(),
});
export type CloneTaskInput = z.infer<typeof CloneTaskInput>;

export const AddSubtasksInput = z.object({
  /** Step titles, or `{title, estimate, model}`. */
  titles: z.array(SubtaskSpecSchema).min(1).max(100),
});
export type AddSubtasksInput = z.infer<typeof AddSubtasksInput>;

export const UpdateSubtaskInput = z.object({
  title: z.string().min(1).max(300).optional(),
  status: SubtaskStatusSchema.optional(),
  notes: z.string().max(20000).nullable().optional(),
  position: z.number().int().optional(),
  /** REPLACES the subtask's linked files (`[]` clears). */
  files: z.array(FilePathSchema).max(LINK_LIMITS.filesPerEntity).optional(),
  /** REPLACES the subtask's linked commits (`[]` clears). */
  commits: z.array(CommitShaSchema).max(LINK_LIMITS.commitsPerEntity).optional(),
  /** Measured effort (normally sent by the AWM plugin); REPLACES the stored one, null clears. */
  effort: EffortInput.nullable().optional(),
  /** Estimate: `S` | `M` | `L` | `XL` or minutes; null clears it. */
  estimate: EstimateSchema.nullable().optional(),
  /** Model that should execute the step: `fable` | `opus` | `sonnet` | `haiku`; null clears it. */
  model: SubtaskModel.nullable().optional(),
});
export type UpdateSubtaskInput = z.infer<typeof UpdateSubtaskInput>;

/** Max length of the comment of a send-back from review. */
export const RETURN_COMMENT_MAX = 2000;

/**
 * `POST /api/tasks/:id/return` (CONTRACT "Review gate"): the human sends a task in review back to `in_progress` with a
 * comment (written as a note entry and sent to the assignee as a direct message). REST only.
 */
export const ReturnTaskInput = z.object({
  comment: z.string().trim().min(1).max(RETURN_COMMENT_MAX),
});
export type ReturnTaskInput = z.infer<typeof ReturnTaskInput>;

/**
 * `POST /api/tasks/:id/move` (CONTRACT "Reordering"): moves the task in front of `beforeId` in the project-wide order
 * (`null`/omitted = end) and, with `status`, changes its status in the same step. A stale `beforeId` (unknown, the task
 * itself, another project, or another status when `status` is given) appends at the end; never 409. REST only.
 */
export const MoveTaskInput = z.object({
  status: StatusSchema.optional(),
  beforeId: Id.nullable().optional(),
});
export type MoveTaskInput = z.infer<typeof MoveTaskInput>;

/** `POST /api/subtasks/:id/move`: moves the subtask in front of sibling `beforeId` (`null`/omitted or stale = end). */
export const MoveSubtaskInput = z.object({
  beforeId: Id.nullable().optional(),
});
export type MoveSubtaskInput = z.infer<typeof MoveSubtaskInput>;

/** `POST /api/tasks/:id/links` only (not MCP): the plugin resolved the task of the one PR from a key marker (CONTRACT "Links"). */
export const AddLinksPrSourceSchema = z.object({
  source: z.literal('plugin'),
  matchedKey: z.string().regex(TASK_KEY_RE),
  matchedIn: PrMatchedInSchema,
});
export type AddLinksPrSource = z.infer<typeof AddLinksPrSourceSchema>;

/** `add_links` / `POST /api/tasks/:id/links`: APPENDS (de-duplicated) to the task, or to `subtaskId`. */
export const AddLinksInput = z
  .object({
    subtaskId: Id.optional(),
    files: z.array(FilePathSchema).max(LINK_LIMITS.filesPerCall).optional(),
    commits: z.array(CommitShaSchema).max(LINK_LIMITS.commitsPerCall).optional(),
    /** Pull request URLs; task-level only (400 together with `subtaskId`). */
    prs: z.array(PrUrlSchema).max(LINK_LIMITS.prsPerCall).optional(),
    /** REST only: records the link source `plugin` for the one PR. */
    prSource: AddLinksPrSourceSchema.optional(),
    /**
     * Optional metadata for SHAs in this call's `commits` (CONTRACT "Commit metadata"): each `sha` equals, is a prefix
     * of, or has as prefix one of `commits` (case-insensitive).
     */
    commitMeta: z.array(CommitMetaInputSchema).max(LINK_LIMITS.commitsPerCall).optional(),
  })
  .refine((v) => (v.files?.length ?? 0) + (v.commits?.length ?? 0) + (v.prs?.length ?? 0) > 0, {
    message: 'provide files, commits or prs',
  })
  .refine((v) => !(v.subtaskId && v.prs?.length), {
    message: 'prs are task-level: omit subtaskId',
    path: ['prs'],
  })
  .refine((v) => !v.prSource || v.prs?.length === 1, {
    message: 'prSource needs exactly one PR',
    path: ['prSource'],
  })
  .refine((v) => (v.commitMeta ?? []).every((m) => (v.commits ?? []).some((c) => shaMatches(m.sha, c))), {
    message: 'every commitMeta sha must match one of commits',
    path: ['commitMeta'],
  });
export type AddLinksInput = z.infer<typeof AddLinksInput>;

/** Result of `add_links`: the target's full current lists plus what this call added. */
export const LinksResultSchema = z.object({
  taskId: Id,
  subtaskId: Id.nullable(),
  files: z.array(z.string()),
  commits: z.array(z.string()),
  /** The task's linked pull request URLs (also for a subtask target: PRs are task-level). */
  prs: z.array(z.string()),
  /** What this call added; `prs` only when it added any. */
  added: LinksSchema.extend({ prs: z.array(z.string()).optional() }),
  /** File overlaps of the files this call added with other open tasks; only when there are any. */
  warnings: z.array(OverlapWarningSchema).optional(),
});
export type LinksResult = z.infer<typeof LinksResultSchema>;

/** Mirrors a todo list onto a task's subtasks (see CONTRACT "Subtask sync"). */
export const SyncSubtasksInput = z.object({
  items: z
    .array(z.object({ title: z.string().min(1).max(300), status: SubtaskStatusSchema, model: SubtaskModel.optional() }))
    .max(100),
  prune: z.boolean().optional(),
});
export type SyncSubtasksInput = z.infer<typeof SyncSubtasksInput>;

export const AddNoteInput = z.object({
  text: z.string().min(1).max(20000),
  subtaskId: Id.optional(),
});
export type AddNoteInput = z.infer<typeof AddNoteInput>;

/** Notes history (CONTRACT "Notes history"): versions kept per task / per subtask; older ones are pruned. */
export const NOTE_VERSIONS_PER_TARGET = 20;

/** A previous text of task or subtask notes, saved when it was replaced or cleared (never for add_note appends). */
export const NoteVersionSchema = z.object({
  id: Id,
  taskId: Id,
  /** null = the task's own notes. */
  subtaskId: Id.nullable(),
  /** The full notes text before the replace / clear. */
  body: z.string(),
  /** Who replaced it; null = the human (UI). */
  agentId: Id.nullable(),
  agentName: z.string().nullable(),
  /** The named user of a human-written row (CONTRACT "Users"); null = an agent or an anonymous UI. */
  userId: Id.nullable(),
  userName: z.string().nullable(),
  /** When the text was replaced. */
  createdAt: Timestamp,
});
export type NoteVersion = z.infer<typeof NoteVersionSchema>;

/** `GET /api/tasks/:id/note-versions?subtaskId=`; omit `subtaskId` for the task's own notes. */
export const ListNoteVersionsQuery = z.object({
  subtaskId: Id.optional(),
});
export type ListNoteVersionsQuery = z.infer<typeof ListNoteVersionsQuery>;

/**
 * `GET /api/tasks/:id/note-entries`: newest first; `subtaskId` = one subtask. Paging: `beforeId` = the oldest entry
 * loaded so far (exclusive; exact also for entries of the same millisecond), or `before` (exclusive, ISO).
 */
export const ListNoteEntriesQuery = z.object({
  subtaskId: Id.optional(),
  before: FilterDatetime.optional(),
  beforeId: Id.optional(),
  limit: z.coerce.number().int().min(1).max(NOTE_ENTRIES_PAGE_MAX).default(NOTE_ENTRIES_PAGE_DEFAULT),
});
export type ListNoteEntriesQuery = z.output<typeof ListNoteEntriesQuery>;

/** `GET /api/tasks/:id/note-entries` response; `total` counts every visible entry of the filter (ignores `before`). */
export const NoteEntriesPageSchema = z.object({ entries: z.array(NoteEntrySchema), total: z.number().int() });
export type NoteEntriesPage = z.infer<typeof NoteEntriesPageSchema>;

/** `GET /api/tasks/:id/documents?subtaskId=`; omitted = the task's and all its live subtasks' documents. */
export const ListDocumentsQuery = z.object({ subtaskId: Id.optional() });
export type ListDocumentsQuery = z.infer<typeof ListDocumentsQuery>;

/** `GET /api/documents/:id?version=&raw=`: a kept older version; `raw=1` answers the Markdown as a download. */
export const GetDocumentQuery = z.object({
  version: z.coerce.number().int().min(1).optional(),
  raw: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
});
export type GetDocumentQuery = z.output<typeof GetDocumentQuery>;

/** `ask_human`: a question to the human about a task (status is not changed). */
export const AskHumanInput = z
  .object({
    question: z.string().min(1).max(2000),
    subtaskId: Id.optional(),
    options: z.array(z.string().min(1).max(MAX_QUESTION_OPTION_LENGTH)).min(1).max(MAX_QUESTION_OPTIONS).optional(),
    /** Addresses one person: an active user's name (case-insensitive, CONTRACT "Users"); omitted = anyone. */
    toUser: z.string().trim().min(1).max(USER_NAME_MAX).optional(),
    /** What the question needs (`QUESTION_KINDS`); omitted = stored as null. */
    kind: QuestionKindSchema.optional(),
    /** The option the agent advises; must be one of `options`. */
    recommended: z.string().min(1).max(MAX_QUESTION_OPTION_LENGTH).optional(),
    /** What the agent does meanwhile. */
    ifNoAnswer: z.string().trim().min(1).max(QUESTION_IF_NO_ANSWER_MAX).optional(),
    /** The topic a standing grant can answer. */
    topic: GrantTopic.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.recommended !== undefined && !v.options?.includes(v.recommended))
      ctx.addIssue({ code: 'custom', path: ['recommended'], message: 'recommended must be one of options' });
  });
export type AskHumanInput = z.infer<typeof AskHumanInput>;

/** `POST /api/questions/:id/answer`. */
export const AnswerQuestionInput = z.object({
  answer: z.string().min(1).max(10000),
});
export type AnswerQuestionInput = z.infer<typeof AnswerQuestionInput>;

/** `POST /api/questions/:id/cancel` and MCP `cancel_question`: optional reason (who decided, where). */
export const CancelQuestionInput = z.object({
  reason: z.string().trim().min(1).max(500).optional(),
});
export type CancelQuestionInput = z.infer<typeof CancelQuestionInput>;

/** `wait_for_answer`: `timeoutSec` 0 = just check. */
export const WaitForAnswerInput = z.object({
  questionId: Id,
  timeoutSec: z.number().int().min(0).optional(),
});
export type WaitForAnswerInput = z.infer<typeof WaitForAnswerInput>;

/** `GET /api/projects/:id/questions?status=`. */
export const ListQuestionsQuery = z.object({
  status: QuestionStatusSchema.optional(),
});
export type ListQuestionsQuery = z.infer<typeof ListQuestionsQuery>;

/** `GET /api/agents/:id/answers?since=`: answers to the agent's questions (CONTRACT "Questions"). */
export const AgentAnswersQuery = z.object({
  since: z.string().datetime().optional(),
});
export type AgentAnswersQuery = z.infer<typeof AgentAnswersQuery>;

/** `GET /api/agents/:id/answers` max rows. */
export const AGENT_ANSWERS_LIMIT = 20;

/** `GET /api/questions` default / max `limit`. */
export const ALL_QUESTIONS_LIMIT_DEFAULT = 200;
export const ALL_QUESTIONS_LIMIT_MAX = 500;

/** `GET /api/questions?status=&limit=`: the questions of every visible project (CONTRACT "Questions"). */
export const AllQuestionsQuery = z.object({
  status: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['open', 'answered', 'provisional']).default('open')),
  limit: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().int().min(1).max(ALL_QUESTIONS_LIMIT_MAX).default(ALL_QUESTIONS_LIMIT_DEFAULT),
  ),
});
export type AllQuestionsQuery = z.infer<typeof AllQuestionsQuery>;

/** A question joined with the name of its project (Inbox, Overview "Needs input", Agents "Waiting on you"). */
/** A row of `GET /api/questions`: the question plus its project name and its task's key / title (the Inbox's title index). */
export const QuestionWithProjectSchema = QuestionSchema.extend({
  projectName: z.string(),
  taskKey: z.string().nullable(),
  taskTitle: z.string(),
});
export type QuestionWithProject = z.infer<typeof QuestionWithProjectSchema>;

/** A row of `GET /api/waiting`: an open question, an owner-action task or a handoff owner action (CONTRACT "Owner inbox"). */
export const WaitingItemSchema = z.object({
  kind: z.enum(['question', 'task', 'handoff']),
  /** Question id (`kind: 'question'`), task id (`'task'`) or `<task id>:<index>` (`'handoff'`). */
  id: Id,
  projectId: Id,
  projectName: z.string(),
  taskId: Id,
  taskKey: z.string().nullable(),
  taskTitle: z.string(),
  /** When the question / the task was created or the handoff written; the row's age. */
  since: Timestamp,
  /** Live, not done tasks that depend on `taskId`, board order. */
  blocks: z.array(TaskRefSchema),
  /** Set iff `kind` is `question`. */
  question: QuestionWithProjectSchema.nullable(),
  /** The action, for `kind: 'handoff'` only. */
  text: z.string().optional(),
});
export type WaitingItem = z.infer<typeof WaitingItemSchema>;

/**
 * `post_message` / `POST /api/messages`. `toAgentId` omitted = everyone. `agentId` is the sender
 * (required over MCP; over REST the `x-awm-agent-id` header is the sender and the body field is ignored).
 */
export const PostMessageInput = z.object({
  projectId: Id,
  text: z.string().trim().min(1).max(MESSAGE_TEXT_MAX),
  toAgentId: Id.optional(),
  agentId: Id.optional(),
});
export type PostMessageInput = z.infer<typeof PostMessageInput>;

/**
 * `read_messages` `markRead` modes (unread mode only): `page` marks everything up to the newest message of the
 * returned page read at once and keeps paging older ones; `all` does the same without a `nextCursor`.
 */
export const READ_MESSAGES_MARK_READ_MODES = ['page', 'all'] as const;
export type ReadMessagesMarkRead = (typeof READ_MESSAGES_MARK_READ_MODES)[number];

/**
 * `read_messages` `kind` filter: `direct` = addressed to the agent or sent by a human; `broadcast` = agent
 * broadcasts (informational); `all` (default) = both.
 */
export const READ_MESSAGES_KINDS = ['direct', 'broadcast', 'all'] as const;
export type ReadMessagesKind = (typeof READ_MESSAGES_KINDS)[number];

/** Max length of the opaque `read_messages` `cursor`. */
export const READ_MESSAGES_CURSOR_MAX = 200;

/**
 * `read_messages`: without `since` returns unread messages and marks them read once the walk reaches the oldest
 * unread one; with `since` re-reads history (never marks read). Both return the newest `limit` first; `cursor` (the
 * `nextCursor` of the previous page, same mode) pages backwards to older ones. A malformed cursor, or one of the
 * other mode, is rejected.
 */
export const ReadMessagesInput = z.object({
  agentId: Id,
  since: z.iso.datetime().optional(),
  limit: z.number().int().min(1).max(READ_MESSAGES_MAX_LIMIT).optional(),
  cursor: z.string().min(1).max(READ_MESSAGES_CURSOR_MAX).optional(),
  markRead: z.enum(READ_MESSAGES_MARK_READ_MODES).optional(),
  kind: z.enum(READ_MESSAGES_KINDS).optional(),
});
export type ReadMessagesInput = z.infer<typeof ReadMessagesInput>;

/** `mark_messages_read`: marks the agent's messages read up to `upTo` (a message id; omitted = the newest). */
export const MarkMessagesReadInput = z.object({
  agentId: Id,
  upTo: Id.optional(),
});
export type MarkMessagesReadInput = z.infer<typeof MarkMessagesReadInput>;

/** `marked`: messages that were unread and are read now; `unread`: what is still unread afterwards. */
export const MarkMessagesReadResultSchema = z.object({
  marked: z.number().int(),
  unread: z.number().int(),
});
export type MarkMessagesReadResult = z.infer<typeof MarkMessagesReadResultSchema>;

/** `GET /api/projects/:id/messages?limit=`. */
export const ListMessagesQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type ListMessagesQuery = z.infer<typeof ListMessagesQuery>;

// ---------------------------------------------------------------------------
// Global overview (CONTRACT "Global overview")
// ---------------------------------------------------------------------------

/** Task statuses that put a task on the global overview (besides open questions). */
export const OVERVIEW_STATUSES = ['in_review', 'blocked', 'in_progress'] as const satisfies readonly Status[];

/** Overview sections in display order: open questions first, then waiting for review, blocked, in progress. */
export const OVERVIEW_GROUPS = ['needs_input', 'in_review', 'blocked', 'in_progress'] as const;
export type OverviewGroup = (typeof OVERVIEW_GROUPS)[number];

/** Agent on the overview: live, or holding an overview task (state is derived from lastSeenAt / staleAt). */
export const OverviewAgentSchema = AgentSchema.extend({ projectName: z.string() });
export type OverviewAgent = z.infer<typeof OverviewAgentSchema>;

/** Overview task: a task list item without description (kept small), plus the project name. */
export const OverviewTaskSchema = TaskWithCountsSchema.omit({ description: true }).extend({
  projectName: z.string(),
});
export type OverviewTask = z.infer<typeof OverviewTaskSchema>;

/** A milestone whose forecast risk is not `ok` (overview tile "milestones at risk"). */
export const OverviewMilestoneSchema = MilestoneForecastSummarySchema.extend({
  id: Id,
  projectId: Id,
  projectName: z.string(),
  name: z.string(),
  dueDate: z.string().nullable(),
  open: z.number().int(),
});
export type OverviewMilestone = z.infer<typeof OverviewMilestoneSchema>;

/** Default and largest number of weekly buckets of the throughput chart (CONTRACT "Metrics"). */
export const METRICS_THROUGHPUT_WEEKS_DEFAULT = 8;
export const METRICS_THROUGHPUT_WEEKS_MAX = 26;

/** One ISO week (Monday 00:00 UTC) of created vs completed tasks (CONTRACT "Metrics"). */
export const ThroughputWeekSchema = z.object({
  /** Monday of the week, `YYYY-MM-DD` (UTC). */
  weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  created: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  /** True for the current, unfinished week. */
  partial: z.boolean(),
});
export type ThroughputWeek = z.infer<typeof ThroughputWeekSchema>;

/** Number of daily buckets of the Overview throughput card (`Overview.throughputDaily`). */
export const OVERVIEW_THROUGHPUT_DAYS = 7;

/** One UTC day of completed tasks (`Overview.throughputDaily`). */
export const ThroughputDaySchema = z.object({
  /** The UTC day, `YYYY-MM-DD`. */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  completed: z.number().int().nonnegative(),
  /** True for today (unfinished day). */
  partial: z.boolean(),
});
export type ThroughputDay = z.infer<typeof ThroughputDaySchema>;

/** Weekly created/completed buckets of a project, oldest first (CONTRACT "Metrics"). */
export const ProjectThroughputSchema = z.object({
  weeks: z.number().int().positive(),
  buckets: z.array(ThroughputWeekSchema),
});
export type ProjectThroughput = z.infer<typeof ProjectThroughputSchema>;

/**
 * Open and done task counts of one actor (CONTRACT "Metrics"): `open` = live, non-archived, non-done tasks assigned to
 * the agent; `done` = completions credited to it in the throughput span. Null `agentId` = completions made in the UI
 * (name METRICS_UI_AGENT_NAME); unassigned open tasks have no row.
 */
export const AgentOpenDoneSchema = z.object({
  agentId: Id.nullable(),
  name: z.string(),
  open: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
});
export type AgentOpenDone = z.infer<typeof AgentOpenDoneSchema>;

/** `GET /api/overview`: cross-project attention list (archived tasks excluded). */
export const OverviewSchema = z.object({
  /** Milestones with an open task and a risk of `at_risk` or `late`, late first, then by due date. */
  atRiskMilestones: z.array(OverviewMilestoneSchema),
  /** Live agents plus the assignees of `tasks`, newest-seen first. */
  agents: z.array(OverviewAgentSchema),
  /** Open-question tasks and tasks in OVERVIEW_STATUSES, ordered by overviewGroupOf rank, then updatedAt desc. */
  tasks: z.array(OverviewTaskSchema),
  /** Created vs completed tasks per week over all projects, oldest first (METRICS_THROUGHPUT_WEEKS_DEFAULT weeks). */
  throughput: z.array(ThroughputWeekSchema),
  /**
   * Completed tasks per UTC day, same rule as `throughput.completed`: exactly OVERVIEW_THROUGHPUT_DAYS zero-filled days,
   * oldest first, today last with `partial: true`. Optional so older payloads still parse; absent in `view=summary`.
   */
  throughputDaily: z.array(ThroughputDaySchema).optional(),
});
export type Overview = z.infer<typeof OverviewSchema>;

/** Query values of `GET /api/overview?view=`: `summary` = the slim payload for Inbox / Agents (CONTRACT "Global overview"). */
export const OVERVIEW_VIEWS = ['summary'] as const;
export type OverviewView = (typeof OVERVIEW_VIEWS)[number];

/** `GET /api/overview` query. */
export const OverviewQuerySchema = z.object({
  view: z.preprocess((v) => (v === '' ? undefined : v), z.enum(OVERVIEW_VIEWS).optional()),
});

/**
 * Overview task of `view=summary`: only what the Inbox ("To review" rows, question task hints) and the Agents page
 * (current task per agent, orphaned banner) read. No description, criteria / child counts, milestone, time or external ref.
 */
export const OverviewSummaryTaskSchema = z.object({
  id: Id,
  key: z.string().nullish(),
  projectId: Id,
  projectName: z.string(),
  title: z.string(),
  status: StatusSchema,
  assignedAgentId: Id.nullable(),
  assignedAgent: TaskAgentRefSchema.nullable(),
  openQuestions: z.number().int().nonnegative(),
  orphaned: z.boolean(),
  updatedAt: Timestamp,
  /** Latest claim or assignment of the current assignee; null when unassigned or not in the activity log. */
  claimedAt: Timestamp.nullable(),
  subtaskCounts: SubtaskCountsSchema,
});
export type OverviewSummaryTask = z.infer<typeof OverviewSummaryTaskSchema>;

/**
 * `GET /api/overview?view=summary`: agents and at-risk milestones as in `Overview`, slim tasks, group counts, no throughput.
 * `tasks` leave out unassigned `blocked` tasks without an open question; `counts` count every overview task.
 */
export const OverviewSummarySchema = z.object({
  atRiskMilestones: z.array(OverviewMilestoneSchema),
  agents: z.array(OverviewAgentSchema),
  /** Number of overview tasks per OVERVIEW_GROUPS group (every group present), including the ones `tasks` leaves out. */
  counts: z.object({
    needs_input: z.number().int().nonnegative(),
    in_review: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
    in_progress: z.number().int().nonnegative(),
  }),
  tasks: z.array(OverviewSummaryTaskSchema),
});
export type OverviewSummary = z.infer<typeof OverviewSummarySchema>;

/** Section of an overview task: `needs_input` when it has open questions, else its status. */
export function overviewGroupOf(task: Pick<TaskWithCounts, 'status' | 'openQuestions'>): OverviewGroup | null {
  if (task.openQuestions > 0) return 'needs_input';
  return (OVERVIEW_STATUSES as readonly Status[]).includes(task.status)
    ? (task.status as (typeof OVERVIEW_STATUSES)[number])
    : null;
}

// ---------------------------------------------------------------------------
// Metrics (CONTRACT "Metrics")
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

/** An agent's session ends after this long without any activity row of that agent. */
export const SESSION_GAP_MS = 30 * 60 * 1000;
/** Window of `GET /api/projects/:id/metrics` when `from` is omitted: this long before `to`. */
export const METRICS_DEFAULT_WINDOW_MS = 30 * DAY_MS;
/** Longest accepted metrics window (`to - from`); the UI's "all" asks for exactly this. */
export const METRICS_MAX_WINDOW_MS = 366 * DAY_MS;
/** At most this many tasks in `ProjectMetrics.tasks` (most recent activity first); totals cover all. */
export const METRICS_TASKS_MAX = 200;
/** Name of the pseudo agent (`agentId: null`) that stands for changes made in the UI. */
export const METRICS_UI_AGENT_NAME = 'You (UI)';

/** `GET /api/projects/:id/metrics` query; see `resolveMetricsWindow` for the defaults and limits. */
export const MetricsQuery = z.object({
  /** Window start, ISO-8601 (offset allowed). Default: `to` - 30 days. */
  from: z.preprocess(emptyAsAbsent, FilterDatetime.optional()),
  /** Window end, ISO-8601 (offset allowed). Default: now. */
  to: z.preprocess(emptyAsAbsent, FilterDatetime.optional()),
  /** Add per-subtask time in status to each task (default false). */
  includeSubtasks: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
  /** Keep archived tasks in the per-task list (default false; totals always include them). */
  includeArchived: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
  /** Weekly throughput buckets, 1..METRICS_THROUGHPUT_WEEKS_MAX (default METRICS_THROUGHPUT_WEEKS_DEFAULT). */
  weeks: z.preprocess(emptyAsAbsent, z.coerce.number().int().min(1).max(METRICS_THROUGHPUT_WEEKS_MAX).optional()),
});
export type MetricsQuery = z.output<typeof MetricsQuery>;

/**
 * Resolves the metrics window: `to` defaults to now, `from` to `to` - METRICS_DEFAULT_WINDOW_MS.
 * Returns an error message when `from >= to` or the window is longer than METRICS_MAX_WINDOW_MS.
 */
export function resolveMetricsWindow(
  query: { from?: string; to?: string },
  nowMs: number,
): { from: string; to: string } | { error: string } {
  const toMs = query.to ? Date.parse(query.to) : nowMs;
  const fromMs = query.from ? Date.parse(query.from) : toMs - METRICS_DEFAULT_WINDOW_MS;
  if (!(fromMs < toMs)) return { error: 'from must be before to' };
  if (toMs - fromMs > METRICS_MAX_WINDOW_MS) return { error: 'window must not exceed 366 days' };
  return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
}

const Ms = z.number().int().nonnegative();

/** Milliseconds spent in each status within the window. */
export const StatusMsSchema = z.object({ todo: Ms, in_progress: Ms, in_review: Ms, done: Ms, blocked: Ms });
export type StatusMs = z.infer<typeof StatusMsSchema>;

export const SubtaskMetricsSchema = z.object({
  id: Id,
  title: z.string(),
  /** Current status (for a deleted subtask: its status when it was deleted). */
  status: SubtaskStatusSchema,
  deleted: z.boolean(),
  statusMs: StatusMsSchema,
});
export type SubtaskMetrics = z.infer<typeof SubtaskMetricsSchema>;

export const TaskMetricsSchema = z.object({
  id: Id,
  title: z.string(),
  /** Current status (for a deleted task: its status when it was deleted). */
  status: StatusSchema,
  deleted: z.boolean(),
  archived: z.boolean(),
  statusMs: StatusMsSchema,
  /** Newest activity row of the task up to `to` (or its creation time). */
  lastActivityAt: Timestamp,
  /** Only with `includeSubtasks=true`: subtasks with time in the window, in board order (deleted ones last). */
  subtasks: z.array(SubtaskMetricsSchema).optional(),
});
export type TaskMetrics = z.infer<typeof TaskMetricsSchema>;

export const AgentMetricsSchema = z.object({
  /** null = the UI pseudo agent (METRICS_UI_AGENT_NAME). */
  agentId: Id.nullable(),
  name: z.string(),
  /** Sessions overlapping the window. */
  sessions: z.number().int().nonnegative(),
  /** Sum / longest of the session durations clipped to the window. */
  totalSessionMs: Ms,
  longestSessionMs: Ms,
  /** Tasks / subtasks whose latest transition to `done` (by this actor) lies in the window and that are still done. */
  tasksCompleted: z.number().int().nonnegative(),
  subtasksCompleted: z.number().int().nonnegative(),
  /** Newest activity row of the actor (or the agent's lastSeenAt, if later); null if none. */
  lastActiveAt: Timestamp.nullable(),
});
export type AgentMetrics = z.infer<typeof AgentMetricsSchema>;

/** At most this many rows in `ProjectMetrics.effort.steps`. */
export const METRICS_EFFORT_STEPS_MAX = 100;

/**
 * Effort of one step: the live subtasks measured in the window whose titles match after trim + lower-case
 * (`title` = the most recently measured original title). Seconds are wall-clock; token averages cover only the
 * entries with token counts (null when none has them).
 */
export const StepEffortSchema = z.object({
  title: z.string(),
  count: Count,
  totalSeconds: Count,
  avgSeconds: z.number().nonnegative(),
  avgInputTokens: z.number().nonnegative().nullable(),
  avgOutputTokens: z.number().nonnegative().nullable(),
  /** Model most used by the measured entries (ties: the most recently measured); null when none has a model. */
  model: z.string().nullable().optional(),
});
export type StepEffort = z.infer<typeof StepEffortSchema>;

/** Effort per measuring agent (`agentId` null = UI / REST, METRICS_UI_AGENT_NAME); same averages as StepEffort. */
export const AgentEffortSchema = z.object({
  agentId: Id.nullable(),
  name: z.string(),
  count: Count,
  totalSeconds: Count,
  avgSeconds: z.number().nonnegative(),
  avgInputTokens: z.number().nonnegative().nullable(),
  avgOutputTokens: z.number().nonnegative().nullable(),
  /** USD cost of the priced entries; null = none priced. */
  costUsd: z.number().nonnegative().nullable().optional(),
});
export type AgentEffort = z.infer<typeof AgentEffortSchema>;

/**
 * Measured effort of one agent over all time (`GET /api/agents/effort`, CONTRACT "Agent effort"): the live subtasks'
 * `effort` entries credited to it. `costUsd` = priced entries only, null when none is priced.
 */
export const AgentCostSchema = z.object({
  agentId: Id,
  projectId: Id,
  entries: Count,
  seconds: Count,
  costUsd: z.number().nonnegative().nullable(),
});
export type AgentCost = z.infer<typeof AgentCostSchema>;

/**
 * Effort per model (`Effort.model`; null = unknown): count and time like AgentEffort, plus token SUMS so the cost of
 * models can be compared. Token sums cover only the entries with token counts (`withTokens`).
 */
export const ModelEffortSchema = z.object({
  model: z.string().nullable(),
  count: Count,
  totalSeconds: Count,
  avgSeconds: z.number().nonnegative(),
  withTokens: Count,
  inputTokens: Count,
  outputTokens: Count,
  cacheReadTokens: Count,
  /** USD cost of the entries with tokens; null = the model has no price (or is unknown). */
  costUsd: z.number().nonnegative().nullable().optional(),
});
export type ModelEffort = z.infer<typeof ModelEffortSchema>;

/**
 * Estimate error of one group (CONTRACT "Estimates and actual time"): tasks completed in the window with an estimate and
 * an actual time; ratio = actual / estimate minutes. `buckets` counts them per ESTIMATE_RATIO_BUCKETS entry (same order).
 */
export const EstimateErrorGroupSchema = z.object({
  /** Template name / agent id; null = tasks without a template / the UI pseudo agent. */
  key: z.string().nullable(),
  name: z.string(),
  count: Count,
  medianRatio: z.number().nonnegative(),
  /** Sum of the estimates and of the actual times, in minutes. */
  estimateMinutes: Count,
  actualMinutes: Count,
  buckets: z.array(Count),
});
export type EstimateErrorGroup = z.infer<typeof EstimateErrorGroupSchema>;

/** `GET /api/projects/:id/metrics`: derived from the activity log on read; durations in ms. */
export const ProjectMetricsSchema = z.object({
  projectId: Id,
  /** Effective window (`from` is never before the project's creation). */
  from: Timestamp,
  to: Timestamp,
  generatedAt: Timestamp,
  totals: z.object({
    /** Summed over every task with time in the window (archived and deleted tasks included). */
    statusMs: StatusMsSchema,
    tasksCompleted: z.number().int().nonnegative(),
    subtasksCompleted: z.number().int().nonnegative(),
    /** Cycle time of the tasks completed in the window: first `in_progress` -> latest `done`. */
    cycleMs: z.object({
      count: z.number().int().nonnegative(),
      medianMs: Ms.nullable(),
      avgMs: Ms.nullable(),
    }),
    /** Lead time of the tasks completed in the window: task `createdAt` -> latest `done`. */
    leadMs: z
      .object({
        count: z.number().int().nonnegative(),
        medianMs: Ms.nullable(),
        avgMs: Ms.nullable(),
      })
      .optional(),
    /** Live, non-archived tasks in `in_progress` now (not replayed to `to`). */
    wip: z.number().int().nonnegative().optional(),
    /** Tasks with time in the window (before the archive filter and the cap). */
    taskCount: z.number().int().nonnegative(),
  }),
  /** Most recent activity first, archived tasks only with `includeArchived`, at most METRICS_TASKS_MAX. */
  tasks: z.array(TaskMetricsSchema),
  /** Actors with a session or a completion in the window: longest total session time first. */
  agents: z.array(AgentMetricsSchema),
  /** Measured subtask effort in the window (CONTRACT "Subtask effort"). */
  effort: z.object({
    steps: z.array(StepEffortSchema),
    agents: z.array(AgentEffortSchema),
    /** Most output tokens first; the unknown model (null) last. */
    models: z.array(ModelEffortSchema),
    /** Cost in USD from the captured tokens and the price table (absent in older servers). */
    cost: z
      .object({
        totalUsd: z.number().nonnegative(),
        pricedEntries: Count,
        /** Entries with tokens whose model has no price or is unknown. */
        unpricedEntries: Count,
        /** Top 10 tasks by cost, highest first. */
        tasks: z.array(
          z.object({
            taskId: Id,
            taskKey: z.string().nullable(),
            title: z.string(),
            costUsd: z.number().nonnegative(),
            /** Effective budget (the task's own, else the project default); null / absent = none. */
            budgetUsd: z.number().positive().nullable().optional(),
          }),
        ),
        /** The effective table (defaults + env), sorted by model key. */
        prices: z.array(
          z.object({
            model: z.string(),
            input: z.number().nonnegative(),
            output: z.number().nonnegative(),
            cacheRead: z.number().nonnegative(),
          }),
        ),
        source: z.enum(['default', 'env']),
      })
      .optional(),
  }),
  /**
   * Estimate error of the tasks completed in the window (CONTRACT "Estimates and actual time"): all of them, per template
   * (the one the task was created from) and per completing agent; most tasks first.
   */
  estimates: z.object({
    total: EstimateErrorGroupSchema,
    templates: z.array(EstimateErrorGroupSchema),
    agents: z.array(EstimateErrorGroupSchema),
  }),
  /** Created vs completed tasks per ISO week, independent of the window (CONTRACT "Metrics"). */
  throughput: ProjectThroughputSchema,
  /** Open and done tasks per assignee (CONTRACT "Metrics"). */
  byAgent: z.array(AgentOpenDoneSchema),
  /** Handoff ratings updated in the window (CONTRACT "Handoff feedback"); absent in older servers. */
  handoffFeedback: HandoffFeedbackStatsSchema.optional(),
});
export type ProjectMetrics = z.infer<typeof ProjectMetricsSchema>;

// ---------------------------------------------------------------------------
// Session timeline (CONTRACT "Session timeline")
// ---------------------------------------------------------------------------

/** Window of `GET /api/projects/:id/timeline` when `from` is omitted: this long before `to`. */
export const TIMELINE_DEFAULT_WINDOW_MS = DAY_MS;
/** Longest accepted timeline window (`to - from`). */
export const TIMELINE_MAX_WINDOW_MS = 31 * DAY_MS;
/** At most this many activity rows (the newest in the window) feed a timeline; more sets `truncated`. */
export const TIMELINE_MAX_ROWS = 20_000;
/** Accepted `gapMin` (session gap in minutes); the default is SESSION_GAP_MS. */
export const TIMELINE_GAP_MIN_MAX = 120;
/** At most this many task ids per timeline session (most recent first). */
export const TIMELINE_SESSION_TASKS_MAX = 10;
/** At most this many segments per timeline session; older ones are folded into one leading `taskId: null` segment. */
export const TIMELINE_SESSION_SEGMENTS_MAX = 50;

/** `GET /api/projects/:id/timeline` query; see `resolveTimelineWindow` for the defaults and limits. */
export const TimelineQuery = z.object({
  /** Window start, ISO-8601 (offset allowed). Default: `to` - 24 hours. */
  from: z.preprocess(emptyAsAbsent, FilterDatetime.optional()),
  /** Window end, ISO-8601 (offset allowed). Default: now. */
  to: z.preprocess(emptyAsAbsent, FilterDatetime.optional()),
  /** Session gap in minutes (1-120). Default: SESSION_GAP_MS (30). */
  gapMin: z.preprocess(emptyAsAbsent, z.coerce.number().int().min(1).max(TIMELINE_GAP_MIN_MAX).optional()),
});
export type TimelineQuery = z.output<typeof TimelineQuery>;

/**
 * Resolves the timeline window: `to` defaults to now, `from` to `to` - TIMELINE_DEFAULT_WINDOW_MS.
 * Returns an error message when `from >= to` or the window is longer than TIMELINE_MAX_WINDOW_MS.
 */
export function resolveTimelineWindow(
  query: { from?: string; to?: string },
  nowMs: number,
): { from: string; to: string } | { error: string } {
  const toMs = query.to ? Date.parse(query.to) : nowMs;
  const fromMs = query.from ? Date.parse(query.from) : toMs - TIMELINE_DEFAULT_WINDOW_MS;
  if (!(fromMs < toMs)) return { error: 'from must be before to' };
  if (toMs - fromMs > TIMELINE_MAX_WINDOW_MS) return { error: 'window must not exceed 31 days' };
  return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
}

/**
 * A part of a session spent on one task: starts at the first row naming a task other than the previous segment's (rows
 * without a task join the current segment, leading ones the first task segment) and ends where the next one starts.
 */
export const TimelineSegmentSchema = z.object({
  /** null: a session without task rows, or the older segments folded together over TIMELINE_SESSION_SEGMENTS_MAX. */
  taskId: Id.nullable(),
  start: Timestamp,
  end: Timestamp,
  eventCount: z.number().int().nonnegative(),
});
export type TimelineSegment = z.infer<typeof TimelineSegmentSchema>;

/** Measured subtask effort attributed to a session (CONTRACT "Session timeline", Effort). */
export const TimelineSessionEffortSchema = z.object({
  /** Measured subtasks. */
  steps: z.number().int().positive(),
  seconds: z.number().int().nonnegative(),
  /** Token sums over the measurements that have the count. */
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  /** The model with the most output tokens; null when no measurement names one. */
  model: z.string().nullable(),
});
export type TimelineSessionEffort = z.infer<typeof TimelineSessionEffortSchema>;

/** One bar: consecutive activity rows of one actor with no gap over `gapMs`, clipped to the window. */
export const TimelineSessionSchema = z.object({
  start: Timestamp,
  /** Equals `start` for a single-row session; `now` while `open`. */
  end: Timestamp,
  /** The agent is live and wrote within the gap, so the bar still grows (`end` = now). */
  open: z.boolean(),
  eventCount: z.number().int().positive(),
  /** Distinct tasks touched, most recent first, at most TIMELINE_SESSION_TASKS_MAX. */
  taskIds: z.array(Id),
  /** Per-task segments tiling the session, oldest first, at most TIMELINE_SESSION_SEGMENTS_MAX (absent from older servers). */
  segments: z.array(TimelineSegmentSchema).optional(),
  /** Measured subtask effort of the session; null when nothing was measured in it (absent from older servers). */
  effort: TimelineSessionEffortSchema.nullable().optional(),
});
export type TimelineSession = z.infer<typeof TimelineSessionSchema>;

export const TIMELINE_MARKER_KINDS = ['done', 'blocked', 'question', 'in_review'] as const;
export const TimelineMarkerKindSchema = z.enum(TIMELINE_MARKER_KINDS);
export type TimelineMarkerKind = z.infer<typeof TimelineMarkerKindSchema>;

/** A point on a lane: task -> done / blocked / in_review, subtask -> blocked, or a question asked. */
export const TimelineMarkerSchema = z.object({
  at: Timestamp,
  kind: TimelineMarkerKindSchema,
  taskId: Id.nullable(),
  subtaskId: Id.nullable(),
});
export type TimelineMarker = z.infer<typeof TimelineMarkerSchema>;

/** A question the lane's agent asked, from asked until answered / cancelled, clipped to the window. */
export const TimelineWaitingSchema = z.object({
  questionId: Id,
  taskId: Id,
  subtaskId: Id.nullable(),
  start: Timestamp,
  /** null while the question is still open and the window reaches now (the UI runs it to now). */
  end: Timestamp.nullable(),
});
export type TimelineWaiting = z.infer<typeof TimelineWaitingSchema>;

/** One row of the chart: an agent, or the UI pseudo agent (`agentId: null`, METRICS_UI_AGENT_NAME). */
export const TimelineLaneSchema = z.object({
  agentId: Id.nullable(),
  name: z.string(),
  /** Seen within AGENT_LIVE_WINDOW_MS (false for the UI lane and unknown agents). */
  live: z.boolean(),
  lastSeenAt: Timestamp.nullable(),
  staleAt: Timestamp.nullable(),
  /** Activity rows in the lane's sessions. */
  eventCount: z.number().int().nonnegative(),
  /** Oldest first. Empty for an agent seen in the window that wrote nothing. */
  sessions: z.array(TimelineSessionSchema),
  /** Oldest first. */
  markers: z.array(TimelineMarkerSchema),
  /** Waiting-on-human spans (questions the agent asked), oldest first (absent from older servers). */
  waiting: z.array(TimelineWaitingSchema).optional(),
  /** The agent has at least one open question now (absent from older servers). */
  waitingOnHuman: z.boolean().optional(),
});
export type TimelineLane = z.infer<typeof TimelineLaneSchema>;

/** `GET /api/projects/:id/timeline`: per-actor sessions derived from the activity log on read. */
export const TimelineSchema = z.object({
  projectId: Id,
  /** Effective window. */
  from: Timestamp,
  to: Timestamp,
  now: Timestamp,
  /** Session gap used (ms). */
  gapMs: z.number().int().positive(),
  /** More than TIMELINE_MAX_ROWS rows in the window: only the newest were used. */
  truncated: z.boolean(),
  /** Lanes with an open session first, then by latest activity; the UI lane last. */
  lanes: z.array(TimelineLaneSchema),
});
export type Timeline = z.infer<typeof TimelineSchema>;

// ---------------------------------------------------------------------------
// Time travel (CONTRACT "Time travel")
// ---------------------------------------------------------------------------

/** At most this many entries in `TimeTravelBoard.restore.unrecoverable` (`unrecoverableTotal` counts all). */
export const TIME_TRAVEL_UNRECOVERABLE_MAX = 50;

/** Task fields time travel reconstructs and a restore writes back. */
export const TIME_TRAVEL_TASK_FIELDS = [
  'title',
  'description',
  'status',
  'assignedAgentId',
  'notes',
  'position',
  'milestoneId',
  'archived',
  'deleted',
  'files',
  'commits',
  'prs',
  'blockedBy',
  'priority',
  /** The task's label ids, sorted. */
  'labels',
  /**
   * The task's stored custom field values (`FieldValue`, option ids) of the project's live (not archived) fields, by
   * field id (unset = absent). One tracked unit: unknown / unrecoverable as a whole.
   */
  'fields',
] as const;
export type TimeTravelTaskField = (typeof TIME_TRAVEL_TASK_FIELDS)[number];

/** Subtask fields time travel reconstructs and a restore writes back. */
export const TIME_TRAVEL_SUBTASK_FIELDS = [
  'title',
  'status',
  'notes',
  'position',
  'deleted',
  'files',
  'commits',
] as const;
export type TimeTravelSubtaskField = (typeof TIME_TRAVEL_SUBTASK_FIELDS)[number];

/** `GET /api/projects/:id/time-travel` and `POST /api/projects/:id/restore` query. */
export const TimeTravelQuery = z.object({
  /** The moment to reconstruct, ISO-8601 (offset allowed); normalised to UTC. */
  at: FilterDatetime,
});
export type TimeTravelQuery = z.output<typeof TimeTravelQuery>;

/** A task as it was at `at` (statuses are opaque strings: whatever the activity log recorded). */
export const TimeTravelTaskSchema = z.object({
  id: Id,
  title: z.string(),
  status: z.string(),
  position: z.number().int(),
  assignedAgentId: Id.nullable(),
  /** May name a milestone deleted since. */
  milestoneId: Id.nullable(),
  archived: z.boolean(),
  /** Priority at `at`. */
  priority: PrioritySchema,
  /**
   * Labels at `at` that still exist, with their current name and colour (a rename is not a task change), sorted by
   * name like `TaskWithCounts.labels`.
   */
  labels: z.array(TaskLabelRefSchema),
  /** Labels the task had at `at` that were deleted since (not in `labels`; a restore cannot put them back). */
  deletedLabels: z.number().int().nonnegative(),
  /** Live subtasks at `at` per status. */
  subtaskCounts: z.record(z.string(), z.number().int().nonnegative()),
  /** `removed` = live at `at`, deleted (or purged) now; `changed` = live both times with `changedFields`. */
  change: z.enum(['removed', 'changed']).nullable(),
  /** Fields (TIME_TRAVEL_TASK_FIELDS) that differ from now, plus `subtasks` when a subtask differs. */
  changedFields: z.array(z.string()),
  /** Fields whose value at `at` cannot be recovered from the log (shown as now); `subtasks` when a subtask has some. */
  unknown: z.array(z.string()),
});
export type TimeTravelTask = z.infer<typeof TimeTravelTaskSchema>;

/** A task that is live now but was not live (not created yet, or in the trash) at `at`. */
export const TimeTravelAddedTaskSchema = z.object({ id: Id, title: z.string(), status: z.string() });
export type TimeTravelAddedTask = z.infer<typeof TimeTravelAddedTaskSchema>;

/**
 * A task / subtask whose `fields` a restore cannot set back (left as they are now; `labels`: only the surviving labels
 * come back; `fields`: custom field values naming an option deleted since keep the surviving options (multi_choice) or
 * the current value (choice)).
 */
export const TimeTravelUnrecoverableSchema = z.object({
  taskId: Id,
  subtaskId: Id.nullable(),
  title: z.string(),
  fields: z.array(z.string()),
});
export type TimeTravelUnrecoverable = z.infer<typeof TimeTravelUnrecoverableSchema>;

/** A task a restore writes (itself or a subtask) that a live agent holds now; that agent gets a direct message after it. */
export const RestoreLiveTaskSchema = z.object({ taskId: Id, title: z.string(), agentId: Id, agentName: z.string() });
export type RestoreLiveTask = z.infer<typeof RestoreLiveTaskSchema>;

/** `GET /api/projects/:id/time-travel?at=`: the board at `at`, its difference to now and the restore preview. */
export const TimeTravelBoardSchema = z.object({
  projectId: Id,
  at: Timestamp,
  now: Timestamp,
  /** Tasks live at `at` (archived ones included), in project order (`position`, then creation, then id). */
  tasks: z.array(TimeTravelTaskSchema),
  /** Tasks live now that were not live at `at`, in project order. */
  added: z.array(TimeTravelAddedTaskSchema),
  restore: z.object({
    /** Tasks + subtasks a restore would write (0 = nothing to restore). */
    changes: z.number().int().nonnegative(),
    tasks: z.number().int().nonnegative(),
    subtasks: z.number().int().nonnegative(),
    /** Pass to `POST /api/projects/:id/restore`; changes whenever the planned writes change. */
    token: z.string(),
    /** At most TIME_TRAVEL_UNRECOVERABLE_MAX entries. */
    unrecoverable: z.array(TimeTravelUnrecoverableSchema),
    unrecoverableTotal: z.number().int().nonnegative(),
    /** Tasks the restore writes that are held by a live (not stale, not removed) agent now, in plan order. */
    liveAgentTasks: z.array(RestoreLiveTaskSchema),
  }),
});
export type TimeTravelBoard = z.infer<typeof TimeTravelBoardSchema>;

/** At most this many `affectedTasks` in a `project.restored` activity row and its webhook `data` (`affectedTasksTotal` counts all). */
export const RESTORE_AFFECTED_TASKS_MAX = 20;

/** What a restore did, per entity kind: moved to the trash, brought back from it, or fields written back. */
export const RestoreKindCountsSchema = z.object({
  trashed: z.number().int().nonnegative(),
  restored: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
});
export type RestoreKindCounts = z.infer<typeof RestoreKindCountsSchema>;

/**
 * `data` of a `project.restored` webhook delivery (CONTRACT "Webhooks"): a summary only, never the backup's local path
 * nor every restored row.
 */
export const ProjectRestoredWebhookDataSchema = z.object({
  at: Timestamp,
  changes: z.number().int().nonnegative(),
  tasks: z.number().int().nonnegative(),
  subtasks: z.number().int().nonnegative(),
  counts: z.object({ tasks: RestoreKindCountsSchema, subtasks: RestoreKindCountsSchema }),
  /** Tasks the restore wrote (itself or a subtask), plan order, at most RESTORE_AFFECTED_TASKS_MAX. */
  affectedTasks: z.array(z.object({ id: Id, title: z.string() })),
  affectedTasksTotal: z.number().int().nonnegative(),
});
export type ProjectRestoredWebhookData = z.infer<typeof ProjectRestoredWebhookDataSchema>;

/** `POST /api/projects/:id/restore?at=` body: the preview's token (a stale one is a 409). */
export const RestoreBoardInput = z.object({ token: z.string().min(1).max(200) });
export type RestoreBoardInput = z.infer<typeof RestoreBoardInput>;

export const RestoreBoardResultSchema = z.object({
  projectId: Id,
  at: Timestamp,
  /** The database copy written before any change. */
  backupPath: z.string(),
  changes: z.number().int().nonnegative(),
  tasks: z.number().int().nonnegative(),
  subtasks: z.number().int().nonnegative(),
  /** Live agents that got a direct message because the restore wrote tasks they hold (`liveAgentTasks`). */
  notifiedAgentIds: z.array(Id),
});
export type RestoreBoardResult = z.infer<typeof RestoreBoardResultSchema>;

// ---------------------------------------------------------------------------
// Changelog export (CONTRACT "Changelog export")
// ---------------------------------------------------------------------------

/** A changelog entry's `summary` is truncated to this many chars (ending in "…"). */
export const EXPORT_SUMMARY_MAX_CHARS = 2000;
export const EXPORT_FORMATS = ['json', 'md'] as const;
export const ExportFormatSchema = z.enum(EXPORT_FORMATS);
export type ExportFormat = z.infer<typeof ExportFormatSchema>;

/** `YYYY-MM-DD` (a whole UTC day) or an ISO-8601 datetime (offset allowed). */
const DateOrDatetime = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Resolves export bounds to UTC ISO timestamps: a date-only `since` is that day's `00:00:00.000Z`, a date-only
 * `until` its `23:59:59.999Z` (both inclusive, UTC); datetimes are normalised with `toISOString()`.
 */
export function resolveChangelogRange(since?: string, until?: string): { since: string | null; until: string | null } {
  const bound = (v: string | undefined, end: boolean) => {
    if (!v) return null;
    if (DATE_ONLY_RE.test(v)) return `${v}T${end ? '23:59:59.999' : '00:00:00.000'}Z`;
    return new Date(v).toISOString();
  };
  return { since: bound(since, false), until: bound(until, true) };
}

/** `GET /api/projects/:id/export` query. */
export const ExportQuery = z
  .object({
    /** Response format: `json` (ProjectChangelog, default) or `md` (text/markdown). */
    format: z.preprocess(emptyAsAbsent, ExportFormatSchema.default('json')),
    /** Inclusive lower bound on the completion time (`YYYY-MM-DD` = start of that UTC day). */
    since: z.preprocess(emptyAsAbsent, DateOrDatetime.optional()),
    /** Inclusive upper bound on the completion time (`YYYY-MM-DD` = end of that UTC day). */
    until: z.preprocess(emptyAsAbsent, DateOrDatetime.optional()),
    /** List each entry's done subtasks (default false). */
    includeSubtasks: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
    /** Keep archived done tasks (default true: they are typical changelog material). */
    includeArchived: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
  })
  .refine(
    (q) => {
      const r = resolveChangelogRange(q.since, q.until);
      return r.since === null || r.until === null || r.since <= r.until;
    },
    { message: 'since must not be after until', path: ['since'] },
  );
export type ExportQuery = z.output<typeof ExportQuery>;

export const CHANGELOG_SUMMARY_SOURCES = ['handoff', 'notes'] as const;
export const ChangelogSummarySourceSchema = z.enum(CHANGELOG_SUMMARY_SOURCES);
export type ChangelogSummarySource = z.infer<typeof ChangelogSummarySourceSchema>;

/** One completed task. */
export const ChangelogEntrySchema = z.object({
  taskId: Id,
  title: z.string(),
  /** Latest transition to `done` (metrics replay; creation in `done` counts); fallback: the task's `createdAt`. */
  completedAt: Timestamp,
  /** Agent name on that transition; null = the UI or unknown. */
  completedBy: z.string().nullable(),
  /** Handoff `changed`, else the newest task-level note entry, else the last timestamped notes paragraph (older boards); capped. */
  summary: z.string().nullable(),
  /** Where `summary` came from; null when there is none. */
  summarySource: ChangelogSummarySourceSchema.nullable(),
  /** Handoff `remaining` plus its typed lists as Markdown lines ('' = nothing left or no handoff). */
  remaining: z.string(),
  /** Commit SHAs linked to the task itself (as stored). */
  commits: z.array(z.string()),
  /** Files linked to the task itself. */
  files: z.array(z.string()),
  /** Subtasks that are not done. */
  openSubtasks: z.number().int().nonnegative(),
  archived: z.boolean(),
  /**
   * Custom field values in portable form (CONTRACT "Custom fields"): by field name, option names, live fields with a
   * value only; omitted when none.
   */
  fields: z.record(z.string(), FieldValueSchema).optional(),
  /** Only with `includeSubtasks`: the done subtasks, board order. */
  subtasks: z.array(z.object({ title: z.string(), status: SubtaskStatusSchema })).optional(),
  /** The task's due date `YYYY-MM-DD`, else null. */
  dueDate: DueDate.nullable(),
  /** USD cost of the task's measured subtask effort (4 decimals, estimate); null = nothing priced; absent in older servers. */
  costUsd: z.number().nonnegative().nullable().optional(),
});
export type ChangelogEntry = z.infer<typeof ChangelogEntrySchema>;

/** `GET /api/projects/:id/export?format=json`: done tasks with summaries, newest completion first. */
export const ProjectChangelogSchema = z.object({
  project: z.object({ id: Id, name: z.string() }),
  /** Resolved inclusive bounds (UTC); null = open. */
  since: Timestamp.nullable(),
  until: Timestamp.nullable(),
  generatedAt: Timestamp,
  total: z.number().int().nonnegative(),
  entries: z.array(ChangelogEntrySchema),
  /** Sum of the entries' `costUsd`; null = no entry priced; absent in older servers. */
  costUsd: z.number().nonnegative().nullable().optional(),
});
export type ProjectChangelog = z.infer<typeof ProjectChangelogSchema>;

// ---------------------------------------------------------------------------
// Outgoing webhooks (CONTRACT "Webhooks")
// ---------------------------------------------------------------------------

/** Activity types about webhook configuration itself; never delivered to webhooks. */
export const WEBHOOK_ACTIVITY_TYPES = [
  'webhook.created',
  'webhook.updated',
  'webhook.deleted',
  'webhook.disabled',
] as const satisfies readonly ActivityType[];
export type WebhookActivityType = (typeof WEBHOOK_ACTIVITY_TYPES)[number];

/** Subscribable webhook events: every activity type except `webhook.*` (one taxonomy with the activity log). */
export const WEBHOOK_EVENT_TYPES = ACTIVITY_TYPES.filter(
  (t): t is Exclude<ActivityType, WebhookActivityType> => !t.startsWith('webhook.'),
);
export const WebhookEventTypeSchema = z.enum(WEBHOOK_EVENT_TYPES);
export type WebhookEventType = z.infer<typeof WebhookEventTypeSchema>;

/**
 * Event of a delivery: an activity type, `ping` for "Send test", `project.digest` for the periodic project digest
 * (CONTRACT "Project digest"; sent to the one webhook named in the project's digest setting, not subscribable), or
 * `notification` for a notification routed to the owner of a personal webhook (CONTRACT "Watchers and notifications").
 */
export const WebhookDeliveryEventSchema = z.union([
  WebhookEventTypeSchema,
  z.literal('ping'),
  z.literal('project.digest'),
  z.literal('notification'),
]);
export type WebhookDeliveryEvent = z.infer<typeof WebhookDeliveryEventSchema>;

/** Body format: `json` = the AWM envelope; the others render a chat / push message. */
export const WEBHOOK_FORMATS = ['json', 'slack', 'discord', 'ntfy'] as const;
export const WebhookFormatSchema = z.enum(WEBHOOK_FORMATS);
export type WebhookFormat = z.infer<typeof WebhookFormatSchema>;

export const DELIVERY_STATUSES = ['pending', 'sending', 'success', 'failed'] as const;
export const DeliveryStatusSchema = z.enum(DELIVERY_STATUSES);
export type DeliveryStatus = z.infer<typeof DeliveryStatusSchema>;

/** Limits and policy of outgoing webhooks. */
export const WEBHOOK_LIMITS = {
  /** Webhooks per project. */
  maxPerProject: 20,
  /** Custom headers per webhook. */
  maxHeaders: 5,
  /** Attempts per delivery (the first one included). */
  maxAttempts: 6,
  /** Consecutive finally-failed deliveries that disable a webhook. */
  autoDisableAfter: 10,
  /** Pending deliveries per webhook; beyond it new deliveries are stored as `failed` ("queue full"). */
  maxPending: 500,
  /** Finished deliveries are kept this many days ... */
  retentionDays: 7,
  /** ... and at most this many per webhook. */
  keepPerWebhook: 200,
  /** Request deadline (connect + response). */
  timeoutMs: 10_000,
  /** Bytes of the response body read; `responseSnippet` keeps at most `snippetMax` chars of it. */
  responseReadBytes: 1024,
  snippetMax: 512,
  errorMax: 500,
  /** Strings in the envelope's `data` are truncated to this many chars. */
  envelopeStringMax: 4000,
  /** Max serialised envelope size in bytes (larger `data` is replaced by `{truncated: true}`). */
  envelopeMaxBytes: 64 * 1024,
} as const;

/** Wait after failed attempt n (1-based), +-20 % jitter: 10 s, 30 s, 2 min, 10 min, 30 min. */
export const WEBHOOK_RETRY_DELAYS_MS = [10_000, 30_000, 120_000, 600_000, 1_800_000] as const;

/** Events and status filter the UI pre-selects for the Slack / Discord / ntfy presets. */
export const WEBHOOK_PRESET_EVENTS = [
  'task.status_changed',
  'question.asked',
] as const satisfies readonly WebhookEventType[];
export const WEBHOOK_PRESET_TO_STATUSES = ['done', 'blocked'] as const satisfies readonly Status[];

/** Activity types filtered by `toStatuses` (on `payload.to`). */
export const WEBHOOK_STATUS_EVENTS = [
  'task.status_changed',
  'subtask.status_changed',
] as const satisfies readonly WebhookEventType[];

/** Result of the last delivery of a webhook. */
export const WebhookLastDeliverySchema = z.object({
  status: DeliveryStatusSchema,
  /** Last attempt time, else when it was queued. */
  at: Timestamp,
  responseStatus: z.number().int().nullable(),
});

/** A webhook as returned by the API. The full URL, the secret and header values are write-only. */
export const WebhookSchema = z.object({
  id: Id,
  projectId: Id,
  name: z.string(),
  /** Masked URL, e.g. `https://hooks.slack.com/services/…a9Xz`. */
  urlDisplay: z.string(),
  /** `host[:port]` of the URL. */
  urlHost: z.string(),
  format: WebhookFormatSchema,
  events: z.array(WebhookEventTypeSchema),
  /** Only `*.status_changed` rows whose `payload.to` is in the list are sent; null = all. */
  toStatuses: z.array(StatusSchema).nullable(),
  enabled: z.boolean(),
  hasSecret: z.boolean(),
  headerNames: z.array(z.string()),
  consecutiveFailures: z.number().int(),
  /** Why the server disabled it (auto-disable), else null. */
  disabledReason: z.string().nullable(),
  lastDelivery: WebhookLastDeliverySchema.nullable(),
  /** Owner of a personal webhook (gets only that user's routed notifications, CONTRACT "Webhooks"); null = project webhook. */
  userId: Id.nullable(),
  userName: z.string().nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Webhook = z.infer<typeof WebhookSchema>;

const WebhookEntityRef = z.object({ id: Id, title: z.string(), status: StatusSchema.nullable() });

/** Body of the `json` format (version 1); also stored per delivery and rendered for the other formats. */
export const WebhookEnvelopeSchema = z.object({
  version: z.literal(1),
  event: WebhookDeliveryEventSchema,
  /** The activity row; null for `ping`. */
  activityId: Id.nullable(),
  occurredAt: Timestamp,
  project: z.object({ id: Id, name: z.string() }),
  /** The task (status null when it was deleted). */
  task: WebhookEntityRef.nullable(),
  subtask: WebhookEntityRef.nullable(),
  /** Acting agent; null = the UI or the server. */
  agent: z.object({ id: Id, name: z.string() }).nullable(),
  /** The activity payload (strings truncated to 4000 chars). */
  data: z.record(z.string(), z.unknown()),
  /** Link to the task (or project) in the AWM UI (`AWM_PUBLIC_URL` or the server URL); null when unknown. */
  url: z.string().nullable(),
});
export type WebhookEnvelope = z.infer<typeof WebhookEnvelopeSchema>;

export const WebhookDeliverySchema = z.object({
  id: Id,
  webhookId: Id,
  projectId: Id,
  activityId: Id.nullable(),
  event: WebhookDeliveryEventSchema,
  status: DeliveryStatusSchema,
  attempts: z.number().int(),
  /** When the next attempt is due (`pending` only). */
  nextAttemptAt: Timestamp.nullable(),
  lastAttemptAt: Timestamp.nullable(),
  responseStatus: z.number().int().nullable(),
  /** First chars of the response body (<= 512). */
  responseSnippet: z.string().nullable(),
  error: z.string().nullable(),
  durationMs: z.number().int().nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type WebhookDelivery = z.infer<typeof WebhookDeliverySchema>;

export const WebhookDeliveryDetailSchema = WebhookDeliverySchema.extend({ envelope: WebhookEnvelopeSchema });
export type WebhookDeliveryDetail = z.infer<typeof WebhookDeliveryDetailSchema>;

/** Header names the server sets itself (plus every `x-awm-*`); custom headers may not use them. */
export const WEBHOOK_RESERVED_HEADERS = [
  'host',
  'content-length',
  'content-type',
  'connection',
  'transfer-encoding',
  'user-agent',
] as const;

/** Problem with a custom header name, or null when it is allowed. */
export function webhookHeaderNameError(name: string): string | null {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(name)) return 'Header names: 1-64 letters, digits or dashes';
  const lower = name.toLowerCase();
  if ((WEBHOOK_RESERVED_HEADERS as readonly string[]).includes(lower) || lower.startsWith('x-awm-'))
    return `Header ${name} is set by AWM`;
  return null;
}

/** Custom header value: max 1000 chars, no CR / LF / NUL. */
export const WebhookHeaderValue = z
  .string()
  .max(1000)
  .refine((v) => !/[\r\n\0]/.test(v), { message: 'Header values must not contain CR, LF or NUL' });

const WebhookHeaders = z.record(z.string(), WebhookHeaderValue).superRefine((h, ctx) => {
  const names = Object.keys(h);
  if (names.length > WEBHOOK_LIMITS.maxHeaders) {
    ctx.addIssue({ code: 'custom', message: `At most ${WEBHOOK_LIMITS.maxHeaders} headers` });
  }
  const seen = new Set<string>();
  for (const name of names) {
    const problem = webhookHeaderNameError(name);
    if (problem) ctx.addIssue({ code: 'custom', path: [name], message: problem });
    if (seen.has(name.toLowerCase())) ctx.addIssue({ code: 'custom', path: [name], message: 'Duplicate header name' });
    seen.add(name.toLowerCase());
  }
});

const WebhookUrl = z.url({ protocol: /^https?$/ }).max(2000);
const WebhookEvents = z.array(WebhookEventTypeSchema).min(1).max(WEBHOOK_EVENT_TYPES.length).transform(dedupe);
const WebhookToStatuses = z.array(StatusSchema).min(1).max(STATUSES.length).transform(dedupe);
/** Signing secret length bounds. */
export const WEBHOOK_SECRET_MIN = 16;
const WebhookSecret = z.string().min(WEBHOOK_SECRET_MIN).max(256);
const WebhookName = z.string().trim().min(1).max(100);

/** `POST /api/projects/:id/webhooks`. `events` is required (1+) unless `personal` (then it is ignored). */
export const CreateWebhookInput = z
  .object({
    name: WebhookName,
    url: WebhookUrl,
    format: WebhookFormatSchema.default('json'),
    events: z.array(WebhookEventTypeSchema).max(WEBHOOK_EVENT_TYPES.length).transform(dedupe).default([]),
    toStatuses: WebhookToStatuses.nullable().optional(),
    /** HMAC-SHA256 signing secret (`X-AWM-Signature`); write-only. */
    secret: WebhookSecret.optional(),
    /** Extra request headers (e.g. ntfy `Authorization`); values are write-only. */
    headers: WebhookHeaders.optional(),
    enabled: z.boolean().optional(),
    /** Personal webhook of the signed-in user: receives only the notifications routed to them (`event: 'notification'`). */
    personal: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (!v.personal && v.events.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['events'],
        message: 'Pick at least one event (or make the webhook personal)',
      });
    }
  });
/** Request body as sent (format optional). */
export type CreateWebhookInput = z.input<typeof CreateWebhookInput>;
/** Parsed body (defaults applied, lists deduplicated). */
export type CreateWebhookData = z.output<typeof CreateWebhookInput>;

/** `PATCH /api/webhooks/:id`: omitted = keep; `secret` / `headers` `null` clears (`headers` replaces the whole map). */
export const UpdateWebhookInput = z.object({
  name: WebhookName.optional(),
  url: WebhookUrl.optional(),
  format: WebhookFormatSchema.optional(),
  events: WebhookEvents.optional(),
  toStatuses: WebhookToStatuses.nullable().optional(),
  secret: WebhookSecret.nullable().optional(),
  headers: WebhookHeaders.nullable().optional(),
  enabled: z.boolean().optional(),
});
export type UpdateWebhookInput = z.input<typeof UpdateWebhookInput>;
export type UpdateWebhookData = z.output<typeof UpdateWebhookInput>;

/** `GET /api/webhooks/:id/deliveries?limit=&status=`. */
export const ListDeliveriesQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  status: DeliveryStatusSchema.optional(),
});
export type ListDeliveriesQuery = z.output<typeof ListDeliveriesQuery>;

/**
 * Masked display form of a webhook URL: origin, the first path segment when there are more, `…`, and the
 * last 4 chars of path + query when it is longer than 8 chars (`https://hooks.slack.com/services/…a9Xz`).
 */
export function maskWebhookUrl(raw: string): { urlDisplay: string; urlHost: string } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { urlDisplay: '…', urlHost: '' };
  }
  const origin = `${u.protocol}//${u.host}/`;
  const rest = `${u.pathname.slice(1)}${u.search}`;
  if (!rest) return { urlDisplay: origin, urlHost: u.host };
  const segments = u.pathname.slice(1).split('/');
  const prefix = segments.length > 1 && segments[0] ? `${segments[0]}/` : '';
  const tail = rest.length > 8 ? rest.slice(-4) : '';
  return { urlDisplay: `${origin}${prefix}…${tail}`, urlHost: u.host };
}

// ---------------------------------------------------------------------------
// Server-sent events (server -> browser)
// ---------------------------------------------------------------------------

/** Activity types whose `activity.added` event carries an `ActivityHint` (CONTRACT "Live events"). */
export const HINTED_ACTIVITY_TYPES = [
  'task.status_changed',
  'subtask.status_changed',
  'agent.registered',
  'question.asked',
  'task.orphaned',
  'agent.stale',
  'comment.mentioned',
] as const satisfies readonly ActivityType[];
export type HintedActivityType = (typeof HINTED_ACTIVITY_TYPES)[number];

/** Max length of the titles / question text copied into an `ActivityHint` (longer values end with `…`). */
export const ACTIVITY_HINT_TEXT_MAX = 120;

/**
 * Small summary of the activity row behind an `activity.added` event, enough for a desktop notification
 * without a fetch. Only set for HINTED_ACTIVITY_TYPES.
 */
export const ActivityHintSchema = z.object({
  /** The activity row id (also part of the event dedupe key). */
  id: Id,
  type: ActivityTypeSchema,
  /** Status before / after (`*.status_changed` only). */
  from: StatusSchema.optional(),
  status: StatusSchema.optional(),
  /** Task title (rows with a task). */
  title: z.string().max(ACTIVITY_HINT_TEXT_MAX).optional(),
  /** Subtask title (rows with a subtask). */
  subtaskTitle: z.string().max(ACTIVITY_HINT_TEXT_MAX).optional(),
  /** Question text (`question.asked` only). */
  question: z.string().max(ACTIVITY_HINT_TEXT_MAX).optional(),
  /** Acting agent; null = the UI. For `agent.*` / `task.orphaned` the agent the row is about. */
  agentName: z.string().nullable(),
  /** `agent.registered` only: true when this call created the agent (first registration of the name). */
  isNew: z.boolean().optional(),
  /** `comment.mentioned` only: excerpt of the comment (COMMENT_EXCERPT_MAX). */
  comment: z.string().max(COMMENT_EXCERPT_MAX).optional(),
  /** `comment.mentioned` only: the users mentioned by this comment (or added by its edit). */
  mentionedUserIds: z.array(Id).optional(),
  /** `question.asked` only: true when it was answered provisionally (owner away); such a question never notifies. */
  provisional: z.boolean().optional(),
});
export type ActivityHint = z.infer<typeof ActivityHintSchema>;

// --- Project leases (CONTRACT "Project leases") ---
export const LEASE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const LeaseNameSchema = z.string().regex(LEASE_NAME_RE);
export type LeaseName = z.infer<typeof LeaseNameSchema>;
export const LEASE_TTL_DEFAULT_SECONDS = 1800;
export const LEASE_TTL_MIN_SECONDS = 10;
export const LEASE_TTL_MAX_SECONDS = 7200;
export const LEASE_WAIT_MAX_SECONDS = 120;
/** A waiter that has not called acquire again for this long leaves the queue. */
export const LEASE_WAITER_TTL_SECONDS = 180;

export const LeaseAgentRefSchema = z.object({ id: Id, name: z.string(), staleAt: z.string().nullable() });
export type LeaseAgentRef = z.infer<typeof LeaseAgentRefSchema>;

export const LeaseHolderSchema = z.object({
  agentId: Id,
  agent: LeaseAgentRefSchema.nullable(),
  taskId: Id.nullable(),
  taskKey: z.string().nullable(),
  note: z.string().nullable(),
  ttlSeconds: z.number().int(),
  acquiredAt: z.string(),
  renewedAt: z.string(),
  expiresAt: z.string(),
});
export type LeaseHolder = z.infer<typeof LeaseHolderSchema>;

export const LeaseWaiterSchema = z.object({
  agentId: Id,
  agent: LeaseAgentRefSchema.nullable(),
  taskId: Id.nullable(),
  taskKey: z.string().nullable(),
  note: z.string().nullable(),
  enqueuedAt: z.string(),
  seenAt: z.string(),
  position: z.number().int().min(1),
});
export type LeaseWaiter = z.infer<typeof LeaseWaiterSchema>;

export const LeaseStateSchema = z.object({
  projectId: Id,
  name: LeaseNameSchema,
  holder: LeaseHolderSchema.nullable(),
  queue: z.array(LeaseWaiterSchema),
});
export type LeaseState = z.infer<typeof LeaseStateSchema>;

/** Every name with a live holder or live waiters, sorted by name. */
export const ListLeasesResultSchema = z.object({ leases: z.array(LeaseStateSchema) });
export type ListLeasesResult = z.infer<typeof ListLeasesResultSchema>;

const LeaseTtlSchema = z.number().int().min(LEASE_TTL_MIN_SECONDS).max(LEASE_TTL_MAX_SECONDS);

export const AcquireLeaseInputSchema = z.object({
  name: LeaseNameSchema,
  ttlSeconds: LeaseTtlSchema.optional(),
  wait: z.boolean().default(false),
  timeoutSec: z.number().int().min(0).max(LEASE_WAIT_MAX_SECONDS).default(0),
  /** Task id or key the lease is held for. */
  taskId: z.string().min(1).optional(),
  note: z.string().max(500).optional(),
});
export type AcquireLeaseInput = z.input<typeof AcquireLeaseInputSchema>;

export const AcquireLeaseResultSchema = z.object({
  acquired: z.boolean(),
  state: LeaseStateSchema,
  /** 1-based queue position while waiting; null when acquired or not queued. */
  position: z.number().int().min(1).nullable(),
});
export type AcquireLeaseResult = z.infer<typeof AcquireLeaseResultSchema>;

export const RenewLeaseInputSchema = z.object({
  name: LeaseNameSchema,
  ttlSeconds: LeaseTtlSchema.optional(),
  /** REST only: a host process renews for the holder, so the lease outlives a removed or stale agent. */
  processBound: z.boolean().optional(),
  /** REST only: the holder's `acquiredAt` this call is meant for; another acquisition is a 409 and stays untouched. */
  acquiredAt: z.string().optional(),
});
export type RenewLeaseInput = z.infer<typeof RenewLeaseInputSchema>;
export const RenewLeaseResultSchema = z.object({ state: LeaseStateSchema });
export type RenewLeaseResult = z.infer<typeof RenewLeaseResultSchema>;

export const ReleaseLeaseInputSchema = z.object({
  name: LeaseNameSchema,
  /** REST only, as in RenewLeaseInput. */
  acquiredAt: z.string().optional(),
});
export type ReleaseLeaseInput = z.infer<typeof ReleaseLeaseInputSchema>;
export const LEASE_RELEASE_REASONS = ['released', 'expired', 'stale', 'forced'] as const;
export type LeaseReleaseReason = (typeof LEASE_RELEASE_REASONS)[number];
export const ReleaseLeaseResultSchema = z.object({
  released: z.boolean(),
  /** The caller left the queue (it was a waiter). */
  left: z.boolean(),
  state: LeaseStateSchema,
});
export type ReleaseLeaseResult = z.infer<typeof ReleaseLeaseResultSchema>;

// --- Number reservations (CONTRACT "Number reservations") ---
export const COUNTER_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const CounterNameSchema = z.string().regex(COUNTER_NAME_RE);
export type CounterName = z.infer<typeof CounterNameSchema>;
export const CounterKindSchema = z.enum(['int', 'semver']);
export type CounterKind = z.infer<typeof CounterKindSchema>;
export const CounterBumpSchema = z.enum(['major', 'minor', 'patch']);
export type CounterBump = z.infer<typeof CounterBumpSchema>;

/** Kind + zero-pad width of the well-known counters; any other name is derived from its first floor. */
export const COUNTER_PRESETS: Record<string, { kind: CounterKind; width: number }> = {
  migration: { kind: 'int', width: 4 },
  protocol: { kind: 'int', width: 0 },
  'plugin-version': { kind: 'semver', width: 0 },
};

export const ReservationStatusSchema = z.enum(['active', 'released']);
export type ReservationStatus = z.infer<typeof ReservationStatusSchema>;
/**
 * Why a reservation was released: `released` = release_reservation; `superseded` = main passed the task's own value
 * and it was replaced; `merged` = a reserve with a floor at or above another task's value (that value is on main);
 * `task_done` / `task_deleted` = its task was finished / trashed (CONTRACT "Number reservations").
 */
export const ReservationReleaseReasonSchema = z.enum(['released', 'superseded', 'merged', 'task_done', 'task_deleted']);
export type ReservationReleaseReason = z.infer<typeof ReservationReleaseReasonSchema>;

export const NumberReservationSchema = z.object({
  id: Id,
  projectId: Id,
  counter: CounterNameSchema,
  value: z.string(),
  taskId: Id.nullable(),
  taskKey: z.string().nullable(),
  agent: LeaseAgentRefSchema.nullable(),
  userId: z.string().nullable(),
  note: z.string().nullable(),
  status: ReservationStatusSchema,
  releaseReason: ReservationReleaseReasonSchema.nullable(),
  createdAt: z.string(),
  releasedAt: z.string().nullable(),
});
export type NumberReservation = z.infer<typeof NumberReservationSchema>;

export const CounterStateSchema = z.object({
  name: CounterNameSchema,
  kind: CounterKindSchema,
  width: z.number().int().min(0),
  floor: z.string().nullable(),
  /** max(floor, active values); null while the floor is null and nothing is reserved. */
  current: z.string().nullable(),
  /** What a reserve would give now with the default bump; null while the floor is null. */
  next: z.string().nullable(),
  /** Active reservations by value; plus the newest 20 released ones when includeReleased. */
  reservations: z.array(NumberReservationSchema),
});
export type CounterState = z.infer<typeof CounterStateSchema>;

export const ListReservationsInputSchema = z.object({
  counter: CounterNameSchema.optional(),
  includeReleased: z.boolean().optional(),
});
export type ListReservationsInput = z.infer<typeof ListReservationsInputSchema>;
/** Every counter of the project, sorted by name. */
export const ListReservationsResultSchema = z.object({ counters: z.array(CounterStateSchema) });
export type ListReservationsResult = z.infer<typeof ListReservationsResultSchema>;

/** Max `count` of one `reserve_number` call. */
export const RESERVE_COUNT_MAX = 20;
export const ReserveNumberInputSchema = z.object({
  counter: CounterNameSchema,
  /** Task id or key the number is reserved for. */
  taskId: z.string().min(1),
  /**
   * Highest value currently on the main branch; raises the counter floor. Omitted (or "0") on a new counter: it
   * starts from zero ("0" / "0.0.0"), so the first value is 1 / 0.0.1.
   */
  floor: z.string().min(1).max(40).optional(),
  /** Semver counters only; default 'patch'. */
  bump: CounterBumpSchema.optional(),
  note: z.string().max(500).optional(),
  /** Consecutive values to reserve for the task (default 1, max RESERVE_COUNT_MAX), one reservation row each. */
  count: z.number().int().min(1).max(RESERVE_COUNT_MAX).optional(),
});
export type ReserveNumberInput = z.input<typeof ReserveNumberInputSchema>;
export const ReserveNumberResultSchema = z.object({
  /** The first (lowest) reserved value's reservation. */
  reservation: NumberReservationSchema,
  /** Every value the task holds on this counter after the call, ascending (`count` of them). */
  values: z.array(z.string()),
  /** The task already held a still-valid reservation, returned unchanged. */
  reused: z.boolean(),
  /** The task's earlier reservation that was released because main passed it. */
  superseded: NumberReservationSchema.nullable(),
  counter: CounterStateSchema,
});
export type ReserveNumberResult = z.infer<typeof ReserveNumberResultSchema>;

export const ReleaseReservationInputSchema = z.object({ reservationId: Id });
export type ReleaseReservationInput = z.infer<typeof ReleaseReservationInputSchema>;
export const ReleaseReservationResultSchema = z.object({ reservation: NumberReservationSchema });
export type ReleaseReservationResult = z.infer<typeof ReleaseReservationResultSchema>;

// ---------------------------------------------------------------------------
// Advisory path reservations (reserve_paths / release_paths)
// ---------------------------------------------------------------------------

/** Max patterns per reserve_paths / release_paths call and max length of one pattern. */
export const RESERVE_PATHS_MAX = 50;
export const PATH_PATTERN_MAX = 500;

/** A repo-relative path or glob (`*`, `**`, `?`; see pathPatterns.ts), trimmed. */
export const PathPatternSchema = z.string().trim().min(1).max(PATH_PATTERN_MAX);

/** A path or glob a task's agent intends to touch; cleared when the task is done or released. */
export const PathReservationSchema = z.object({
  id: Id,
  taskId: Id,
  taskKey: z.string().nullable().optional(),
  projectId: Id,
  agentId: Id.nullable(),
  pattern: z.string(),
  createdAt: Timestamp,
});
export type PathReservation = z.infer<typeof PathReservationSchema>;

export const ReservePathsInputSchema = z.object({
  paths: z.array(PathPatternSchema).min(1).max(RESERVE_PATHS_MAX),
});
export type ReservePathsInput = z.infer<typeof ReservePathsInputSchema>;

/** `paths` omitted = release every reservation of the task. */
export const ReleasePathsInputSchema = z.object({
  paths: z.array(PathPatternSchema).max(RESERVE_PATHS_MAX).optional(),
});
export type ReleasePathsInput = z.infer<typeof ReleasePathsInputSchema>;

/** A reserved pattern overlaps another open task's reservation: a warning only, never an error. */
export const PathConflictWarningSchema = z.object({
  pattern: z.string(),
  otherTaskId: Id,
  otherTaskKey: z.string().nullable(),
  otherPattern: z.string(),
  message: z.string(),
});
export type PathConflictWarning = z.infer<typeof PathConflictWarningSchema>;

export const ReservePathsResultSchema = z.object({
  /** Every reservation the task holds after the call. */
  reservations: z.array(PathReservationSchema),
  warnings: z.array(PathConflictWarningSchema),
});
export type ReservePathsResult = z.infer<typeof ReservePathsResultSchema>;

const COUNTER_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const COUNTER_INT_RE = /^\d+$/;

/** Parses a raw value for a counter kind (int -> number, semver -> [major, minor, patch]); null when it does not match. */
export function parseCounterValue(kind: CounterKind, raw: string): number | [number, number, number] | null {
  const s = raw.trim();
  if (kind === 'int') return COUNTER_INT_RE.test(s) ? Number(s) : null;
  const m = COUNTER_SEMVER_RE.exec(s);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Kind + width for a counter: the preset for a known name, else derived from its first floor. */
export function inferCounterShape(name: string, floor: string): { kind: CounterKind; width: number } {
  const preset = COUNTER_PRESETS[name];
  if (preset) return preset;
  const f = floor.trim();
  if (COUNTER_SEMVER_RE.test(f)) return { kind: 'semver', width: 0 };
  return { kind: 'int', width: f.length > 1 && f.startsWith('0') ? f.length : 0 };
}

/** Numeric comparison (-1, 0, 1) of two values of one kind; unparsable values sort lowest. */
export function compareCounterValues(kind: CounterKind, a: string, b: string): number {
  const pa = parseCounterValue(kind, a);
  const pb = parseCounterValue(kind, b);
  if (pa === null || pb === null) return pa === pb ? 0 : pa === null ? -1 : 1;
  if (typeof pa === 'number' && typeof pb === 'number') return Math.sign(pa - pb);
  const ta = pa as [number, number, number];
  const tb = pb as [number, number, number];
  for (let i = 0; i < 3; i++) if (ta[i] !== tb[i]) return Math.sign(ta[i]! - tb[i]!);
  return 0;
}

/** Renders an int zero-padded to `width`; a semver triplet as `x.y.z`. */
export function formatCounterValue(kind: CounterKind, width: number, value: number | [number, number, number]): string {
  if (kind === 'semver') return (value as [number, number, number]).join('.');
  return String(value).padStart(width, '0');
}

/** The value after `base`: int + 1, semver bumped by `bump` (default patch; lower parts reset to 0). */
export function bumpCounterValue(kind: CounterKind, width: number, base: string, bump: CounterBump = 'patch'): string {
  const p = parseCounterValue(kind, base);
  if (p === null) throw new Error(`invalid ${kind} value "${base}"`);
  if (kind === 'int') return formatCounterValue('int', width, (p as number) + 1);
  const [ma, mi, pa] = p as [number, number, number];
  const next: [number, number, number] =
    bump === 'major' ? [ma + 1, 0, 0] : bump === 'minor' ? [ma, mi + 1, 0] : [ma, mi, pa + 1];
  return formatCounterValue('semver', 0, next);
}

export const ServerEventSchema = z.object({
  type: z.enum([
    'project.changed',
    'project.deleted',
    'task.changed',
    'subtask.changed',
    'activity.added',
    'agent.changed',
    'question.changed',
    'message.changed',
    'template.changed',
    'milestone.changed',
    'sprint.changed',
    'label.changed',
    'app_type.changed',
    'view.changed',
    'webhook.changed',
    'schedule.changed',
    'decision.changed',
    'review.changed',
    'field.changed',
    'notification.changed',
    'watchers.changed',
    'comment.changed',
    'worker.changed',
    'lease.changed',
    'reservation.changed',
    'device.changed',
    'tips.changed',
    'agent.tool_calls',
    'settings.changed',
  ]),
  projectId: Id,
  taskId: Id.optional(),
  subtaskId: Id.optional(),
  /**
   * Task-scoped `task.changed` (CONTRACT "Events"): the task's status after the change, so the web refetches only that
   * Board column. Absent = unknown (project-wide events, or a task row that is gone): the client refetches every column.
   */
  status: StatusSchema.optional(),
  /** `task.changed` only, with `status`: the status before, when this change moved the task to another status. */
  from: StatusSchema.optional(),
  /** Set on `question.changed`. */
  questionId: Id.optional(),
  /** Set on `activity.added` for HINTED_ACTIVITY_TYPES. */
  activity: ActivityHintSchema.optional(),
  /** Set on `webhook.changed`. */
  webhookId: Id.optional(),
  /** Set on `notification.changed`: the user whose feed or settings changed (sent only to that user's sockets). */
  userId: Id.optional(),
  /** Set on `lease.changed`: the project lease name whose holder or queue changed. */
  name: LeaseNameSchema.optional(),
  /**
   * Set on `device.changed` (CONTRACT "Devices and forward-auth"): the device that was requested, approved, rejected,
   * revoked, renamed, deleted or got a new host session. Board-wide (`projectId` = `BOARD_EVENT_PROJECT_ID`); reaches
   * only sockets whose user may manage users.
   */
  deviceId: Id.optional(),
  /**
   * Set on `tips.changed` (daily Features tips report written or replaced): the report's `day`. `projectId` is the
   * report's project, or `BOARD_EVENT_PROJECT_ID` for the all-projects report.
   */
  day: z.string().optional(),
  /** Set on `agent.tool_calls` (CONTRACT "Tool-call trace"): the agent whose call buffer got new calls. */
  agentId: Id.optional(),
});
export type ServerEvent = z.infer<typeof ServerEventSchema>;

// ---------------------------------------------------------------------------
// WebSocket live-update contract (`GET /api/ws`, see CONTRACT "WebSocket")
// ---------------------------------------------------------------------------

/** Subprotocol offered by the client; an unknown one is closed with WS_CLOSE_PROTOCOL_ERROR. */
export const AWM_WS_PROTOCOL = 'awm.v1' as const;
/** Value of `hello.v`. */
export const AWM_WS_VERSION = 1 as const;

/** Close codes. 1xxx are standard, 4xxx are application codes. */
export const WS_CLOSE_PROTOCOL_ERROR = 1002;
/** Service restart: the server is draining (deploy); reconnect at once, it lands on the other colour. */
export const WS_CLOSE_SERVICE_RESTART = 1012;
/** Not authenticated; the client emits `awm:unauthorized` and does not retry. */
export const WS_CLOSE_UNAUTHORIZED = 4401;
/** Too many sockets for this user / IP. */
export const WS_CLOSE_TOO_MANY = 4429;

/** Resume ring buffer: whichever limit is hit first drops the oldest events. */
export const WS_RESUME_BUFFER_MAX = 1000;
export const WS_RESUME_BUFFER_MS = 5 * 60_000;
/** Heartbeat interval (server ping frames, client app-level `ping`). */
export const WS_HEARTBEAT_MS = 25_000;
/** How long a socket caches the project ids its user may see (cleared at once by any `project.changed`). */
export const WS_ACCESS_TTL_MS = 10_000;

/** Reads over WebSocket (`req` / `res`): max requests one socket may have in flight; more get `res` 429. */
export const WS_RPC_MAX_INFLIGHT = 16;
/** Max length of a `req` path (with its query string). */
export const WS_RPC_MAX_PATH = 2048;
/** Max size of one inbound text frame in characters; a larger one gets `error` (the socket stays open). */
export const WS_MAX_FRAME_CHARS = 65_536;
/** Request headers a `req` may carry (others are dropped). */
export const WS_RPC_REQUEST_HEADERS = ['accept', 'if-none-match'] as const;
/** Response headers copied into `res.headers` (lower case). */
export const WS_RPC_RESPONSE_HEADERS = ['etag', 'retry-after', 'last-modified'] as const;

/** Client -> server. */
export const WsClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribe'),
    /** Project ids to receive, or '*' for all. `agent.changed` / `project.changed` always pass. */
    projects: z.union([z.array(z.string().min(1)), z.literal('*')]),
    /** Also deliver hinted `activity.added` events from every project (desktop notifications). */
    hints: z.boolean(),
  }),
  z.object({ type: z.literal('ping') }),
  z.object({
    type: z.literal('resume'),
    instanceId: z.string().min(1),
    seq: z.number().int().nonnegative(),
  }),
  /**
   * A read over the socket, answered by `res` with the same `id`. Only `GET` of a JSON endpoint under `/api/` is
   * served (else `res` 405 / 400 / 406); it runs through the same guards as REST with the upgrade's credentials.
   */
  z.object({
    type: z.literal('req'),
    /** Correlation id chosen by the client, echoed in `res`. */
    id: z.string().min(1).max(64),
    method: z.string().min(1).max(16),
    /** Starts with `/api/`; may carry a query string. */
    path: z.string().min(1).max(WS_RPC_MAX_PATH),
    headers: z.record(z.string(), z.string().max(1024)).optional(),
  }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;

/** Server -> client. */
export const WsServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    v: z.number().int().positive(),
    /** Random per server process; a changed id means `seq` restarted. */
    instanceId: z.string().min(1),
    /** Latest seq at connect time. */
    seq: z.number().int().nonnegative(),
    serverVersion: z.string(),
    /** `reads`: this socket serves `req` (GET reads). Absent on older servers: reads stay on REST. */
    features: z.object({ reads: z.boolean().optional() }).optional(),
  }),
  z.object({
    type: z.literal('event'),
    seq: z.number().int().nonnegative(),
    event: ServerEventSchema,
  }),
  /** Replay impossible (other instance, seq out of buffer): the client invalidates everything. */
  z.object({ type: z.literal('resync'), reason: z.string() }),
  z.object({ type: z.literal('pong') }),
  z.object({ type: z.literal('error'), code: z.string(), message: z.string() }),
  /** The answer to `req` `id`: the HTTP status, selected headers and the parsed JSON body (null when empty). */
  z.object({
    type: z.literal('res'),
    id: z.string().min(1),
    status: z.number().int().min(100).max(599),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.unknown(),
  }),
]);
export type WsServerMessage = z.infer<typeof WsServerMessageSchema>;

/** Agent is considered "live" if it called the server within this window. */
export const AGENT_LIVE_WINDOW_MS = 2 * 60 * 1000;

/**
 * Default stale threshold: an agent silent for longer than this is "stale" and tasks it holds become
 * claimable by others (CONTRACT "Claiming", "Agent staleness"). The server's `--stale-after` /
 * `AWM_STALE_AFTER_MIN` overrides it (0 disables time-based staleness). Must be >= AGENT_LIVE_WINDOW_MS,
 * which only drives the live dot.
 */
export const AGENT_STALE_AFTER_MS = 15 * 60 * 1000;

/**
 * True when the agent is stale: the server marked it (`staleAt` set), or it was last seen more than
 * `staleAfterMs` ago (an unparseable timestamp counts as stale). `staleAfterMs <= 0` disables the time rule.
 */
export function isAgentStale(
  agent: Pick<Agent, 'lastSeenAt'> & { staleAt?: string | null },
  now: number = Date.now(),
  staleAfterMs: number = AGENT_STALE_AFTER_MS,
): boolean {
  if (agent.staleAt) return true;
  if (staleAfterMs <= 0) return false;
  const t = Date.parse(agent.lastSeenAt);
  return Number.isNaN(t) || now - t > staleAfterMs;
}

/** Statuses whose tasks are never orphaned: finished, or waiting for the human's review (CONTRACT "Review gate"). */
export const NOT_ORPHANABLE_STATUSES = ['done', 'in_review'] as const satisfies readonly Status[];

/** `orphaned` of a task: not done / in review and its assignee has been marked stale by the server. */
export function isTaskOrphaned(task: { status: Status; assignedAgent: { staleAt?: string | null } | null }): boolean {
  return !(NOT_ORPHANABLE_STATUSES as readonly Status[]).includes(task.status) && !!task.assignedAgent?.staleAt;
}

/** Task statuses `claim_task` accepts. */
export const CLAIMABLE_STATUSES = ['todo', 'in_progress'] as const satisfies readonly Status[];

/**
 * Whether `agentId` may claim the task now: status in CLAIMABLE_STATUSES, ready (every `blockedBy`
 * task done), and the task is unassigned, already held by `agentId`, or held by a stale agent
 * (see isAgentStale; `staleAfterMs` is the server's configured threshold).
 */
export function isTaskClaimableBy(
  task: Pick<TaskWithCounts, 'status' | 'assignedAgentId' | 'assignedAgent' | 'isReady'>,
  agentId: string,
  now: number = Date.now(),
  staleAfterMs: number = AGENT_STALE_AFTER_MS,
): boolean {
  if (!(CLAIMABLE_STATUSES as readonly Status[]).includes(task.status)) return false;
  if (!task.isReady) return false;
  if (!task.assignedAgentId || task.assignedAgentId === agentId) return true;
  return !task.assignedAgent || isAgentStale(task.assignedAgent, now, staleAfterMs);
}

// ---------------------------------------------------------------------------
// GitHub issues (CONTRACT "GitHub integration")
// ---------------------------------------------------------------------------

/** Imported titles longer than this are cut (with `…`); the task title limit. */
export const GITHUB_TITLE_MAX = 300;
/** Imported bodies longer than this are cut with a `[truncated, see <url>]` line; the task description limit. */
export const GITHUB_BODY_MAX = 10000;
/** Max issue numbers per import call. */
export const GITHUB_IMPORT_NUMBERS_MAX = 50;

export interface ExternalRef {
  provider: 'github';
  /** `owner/repo`. */
  repo: string;
  number: number;
  /** Issue page on github.com. */
  url: string;
}

/** `github:owner/repo#123` for a repo and issue number. */
export function formatGithubRef(repo: string, number: number): string {
  return `github:${repo}#${number}`;
}

const EXTERNAL_REF_RE = /^github:([^/#\s]+\/[^/#\s]+)#([1-9][0-9]{0,9})$/;

/** Parses a task's `externalRef`; null for null / an unknown format. */
export function parseExternalRef(ref: string | null | undefined): ExternalRef | null {
  if (!ref) return null;
  const m = EXTERNAL_REF_RE.exec(ref);
  if (!m || !GITHUB_REPO_RE.test(m[1]!)) return null;
  const repo = m[1]!;
  const number = Number(m[2]);
  return { provider: 'github', repo, number, url: `https://github.com/${repo}/issues/${number}` };
}

/** `owner/repo` of a github.com repository URL (`https://github.com/owner/repo[.git][/...]`), else null. */
export function githubRepoFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (!['github.com', 'www.github.com'].includes(u.hostname.toLowerCase())) return null;
  const [owner, rawRepo] = u.pathname.split('/').filter(Boolean);
  if (!owner || !rawRepo) return null;
  const repo = `${owner}/${rawRepo.replace(/\.git$/i, '')}`;
  return GithubRepoSchema.safeParse(repo).success ? repo : null;
}

/** The repository GitHub calls use: `githubRepo`, else derived from a github.com `repoUrl`, else null. */
export function effectiveGithubRepo(project: Pick<Project, 'githubRepo' | 'repoUrl'>): string | null {
  return project.githubRepo ?? githubRepoFromUrl(project.repoUrl);
}

/**
 * `{repo: 'owner/name', number}` of a github.com pull request URL (`https://github.com/owner/repo/pull/N`, trailing
 * path such as `/files`, query and hash tolerated), else null (other hosts, issues, malformed numbers).
 */
export function parsePrUrl(url: string | null | undefined): { repo: string; number: number } | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  if (!['github.com', 'www.github.com'].includes(u.hostname.toLowerCase())) return null;
  if (u.port) return null;
  const [owner, name, kind, num] = u.pathname.split('/').filter(Boolean);
  if (!owner || !name || kind !== 'pull' || !num || !/^[1-9]\d{0,9}$/.test(num)) return null;
  const repo = `${owner}/${name}`;
  if (!GithubRepoSchema.safeParse(repo).success) return null;
  return { repo, number: Number(num) };
}

export const GITHUB_ISSUE_STATES = ['open', 'closed', 'all'] as const;
export const GithubIssueStateFilterSchema = z.enum(GITHUB_ISSUE_STATES);

/** One issue in the import picker; `taskId` = the task already linked to it in this project, else null. */
export const GithubIssueSummarySchema = z.object({
  number: z.number().int(),
  title: z.string(),
  state: z.enum(['open', 'closed']),
  labels: z.array(z.string()),
  url: z.string(),
  updatedAt: Timestamp,
  taskId: Id.nullable(),
});
export type GithubIssueSummary = z.infer<typeof GithubIssueSummarySchema>;

/** `GET /api/projects/:id/github/issues` query (`labels` = comma-separated, all must match). */
export const ListGithubIssuesQuery = z.object({
  state: GithubIssueStateFilterSchema.default('open'),
  labels: z.string().trim().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListGithubIssuesQuery = z.input<typeof ListGithubIssuesQuery>;

/** `POST /api/projects/:id/github/import`: `numbers` wins over the filters. */
export const ImportGithubIssuesInput = z.object({
  numbers: z.array(z.number().int().min(1)).min(1).max(GITHUB_IMPORT_NUMBERS_MAX).optional(),
  state: GithubIssueStateFilterSchema.optional(),
  labels: z.array(z.string().trim().min(1).max(100)).max(10).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type ImportGithubIssuesInput = z.infer<typeof ImportGithubIssuesInput>;

export const ImportGithubIssuesResultSchema = z.object({
  created: z.array(z.object({ number: z.number().int(), taskId: Id })),
  skipped: z.array(z.object({ number: z.number().int(), taskId: Id })),
  errors: z.array(z.object({ number: z.number().int(), error: z.string() })),
});
export type ImportGithubIssuesResult = z.infer<typeof ImportGithubIssuesResultSchema>;

/** `GET /api/github/status`; never contains the token. */
export const GithubStatusSchema = z.object({
  /** False when the server binds to a non-loopback host with auth off (`--no-auth`) and without `AWM_GITHUB_REMOTE=1`. */
  enabled: z.boolean(),
  /** A token was found (env or `gh auth token`). */
  configured: z.boolean(),
  tokenSource: z.enum(['env', 'gh']).nullable(),
  /** Why GitHub calls are unavailable, else null. */
  reason: z.string().nullable(),
});
export type GithubStatus = z.infer<typeof GithubStatusSchema>;

/** `POST /api/projects/:id/prs/sync` response (CONTRACT "GitHub integration"): what one PR key sync did. */
export const SyncPrsResultSchema = z.object({
  /** PRs read from GitHub (0 when the list was unchanged, HTTP 304). */
  checked: z.number().int().nonnegative(),
  /** PR links added, one per (task, PR). */
  linked: z.array(
    z.object({
      taskId: Id,
      /** The task key that matched (`AWM-12`). */
      key: z.string(),
      url: z.string(),
      matchedIn: PrMatchedInSchema,
    }),
  ),
  /** Matches not linked: the task already has the PR cap, or a human unlinked that PR from it. */
  skipped: z.number().int().nonnegative(),
  /** True when the sync did nothing because PR key matching is off for the project. */
  disabled: z.boolean().optional(),
});
export type SyncPrsResult = z.infer<typeof SyncPrsResultSchema>;

// ---------------------------------------------------------------------------
// Board review (CONTRACT "Board review"): deterministic heuristics over the board, read-only
// ---------------------------------------------------------------------------

/** Limits of the board review report. */
export const REVIEW_LIMITS = {
  /** Findings listed per kind in a stored / delivered report (`counts` still count all). */
  listMax: 20,
  /** Chars of one free-text field (title, detail) of a finding. */
  textMax: 200,
  /** Newest open tasks compared for near-duplicate titles. */
  maxTasks: 1000,
} as const;

/**
 * Kinds of finding: `stale_in_progress` (no task activity for `staleDays`), `thin_todo` (empty description or fewer
 * than `minSteps` steps; owner-action tasks are skipped), `duplicate_title` (near-duplicate open task titles, reported on the newer task),
 * `orphaned` (held by a stale agent), `old_question` (open for `questionDays`), `overdue_milestone` (past its due
 * date with open tasks), `unassigned_in_progress` (in progress for over a day with no assignee or a removed one).
 */
export const REVIEW_FINDING_KINDS = [
  'stale_in_progress',
  'thin_todo',
  'duplicate_title',
  'orphaned',
  'old_question',
  'overdue_milestone',
  'unassigned_in_progress',
] as const;
export const ReviewFindingKindSchema = z.enum(REVIEW_FINDING_KINDS);
export type ReviewFindingKind = z.infer<typeof ReviewFindingKindSchema>;

/** Thresholds of a project without stored review settings. */
export const DEFAULT_REVIEW_THRESHOLDS = {
  staleDays: 3,
  questionDays: 2,
  minSteps: 2,
  duplicateThreshold: 0.8,
} as const;
/** Days after which a todo task of a stale or removed agent is unassigned, when none was saved. */
export const DEFAULT_UNASSIGN_DAYS = 3;
/** Cron of the review schedule when none was saved (weekdays 08:00 in the settings' time zone). */
export const DEFAULT_REVIEW_CRON = '0 8 * * 1-5';

const ReviewDays = z.number().int().min(1).max(90);
const ReviewMinSteps = z.number().int().min(0).max(10);
const ReviewDuplicateThreshold = z.number().min(0.5).max(1);

/** Heuristic thresholds (days 1..90, minSteps 0..10, duplicateThreshold 0.5..1); omitted = the default. */
export const ReviewThresholdsSchema = z.object({
  staleDays: ReviewDays.default(DEFAULT_REVIEW_THRESHOLDS.staleDays),
  questionDays: ReviewDays.default(DEFAULT_REVIEW_THRESHOLDS.questionDays),
  minSteps: ReviewMinSteps.default(DEFAULT_REVIEW_THRESHOLDS.minSteps),
  duplicateThreshold: ReviewDuplicateThreshold.default(DEFAULT_REVIEW_THRESHOLDS.duplicateThreshold),
});
export type ReviewThresholds = z.infer<typeof ReviewThresholdsSchema>;

/** One finding. `taskId` is null for milestone-level findings (`overdue_milestone`, then `milestoneId` is set). */
export const ReviewFindingSchema = z.object({
  kind: ReviewFindingKindSchema,
  taskId: Id.nullable(),
  /** The task's key (`formatTaskKey(project.key, number)`); absent for milestone findings, for projects without a key and in results stored before it existed. */
  taskKey: z.string().optional(),
  milestoneId: Id.optional(),
  /** Task (or milestone) title, cut to REVIEW_LIMITS.textMax. */
  title: z.string(),
  /** Why it was flagged, one line, cut to REVIEW_LIMITS.textMax. */
  detail: z.string(),
  /** Whole days since the triggering moment (last activity, question asked, due date), when there is one. */
  ageDays: z.number().int().nonnegative().optional(),
  /** `duplicate_title`: the older task of the pair and its title. */
  otherTaskId: Id.optional(),
  otherTitle: z.string().optional(),
  /** `duplicate_title`: title similarity 0..1. */
  score: z.number().min(0).max(1).optional(),
});
export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

/** Board review of one project at `generatedAt` with the thresholds it used. */
export const ReviewReportSchema = z.object({
  project: z.object({ id: Id, name: z.string() }),
  generatedAt: Timestamp,
  settings: ReviewThresholdsSchema,
  /** Findings per kind (every kind present, 0 when none). */
  counts: z.record(ReviewFindingKindSchema, z.number().int().nonnegative()),
  /** Sum of `counts`. */
  total: z.number().int().nonnegative(),
  /** Findings grouped by kind in REVIEW_FINDING_KINDS order; `total` counts all, `items` may be cut per kind. */
  findings: z.object({ total: z.number().int().nonnegative(), items: z.array(ReviewFindingSchema) }),
});
export type ReviewReport = z.infer<typeof ReviewReportSchema>;

/** An optional number query param; `''` / whitespace-only is absent. */
const OptionalNumberParam = (n: z.ZodNumber) => z.preprocess(emptyAsAbsent, z.coerce.number().pipe(n).optional());

/** `GET /api/projects/:id/review` query: format plus one-off threshold overrides of the stored settings. */
export const ReviewQuery = z.object({
  /** Response format: `json` (ReviewReport, default) or `md` (text/markdown). */
  format: z.preprocess(emptyAsAbsent, ExportFormatSchema.default('json')),
  staleDays: OptionalNumberParam(ReviewDays),
  questionDays: OptionalNumberParam(ReviewDays),
  minSteps: OptionalNumberParam(ReviewMinSteps),
  duplicateThreshold: OptionalNumberParam(ReviewDuplicateThreshold),
});
export type ReviewQuery = z.output<typeof ReviewQuery>;

/**
 * `PUT /api/projects/:id/review-settings`: replaces the project's review settings (omitted fields take their default;
 * an identical PUT is a no-op). `enabled` switches the review's own schedule.
 */
export const SetReviewSettingsInput = ReviewThresholdsSchema.extend({
  /** A todo task whose assignee is stale or removed for more than this many days is unassigned (also when `enabled` is false). */
  unassignDays: ReviewDays.default(DEFAULT_UNASSIGN_DAYS),
  enabled: z.boolean(),
  cron: CronExpression.default(DEFAULT_REVIEW_CRON),
  timezone: TimeZoneName.optional(),
  /** Advisory for the `awm:board-review` agent: it may file `proposal:` tasks. */
  allowProposals: z.boolean().default(false),
  /** A run with findings posts a project message. */
  postMessage: z.boolean().default(true),
});
export type SetReviewSettingsInput = z.input<typeof SetReviewSettingsInput>;

/**
 * The project's review settings. A project without a stored row reads as the defaults with `enabled` false and
 * `createdAt` / `updatedAt` / `lastRunAt` / `nextRunAt` / `lastResult` null.
 */
export const ReviewSettingsSchema = z.object({
  projectId: Id,
  enabled: z.boolean(),
  cron: z.string(),
  timezone: z.string(),
  staleDays: z.number().int(),
  questionDays: z.number().int(),
  minSteps: z.number().int(),
  duplicateThreshold: z.number(),
  unassignDays: z.number().int(),
  allowProposals: z.boolean(),
  postMessage: z.boolean(),
  /** Last run (scheduled or "Run now"); null = never. */
  lastRunAt: Timestamp.nullable(),
  /** The next scheduled run; null when disabled, auto-disabled or the expression never fires again. */
  nextRunAt: Timestamp.nullable(),
  /** Report of the last run (each kind cut to REVIEW_LIMITS.listMax); null = never ran. */
  lastResult: ReviewReportSchema.nullable(),
  /** Failed scheduled runs in a row (backoff, auto-disable at SCHEDULE_AUTO_DISABLE_AFTER); 0 when healthy. */
  consecutiveFailures: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  lastFailedAt: Timestamp.nullable(),
  /** Null while nothing was saved (defaults). */
  createdAt: Timestamp.nullable(),
  updatedAt: Timestamp.nullable(),
});
export type ReviewSettings = z.infer<typeof ReviewSettingsSchema>;

/** `POST /api/projects/:id/review/run`: the fresh report and the posted project message (null = none posted). */
export const RunReviewResultSchema = z.object({ report: ReviewReportSchema, messageId: Id.nullable() });
export type RunReviewResult = z.infer<typeof RunReviewResultSchema>;

// ---------------------------------------------------------------------------
// Project digest (CONTRACT "Project digest")
// ---------------------------------------------------------------------------

/** Limits of the digest report and its scheduled delivery. */
export const DIGEST_LIMITS = {
  /** Items listed per section (`total` still counts all). */
  listMax: 20,
  /** Chars of one free-text field (summary, reason, question) in the report. */
  textMax: 200,
  /** Chars of the Markdown report; longer text is cut with a note. */
  markdownMax: 16_000,
  /** Default report window in days (`until` - `since`) when `since` is omitted. */
  defaultDays: 7,
} as const;

/** `GET /api/projects/:id/digest` query. */
export const DigestQuery = z
  .object({
    /** Response format: `json` (ProjectDigest, default) or `md` (text/markdown). */
    format: z.preprocess(emptyAsAbsent, ExportFormatSchema.default('json')),
    /** Inclusive lower bound (`YYYY-MM-DD` = start of that UTC day); default `until` minus 7 days. */
    since: z.preprocess(emptyAsAbsent, DateOrDatetime.optional()),
    /** Inclusive upper bound (`YYYY-MM-DD` = end of that UTC day); default now. */
    until: z.preprocess(emptyAsAbsent, DateOrDatetime.optional()),
  })
  .refine(
    (q) => {
      const r = resolveChangelogRange(q.since, q.until);
      return r.since === null || r.until === null || r.since <= r.until;
    },
    { message: 'since must not be after until', path: ['since'] },
  );
export type DigestQuery = z.output<typeof DigestQuery>;

const DigestSection = <T extends z.ZodType>(item: T) =>
  z.object({ total: z.number().int().nonnegative(), items: z.array(item) });

/** Report of one project over `[since, until]` (activity-based sections) plus the board's state at `generatedAt`. */
export const ProjectDigestSchema = z.object({
  project: z.object({ id: Id, name: z.string() }),
  since: Timestamp,
  until: Timestamp,
  generatedAt: Timestamp,
  /** USD cost (4 decimals, estimate) of the subtask effort measured in the window; null = nothing priced; absent in older servers. */
  costUsd: z.number().nonnegative().nullable().optional(),
  /** Live, non-archived tasks per status at generation time. */
  statusCounts: z.record(StatusSchema, z.number().int().nonnegative()),
  /** Tasks that reached `done` in the window (handoff `changed` as summary). */
  closed: DigestSection(
    z.object({
      taskId: Id,
      title: z.string(),
      completedAt: Timestamp,
      completedBy: z.string().nullable(),
      summary: z.string().nullable(),
      remaining: z.string(),
      commits: z.number().int().nonnegative(),
    }),
  ),
  /** Tasks created in the window. */
  opened: DigestSection(z.object({ taskId: Id, title: z.string(), status: StatusSchema, createdAt: Timestamp })),
  /** Blocked tasks and steps now, with the latest note as the reason. */
  blocked: DigestSection(
    z.object({
      taskId: Id,
      subtaskId: Id.nullable(),
      title: z.string(),
      /** The task title for a blocked step. */
      taskTitle: z.string(),
      reason: z.string().nullable(),
      agentName: z.string().nullable(),
    }),
  ),
  /** Questions to the human that are open now. */
  questions: DigestSection(
    z.object({
      questionId: Id,
      taskId: Id,
      taskTitle: z.string(),
      question: z.string(),
      askedBy: z.string().nullable(),
      askedAt: Timestamp,
    }),
  ),
  /**
   * Tasks waiting for the human's review now (CONTRACT "Review gate"), with the agent's handoff `changed`;
   * `waitingSince` = the latest move to `in_review` (activity; `updatedAt` for tasks without such a row).
   */
  inReview: DigestSection(
    z.object({
      taskId: Id,
      title: z.string(),
      agentName: z.string().nullable(),
      summary: z.string().nullable(),
      updatedAt: Timestamp,
      waitingSince: Timestamp,
    }),
  ),
  /** Open tasks held by a stale agent now. */
  orphaned: DigestSection(z.object({ taskId: Id, title: z.string(), agentName: z.string(), staleSince: Timestamp })),
  /**
   * Open (not done), live, non-archived tasks past their due date (CONTRACT "Due dates"; today = the UTC date of
   * `generatedAt`), most overdue first; `agentName` = the assignee.
   */
  overdue: DigestSection(
    z.object({
      taskId: Id,
      title: z.string(),
      dueDate: DueDate,
      daysOverdue: z.number().int().positive(),
      agentName: z.string().nullable(),
    }),
  ),
  /** The active sprint at generation time (`daysLeft` in UTC days, end day included), else null. */
  activeSprint: z
    .object({
      name: z.string(),
      startDate: SprintDate,
      endDate: SprintDate,
      daysLeft: z.number().int().nonnegative(),
      stats: SprintStatsSchema,
    })
    .nullable(),
  /** Sprints completed in the window, with their frozen stats. */
  completedSprints: DigestSection(
    z.object({ name: z.string(), completedAt: Timestamp, stats: SprintCompletedStatsSchema }),
  ),
  /** Agents active in the window: changes recorded in the activity log, tasks closed, commits linked. */
  agents: DigestSection(
    z.object({
      agentId: Id,
      name: z.string(),
      changes: z.number().int().nonnegative(),
      tasksClosed: z.number().int().nonnegative(),
      commits: z.number().int().nonnegative(),
    }),
  ),
  /** Live board review (CONTRACT "Board review") when the project has review settings; null / absent otherwise. */
  review: ReviewReportSchema.nullish(),
});
export type ProjectDigest = z.infer<typeof ProjectDigestSchema>;

/** Longest look-back of `GET /api/projects/:id/changes` and its default window. */
export const CHANGES_LIMITS = { maxDays: 30, defaultHours: 24 } as const;

/** `GET /api/projects/:id/changes` query: `since` is an ISO-8601 datetime (default 24 h ago, at most 30 days back). */
export const ChangesQuery = z.object({
  since: z.preprocess(emptyAsAbsent, z.iso.datetime({ offset: true }).optional()),
});
export type ChangesQuery = z.output<typeof ChangesQuery>;

/** One counter of the change summary: its value in the window and in the previous window of the same length. */
export const ChangeMetricSchema = z.object({
  current: z.number().nonnegative(),
  /** null = not reconstructable (board state counters: blocked, in review, orphaned). */
  previous: z.number().nonnegative().nullable(),
});
export type ChangeMetric = z.infer<typeof ChangeMetricSchema>;

/** What changed in a project since `since` (CONTRACT "Change summary"), computed by the digest service. */
export const ProjectChangesSchema = z.object({
  projectId: Id,
  since: Timestamp,
  until: Timestamp,
  /** Start of the previous window `[previousSince, since)`, as long as `[since, until)`. */
  previousSince: Timestamp,
  done: ChangeMetricSchema,
  newQuestions: ChangeMetricSchema,
  blocked: ChangeMetricSchema,
  inReview: ChangeMetricSchema,
  orphaned: ChangeMetricSchema,
  costUsd: ChangeMetricSchema,
});
export type ProjectChanges = z.infer<typeof ProjectChangesSchema>;

/** `PUT /api/projects/:id/digest-settings`: the webhook must belong to the project. */
export const SetProjectDigestInput = z.object({
  cron: CronExpression,
  timezone: TimeZoneName.optional(),
  webhookId: Id,
});
export type SetProjectDigestInput = z.infer<typeof SetProjectDigestInput>;

/** Who receives the project digest: its webhook, or a user by email. */
export const DigestRecipientSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('webhook'), id: Id, name: z.string() }),
  z.object({ kind: z.literal('user'), id: Id, name: z.string() }),
]);
export type DigestRecipient = z.infer<typeof DigestRecipientSchema>;

/** The project's digest schedule (`null` from the API = disabled). */
export const ProjectDigestSettingsSchema = z.object({
  projectId: Id,
  cron: z.string(),
  timezone: z.string(),
  webhookId: Id,
  webhookName: z.string(),
  /** End of the last digest window (the setup time until the first run). */
  lastRunAt: Timestamp,
  /** The next scheduled digest; null when the expression never fires again. */
  nextRunAt: Timestamp.nullable(),
  /** Failed scheduled digests in a row (backoff, auto-disable at SCHEDULE_AUTO_DISABLE_AFTER); 0 when healthy. */
  consecutiveFailures: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  lastFailedAt: Timestamp.nullable(),
  /**
   * Who gets the digest: the webhook first, then the users who get it by email (none while SMTP is off). Optional so
   * older servers / clients keep working.
   */
  recipients: z.array(DigestRecipientSchema).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ProjectDigestSettings = z.infer<typeof ProjectDigestSettingsSchema>;

/** Why the digest is off although nobody switched it off (`GET /api/projects/:id/digest-notice`, null = nothing to show). */
export const DigestNoticeSchema = z.object({
  reason: z.enum(['webhook_deleted']),
  /** Name of the webhook that was deleted. */
  webhookName: z.string(),
  createdAt: Timestamp,
});
export type DigestNotice = z.infer<typeof DigestNoticeSchema>;

/**
 * `POST /api/projects/:id/digest/send` ("Send now"); `webhookId` defaults to the configured one. `email` (default
 * true): also mail the report to the users who opted in (`projectDigest` on the `email` channel; only with SMTP on).
 */
export const SendDigestInput = z.object({
  webhookId: Id.optional(),
  since: DateOrDatetime.optional(),
  until: DateOrDatetime.optional(),
  email: z.boolean().optional(),
});
export type SendDigestInput = z.infer<typeof SendDigestInput>;

// ---------------------------------------------------------------------------
// Authentication (CONTRACT "Authentication")
// ---------------------------------------------------------------------------

/** Name of the HttpOnly cookie set by `POST /api/auth` (accepted on `/api/*` only, never on `/mcp`). */
export const AUTH_COOKIE = 'awm_token';

/** Cookie lifetime: 30 days. */
export const AUTH_COOKIE_MAX_AGE_S = 30 * 24 * 60 * 60;

/** Minimum length of a configured token (`--token` / `AWM_TOKEN` / `$AWM_HOME/token`). */
export const AUTH_TOKEN_MIN_LENGTH = 16;

/** A configured token: at least 16 printable ASCII characters without spaces (header-safe). */
export const AUTH_TOKEN_RE = /^[\x21-\x7E]+$/;

/** `POST /api/auth`: exchanges the token for the `awm_token` cookie. */
export const AuthLoginInput = z.object({ token: z.string().min(1).max(512) });
export type AuthLoginInput = z.infer<typeof AuthLoginInput>;

// ---------------------------------------------------------------------------
// Users (CONTRACT "Users")
// ---------------------------------------------------------------------------

export const USER_ROLES = ['admin', 'member', 'viewer'] as const;
export const UserRoleSchema = z.enum(USER_ROLES);
export type UserRole = z.infer<typeof UserRoleSchema>;

/** A user name: 1-40 characters, letters, digits, `.`, `_`, `-` and spaces inside; unique case-insensitively. */
export const UserNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(USER_NAME_MAX)
  .regex(
    /^[\p{L}\p{N}._-]+(?: [\p{L}\p{N}._-]+)*$/u,
    'name may contain letters, digits, ".", "_", "-" and single spaces',
  );

/** A named user. The token is never returned, only when it is issued (`UserTokenResult`). */
export const UserSchema = z.object({
  id: Id,
  name: z.string(),
  role: UserRoleSchema,
  /** The user created from the server token (`~/.awm/token`) at start; it follows that token. */
  isBootstrap: z.boolean(),
  createdAt: Timestamp,
  lastSeenAt: Timestamp.nullable(),
  /** Set while deactivated (the token is refused). */
  deactivatedAt: Timestamp.nullable(),
  /**
   * Email address for the email channel (CONTRACT "Email"), lowercase; null = none, or masked (only admins, the
   * anonymous owner and the user itself see it).
   */
  email: z.string().nullable(),
});
export type User = z.infer<typeof UserSchema>;

/** Max length of an email address (RFC 5321 path limit). */
export const EMAIL_MAX = 254;

/** An email address: trimmed, lowercased, at most 254 characters. Not unique (shared inboxes are allowed). */
export const EmailSchema = z.string().trim().toLowerCase().pipe(z.email().max(EMAIL_MAX));

/** `POST /api/users`. */
export const CreateUserInput = z.object({
  name: UserNameSchema,
  role: UserRoleSchema.default('member'),
  email: EmailSchema.optional(),
});
export type CreateUserInput = z.input<typeof CreateUserInput>;

/** `PATCH /api/users/:id`: `active: false` deactivates, `true` reactivates; `email: null` clears the address. */
export const UpdateUserInput = z
  .object({
    name: UserNameSchema.optional(),
    role: UserRoleSchema.optional(),
    active: z.boolean().optional(),
    email: EmailSchema.nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');
export type UpdateUserInput = z.infer<typeof UpdateUserInput>;

/** `PUT /api/me/email`: the signed-in user's own address; null clears it. */
export const SetMyEmailInput = z.object({ email: EmailSchema.nullable() });
export type SetMyEmailInput = z.infer<typeof SetMyEmailInput>;

/**
 * `POST /api/users` and `POST /api/users/:id/token`: the user plus its new token (shown once) and the login path
 * (`/#token=<token>`, prefix it with the board's origin).
 */
export const UserTokenResultSchema = z.object({ user: UserSchema, token: z.string(), loginPath: z.string() });
export type UserTokenResult = z.infer<typeof UserTokenResultSchema>;

/** `GET /api/auth/me`: the signed-in user (null = anonymous) and whether the server requires a token. */
export const AuthMeSchema = z.object({
  user: UserSchema.nullable(),
  authRequired: z.boolean(),
  /** Whether this request may manage users (an admin, or the anonymous local owner). */
  canManageUsers: z.boolean(),
  /** Whether this request may create invite links (an admin, the anonymous local owner, or an owner of any project). */
  canInvite: z.boolean().default(false),
});
export type AuthMe = z.infer<typeof AuthMeSchema>;

// ---------------------------------------------------------------------------
// Invites (CONTRACT "Invites"): single-use, expiring links that create a user. Only the sha256 of the token is stored.
// ---------------------------------------------------------------------------

/** How long an invite link stays valid: 7 days (create and resend both start a new period). */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Derived at read: `accepted` (used), `revoked`, `expired` (expiresAt passed), else `pending`. */
export const INVITE_STATUSES = ['pending', 'accepted', 'revoked', 'expired'] as const;
export const InviteStatusSchema = z.enum(INVITE_STATUSES);
export type InviteStatus = z.infer<typeof InviteStatusSchema>;

/** An invite as listed on the Users page (`GET /api/invites`). The token is never returned, only when it is issued. */
export const InviteSchema = z.object({
  id: Id,
  role: UserRoleSchema,
  /** Projects the new user joins as a member; [] = unscoped (admin / anonymous owner only). */
  projectIds: z.array(Id),
  /** The still-existing projects of `projectIds`, with names (deleted ones are skipped). */
  projects: z.array(z.object({ id: Id, name: z.string() })),
  /** Display and delivery only; null = "anyone with the link". */
  email: z.string().nullable(),
  /** Who created it; null = the anonymous local owner or the CLI. */
  createdBy: z.object({ id: Id, name: z.string() }).nullable(),
  createdAt: Timestamp,
  expiresAt: Timestamp,
  usedAt: Timestamp.nullable(),
  usedByUserId: Id.nullable(),
  usedByName: z.string().nullable(),
  revokedAt: Timestamp.nullable(),
  status: InviteStatusSchema,
});
export type Invite = z.infer<typeof InviteSchema>;

/** `POST /api/invites`. */
export const CreateInviteInput = z.object({
  role: UserRoleSchema.default('member'),
  projectIds: z.array(Id).max(50).default([]),
  email: z.email().optional(),
});
export type CreateInviteInput = z.input<typeof CreateInviteInput>;

/**
 * `POST /api/invites` and `POST /api/invites/:id/resend`: the invite plus its new token (shown once), the link path
 * (`/invite/<token>`, prefix it with the board's origin) and whether the link was e-mailed (`emailError`: it could not be).
 */
export const InviteResultSchema = z.object({
  invite: InviteSchema,
  token: z.string(),
  linkPath: z.string(),
  emailed: z.boolean(),
  /** The invite has an address and SMTP is on, but queuing the mail failed (the invite exists; copy the link). */
  emailError: z.string().optional(),
});
export type InviteResult = z.infer<typeof InviteResultSchema>;

/** `GET /api/invites/:token` (public): what the invitee sees before accepting, for every status. */
export const InvitePreviewSchema = z.object({
  status: InviteStatusSchema,
  role: UserRoleSchema,
  /** Name of the creator; null = the anonymous local owner or the CLI. */
  invitedBy: z.string().nullable(),
  expiresAt: Timestamp,
  projects: z.array(z.object({ name: z.string() })),
  email: z.string().nullable(),
});
export type InvitePreview = z.infer<typeof InvitePreviewSchema>;

/** `POST /api/invites/:token/accept` (public): the invitee's display name. */
export const AcceptInviteInput = z.object({ name: UserNameSchema });
export type AcceptInviteInput = z.infer<typeof AcceptInviteInput>;

/** `POST /api/invites/:token/accept`: the new user plus its token and login path (same shape as `UserTokenResult`). */
export const AcceptInviteResultSchema = UserTokenResultSchema;
export type AcceptInviteResult = UserTokenResult;

// ---------------------------------------------------------------------------
// Devices and forward-auth (CONTRACT "Devices and forward-auth"): a phone or tablet registers once on the portal host
// (awm.home), an admin approves it, and a reverse proxy (Caddy `forward_auth`) then lets it into every `*.home`
// service. Only sha256 hashes of tokens, request secrets and callback codes are stored (like users and invites).
// ---------------------------------------------------------------------------

/** `pending` (waiting for an admin) -> `approved` | `rejected`; `approved` -> `revoked` (blocked on every host at once). */
export const DEVICE_STATUSES = ['pending', 'approved', 'rejected', 'revoked'] as const;
export const DeviceStatusSchema = z.enum(DEVICE_STATUSES);
export type DeviceStatus = z.infer<typeof DeviceStatusSchema>;

/** Prefix of the global device token (`Authorization: Bearer awmd_...` or the `awm_device` cookie). */
export const DEVICE_TOKEN_PREFIX = 'awmd_';
/** Prefix of a per-host session token (the `awm_device_session` cookie on the service host). */
export const DEVICE_SESSION_TOKEN_PREFIX = 'awms_';
/** Cookie on the portal host holding the device token (HttpOnly, SameSite=Lax, Path=/, Max-Age 400 days). */
export const DEVICE_COOKIE = 'awm_device';
/** Cookie on each service host holding that host's session token (HttpOnly, SameSite=Lax, Path=/, no Domain). */
export const DEVICE_SESSION_COOKIE = 'awm_device_session';
/** Cookie on the portal host holding the secret of a pending request (HttpOnly, SameSite=Lax, Path=/). */
export const DEVICE_REQUEST_COOKIE = 'awm_device_request';
/** Max-Age of `awm_device` and `awm_device_session`: 400 days, the most browsers keep (re-set on every renewal). */
export const DEVICE_COOKIE_MAX_AGE_S = 400 * 24 * 60 * 60;
/** Max-Age of `awm_device_request`: 7 days to wait for an admin. */
export const DEVICE_REQUEST_COOKIE_MAX_AGE_S = 7 * 24 * 60 * 60;
/** A host session issued longer ago than this is renewed on the next browser GET (bounce through /devices/connect). */
export const DEVICE_SESSION_RENEW_MS = 30 * 24 * 60 * 60 * 1000;
/** Lifetime of a one-time callback code. */
export const DEVICE_CODE_TTL_MS = 60 * 1000;
/** `last_seen_at` / `last_ip` of a device and a session are written at most this often (forward-auth runs per request). */
export const DEVICE_SEEN_THROTTLE_MS = 60 * 1000;
/** At most this many pending requests at a time; a further create answers 429. */
export const DEVICE_PENDING_MAX = 50;
/** Per-IP budget of the public device request routes (`/api/devices/request`): requests per window. */
export const DEVICE_RATE_LIMIT = 60;
export const DEVICE_RATE_WINDOW_MS = 10 * 60 * 1000;
/** Response headers of a successful forward-auth (copied to the upstream by Caddy `copy_headers`). */
export const FORWARD_AUTH_DEVICE_HEADER = 'X-Awm-Device';
export const FORWARD_AUTH_USER_HEADER = 'X-Awm-User';
/** Request header the service-host proxy sets to the original host (Caddy overwrites X-Forwarded-Host on each hop). */
export const DEVICE_HOST_HEADER = 'X-Awm-Host';
/** Request header the service-host proxy sets to the real client address (display only, never trusted for access). */
export const DEVICE_CLIENT_IP_HEADER = 'X-Awm-Client-Ip';
/** Board-wide `ServerEvent.projectId` of `device.changed` (devices belong to no project). */
export const BOARD_EVENT_PROJECT_ID = '_board';

export const DeviceNameSchema = z
  .string()
  .trim()
  .min(1, 'Device name is required')
  .max(60, 'Device name is too long (max 60 characters)');

/** One host session of a device (a service it has used). The token is never returned. */
export const DeviceSessionSchema = z.object({
  id: Id,
  /** Service host, lowercase, without port (e.g. `cam.home`). */
  host: z.string(),
  createdAt: Timestamp,
  lastSeenAt: Timestamp.nullable(),
  lastIp: z.string().nullable(),
  revokedAt: Timestamp.nullable(),
});
export type DeviceSession = z.infer<typeof DeviceSessionSchema>;

/** A device as listed on the Devices page (`GET /api/devices`). Tokens and secrets are never returned. */
export const DeviceSchema = z.object({
  id: Id,
  name: z.string(),
  status: DeviceStatusSchema,
  /** The user the device acts for (`X-Awm-User`); null = not approved yet, or approved by the anonymous owner. */
  user: z.object({ id: Id, name: z.string() }).nullable(),
  approvedBy: z.object({ id: Id, name: z.string() }).nullable(),
  createdAt: Timestamp,
  approvedAt: Timestamp.nullable(),
  /** When the device picked up its token (first poll after approval); null = approved but not collected yet. */
  tokenIssuedAt: Timestamp.nullable(),
  rejectedAt: Timestamp.nullable(),
  revokedAt: Timestamp.nullable(),
  lastSeenAt: Timestamp.nullable(),
  lastIp: z.string().nullable(),
  userAgent: z.string().nullable(),
  /** Live and revoked host sessions, newest `lastSeenAt` first. */
  sessions: z.array(DeviceSessionSchema),
});
export type Device = z.infer<typeof DeviceSchema>;

/** `GET /api/devices`: every device, pending first, then newest first. */
export const DeviceListSchema = z.object({ devices: z.array(DeviceSchema) });
export type DeviceList = z.infer<typeof DeviceListSchema>;

/** `POST /api/devices/request` (public): ask for access from this browser. */
export const CreateDeviceRequestInput = z.object({ name: DeviceNameSchema });
export type CreateDeviceRequestInput = z.input<typeof CreateDeviceRequestInput>;

/**
 * `POST /api/devices/request` (201) and `GET /api/devices/request` (public, by the `awm_device_request` cookie): the
 * state of this browser's request. `none` = no (or an unknown / already collected) request cookie. On the first poll
 * after approval the server issues the device token, sets `awm_device` and clears `awm_device_request`.
 */
export const DeviceRequestStateSchema = z.object({
  status: z.enum(['none', 'pending', 'approved', 'rejected', 'revoked']),
  /** Set unless `none`. */
  deviceId: Id.optional(),
  name: z.string().optional(),
  /** true on the poll that issued the token now: the page then reloads `/devices/connect?rd=...`. */
  connected: z.boolean().optional(),
});
export type DeviceRequestState = z.infer<typeof DeviceRequestStateSchema>;

/** `POST /api/devices/:id/approve` (admin): the user the device acts for; omitted = the approving user. */
export const ApproveDeviceInput = z.object({ userId: Id.nullable().optional() });
export type ApproveDeviceInput = z.input<typeof ApproveDeviceInput>;

/** `PATCH /api/devices/:id` (admin). */
export const UpdateDeviceInput = z.object({ name: DeviceNameSchema });
export type UpdateDeviceInput = z.infer<typeof UpdateDeviceInput>;

// ---------------------------------------------------------------------------
// Email (CONTRACT "Email"): SMTP outbox for the email notification channel, the digest mail and test mails
// ---------------------------------------------------------------------------

/**
 * What a `mail_deliveries` row sends: routed notifications (batched per user), a project digest, a test mail, or a
 * pre-rendered `message` (subject, text, html) to any address, user or not (`services.mail.enqueueMessage`, e.g. invites).
 */
export const MAIL_KINDS = ['notification', 'digest', 'test', 'message'] as const;
export const MailKindSchema = z.enum(MAIL_KINDS);
export type MailKind = z.infer<typeof MailKindSchema>;

/** `pending` (queued or waiting for a retry), `sent`, `failed` (attempts used up or a permanent SMTP error). */
export const MAIL_STATUSES = ['pending', 'sent', 'failed'] as const;
export const MailDeliveryStatusSchema = z.enum(MAIL_STATUSES);
export type MailDeliveryStatus = z.infer<typeof MailDeliveryStatusSchema>;

/** Limits and policy of the mail outbox. */
export const MAIL_LIMITS = {
  /** A notification row waits this long so close events merge into one mail (`needsInput` / `mentioned`: immediate). */
  batchWindowMs: 120_000,
  /** Rows merged into one mail at most (the rest go in the next one). */
  maxItemsPerMail: 20,
  /** Attempts per row (the first one included). */
  maxAttempts: 5,
  /** Sent and failed rows are pruned after this many days. */
  retentionDays: 30,
  /** Min time between two test mails of one user (`POST /api/me/email/test` -> 429). */
  testCooldownMs: 60_000,
} as const;

/** Wait after failed attempt n (1-based) for a temporary error: 1 min, 5 min, 30 min, 2 h. */
export const MAIL_RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000] as const;

/** Payload of a `notification` row: one routed notification as the mail renders it. */
export const MailNotificationItemSchema = z.object({
  title: z.string(),
  body: z.string(),
  /** In-app path (prefixed with the public URL in the mail). */
  url: z.string(),
  kind: NotifyKindSchema,
  reason: NotificationReasonSchema,
  projectName: z.string().nullable(),
  actorName: z.string().nullable(),
});
export type MailNotificationItem = z.infer<typeof MailNotificationItemSchema>;

/** `GET /api/mail` (admin): whether SMTP is on and the outbox counters; never credentials. */
export const MailStatusSchema = z.object({
  enabled: z.boolean(),
  /** `AWM_MAIL_FROM`; null when off. */
  from: z.string().nullable(),
  host: z.string().nullable(),
  port: z.number().int().nullable(),
  /** Implicit TLS (`smtps://`). */
  secure: z.boolean(),
  pending: z.number().int(),
  failedLast24h: z.number().int(),
});
export type MailStatus = z.infer<typeof MailStatusSchema>;

/** One outbox row as the mail log lists it. */
export const MailDeliverySchema = z.object({
  id: Id,
  /** Null for a `message` to an address that is not a user. */
  userId: Id.nullable(),
  userName: z.string().nullable(),
  /** The address at enqueue time. */
  toEmail: z.string(),
  kind: MailKindSchema,
  projectId: Id.nullable(),
  /** The subject the row renders to on its own. */
  subject: z.string(),
  status: MailDeliveryStatusSchema,
  attempts: z.number().int(),
  error: z.string().nullable(),
  createdAt: Timestamp,
  sentAt: Timestamp.nullable(),
});
export type MailDelivery = z.infer<typeof MailDeliverySchema>;

/** Max page size of `GET /api/mail/deliveries`. */
export const MAIL_DELIVERIES_LIMIT_MAX = 200;

const mailBlankAsAbsent = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

/** `GET /api/mail/deliveries?status=&limit=50&before=<id>`. */
export const MailDeliveriesQuery = z.object({
  status: z.preprocess(mailBlankAsAbsent, MailDeliveryStatusSchema.optional()),
  limit: z.preprocess(mailBlankAsAbsent, z.coerce.number().int().min(1).max(MAIL_DELIVERIES_LIMIT_MAX).default(50)),
  before: z.preprocess(mailBlankAsAbsent, z.string().min(1).optional()),
});
export type MailDeliveriesQuery = z.infer<typeof MailDeliveriesQuery>;

/** `GET /api/mail/deliveries`: newest first; `nextBefore` = the id to pass as `before` for the next page, null = end. */
export const MailDeliveriesPageSchema = z.object({
  deliveries: z.array(MailDeliverySchema),
  nextBefore: z.string().nullable(),
});
export type MailDeliveriesPage = z.infer<typeof MailDeliveriesPageSchema>;

/**
 * A user's role in one project (CONTRACT "Project access"): an `owner` manages the project's access (visibility,
 * members); a `member` only gains visibility of a restricted project. The instance role still decides writes.
 */
export const PROJECT_MEMBER_ROLES = ['owner', 'member'] as const;
export const ProjectMemberRoleSchema = z.enum(PROJECT_MEMBER_ROLES);
export type ProjectMemberRole = z.infer<typeof ProjectMemberRoleSchema>;

/** One member of a project, joined with the user. */
export const ProjectMemberSchema = z.object({
  projectId: Id,
  userId: Id,
  userName: z.string(),
  /** The user's instance role (admin / member / viewer). */
  userRole: UserRoleSchema,
  /** false while the user is deactivated. */
  active: z.boolean(),
  role: ProjectMemberRoleSchema,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ProjectMember = z.infer<typeof ProjectMemberSchema>;

/** `GET /api/projects/:id/access`: visibility, members (owners first) and what the caller may do. */
export const ProjectAccessSchema = z.object({
  projectId: Id,
  visibility: ProjectVisibilitySchema,
  members: z.array(ProjectMemberSchema),
  /** The caller's role in the project; null = not a member (an admin, the anonymous local owner, or an open project). */
  myRole: ProjectMemberRoleSchema.nullable(),
  /** Whether the caller may change visibility and members (an admin, the anonymous local owner or a project owner). */
  canManage: z.boolean(),
});
export type ProjectAccess = z.infer<typeof ProjectAccessSchema>;

/** `PATCH /api/projects/:id/access`. */
export const SetProjectVisibilityInput = z.object({ visibility: ProjectVisibilitySchema });
export type SetProjectVisibilityInput = z.infer<typeof SetProjectVisibilityInput>;

/** `PUT /api/projects/:id/members/:userId`: adds the user or changes the role. */
export const SetProjectMemberInput = z.object({ role: ProjectMemberRoleSchema.default('member') });
export type SetProjectMemberInput = z.input<typeof SetProjectMemberInput>;

/** `GET /api/users/memberships`: one row per (user, project) the caller can see. */
export const UserMembershipSchema = z.object({
  userId: Id,
  projectId: Id,
  projectName: z.string(),
  role: ProjectMemberRoleSchema,
});
export type UserMembership = z.infer<typeof UserMembershipSchema>;

// ---------------------------------------------------------------------------
// Search (CONTRACT "Search")
// ---------------------------------------------------------------------------

/**
 * What a search hit is: a task (title, description, notes), its handoff, a subtask, a note entry, a message, project
 * notes, a decision (ADR), a task document, a text custom field value (`field`: id `<fieldId>:<taskId>`, live fields
 * only) or a task comment.
 */
export const SEARCH_KINDS = [
  'task',
  'handoff',
  'subtask',
  'note',
  'message',
  'project_notes',
  'decision',
  'document',
  'field',
  'comment',
] as const;
export const SearchKindSchema = z.enum(SEARCH_KINDS);
export type SearchKind = z.infer<typeof SearchKindSchema>;

/** Marks around a matched term in `SearchHit.title` / `snippet` (control characters, never HTML). */
export const SEARCH_MARK_START = '\u0002';
export const SEARCH_MARK_END = '\u0003';

export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 50;
export const SEARCH_QUERY_MAX = 200;

/**
 * How a search ranks: `fts` (default) = full-text (bm25) only; `hybrid` = full-text and semantic (vector KNN over
 * the embeddings) fused with Reciprocal Rank Fusion and per-kind weights. `hybrid` falls back to `fts` when no query
 * vector is available (embeddings off, model down, sqlite-vec not loaded); `SearchResult.mode` says which ran.
 */
export const SEARCH_MODES = ['fts', 'hybrid'] as const;
export const SearchModeSchema = z.enum(SEARCH_MODES);
export type SearchMode = z.infer<typeof SearchModeSchema>;

/**
 * `GET /api/search?q=&limit=&projectId=&mode=&kinds=`: every project unless `projectId` is given; every kind unless
 * `kinds` (one kind or a comma list, `kinds=decision,handoff`) is given.
 */
export const SearchQuery = z.object({
  q: z.string().trim().min(1).max(SEARCH_QUERY_MAX),
  limit: IntParam(1, SEARCH_MAX_LIMIT, SEARCH_DEFAULT_LIMIT),
  projectId: z.preprocess(emptyAsAbsent, z.string().min(1).optional()),
  mode: z.preprocess(emptyAsAbsent, SearchModeSchema.default('fts')),
  kinds: commaList(SearchKindSchema),
});
export type SearchQuery = z.infer<typeof SearchQuery>;

/** Assignee of a search hit's task: what the web needs for the orphaned / idle chip (`agentState`). */
export const SearchHitAgentSchema = z.object({
  id: z.string(),
  name: z.string(),
  lastSeenAt: z.string(),
  /** Set when the server marked the agent stale (no call for a while). */
  staleAt: z.string().nullable(),
});
export type SearchHitAgent = z.infer<typeof SearchHitAgentSchema>;

export const SearchHitSchema = z.object({
  kind: SearchKindSchema,
  /** Id of the hit: task / subtask / note entry / message id; the project id for `project_notes`. */
  id: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  /** The task the hit belongs to (itself for `task` / `handoff`); null for `message` / `project_notes`. */
  taskId: z.string().nullable(),
  taskTitle: z.string().nullable(),
  /** Key (`AWM-12`) of the task the hit belongs to; absent/null when it has none. */
  taskKey: z.string().nullish(),
  taskStatus: StatusSchema.nullable(),
  /** The task is archived (old done work). */
  archived: z.boolean(),
  /** Own title (task / subtask title; '' for notes, messages and project notes), matches marked. */
  title: z.string(),
  /** Matching excerpt of the text, matches marked; '' when only the title matched. */
  snippet: z.string(),
  /** Sender of a `message` (null = the human); null for the other kinds. */
  fromName: z.string().nullable(),
  /**
   * When the hit's source was last written (ISO-8601): updated time of a task / handoff (the task), subtask, project
   * notes, decision, document or field value; created time of a note entry or message. Absent from older servers.
   */
  date: z.string().nullish(),
  /** Fused relevance score (higher = better) of a `hybrid` hit; absent in `fts` mode and on exact key / id hits. */
  score: z.number().nullish(),
  /**
   * Query cosine similarity (1 - cosine distance of the query embedding) of a `hybrid` hit; absent in `fts` mode, on
   * exact key / id hits and on docs without a vector yet.
   */
  cosine: z.number().nullish(),
  /** Open questions of the hit's task ("needs input"); absent from older servers and on hits without a task. */
  openQuestions: z.number().int().nonnegative().nullish(),
  /** The hit's task is orphaned (same rule as `TaskWithCounts.orphaned`); absent from older servers and without a task. */
  orphaned: z.boolean().nullish(),
  /** The hit's task due date (`YYYY-MM-DD`); null/absent when it has none, without a task, or from older servers. */
  dueDate: z.string().nullish(),
  /** The hit's task assignee; null when unassigned, absent without a task or from older servers. */
  assignedAgent: SearchHitAgentSchema.nullish(),
});
export type SearchHit = z.infer<typeof SearchHitSchema>;

export const SearchResultSchema = z.object({
  query: z.string(),
  results: z.array(SearchHitSchema),
  /** The ranking that actually ran (`hybrid` asked but no query vector = `fts`); absent from older servers. */
  mode: SearchModeSchema.optional(),
});
export type SearchResult = z.infer<typeof SearchResultSchema>;

// ---------------------------------------------------------------------------
// Export and import
// ---------------------------------------------------------------------------

export const EXPORT_FORMAT = 'awm-export';
/** Bumped only for incompatible changes; additive optional fields never bump it. */
export const EXPORT_VERSION = 1;
/** Max tasks per import. */
export const IMPORT_MAX_TASKS = 2000;
/** Default body cap of `POST /api/projects/:id/import` (`AWM_IMPORT_MAX_BYTES`, 0 = off). */
export const IMPORT_MAX_BYTES_DEFAULT = 10 * 1024 * 1024;

export const EXPORT_TASK_FORMATS = ['json', 'csv'] as const;
export const ExportTaskFormatSchema = z.enum(EXPORT_TASK_FORMATS);
export type ExportTaskFormat = z.infer<typeof ExportTaskFormatSchema>;

export const EXPORT_SCOPES = ['all', 'open', 'done'] as const;
export const ExportScopeSchema = z.enum(EXPORT_SCOPES);
export type ExportScope = z.infer<typeof ExportScopeSchema>;

/** Readers ignore unknown keys (`.loose()`); every field a later ticket adds is optional. */
export const ExportTaskSchema = z
  .object({
    /** The task's id on the exporting board; importers remap it, never reuse it as an id. */
    ref: z.string().min(1),
    /** Task key (`AWM-12`), informational: new keys come from the importing project's counter. */
    key: z.string().nullable().optional(),
    title: z.string(),
    description: z.string().nullable().optional(),
    status: StatusSchema,
    priority: PrioritySchema.optional(),
    estimate: EstimateSchema.nullable().optional(),
    archived: z.boolean().optional(),
    labels: z.array(z.string()).optional(),
    milestone: z.string().nullable().optional(),
    /** Refs of other exported tasks. */
    blockedBy: z.array(z.string()).optional(),
    /** Ref of the parent task; null when it is out of the export's scope. */
    parentRef: z.string().nullable().optional(),
    /** `YYYY-MM-DD`. */
    dueDate: z.string().nullable().optional(),
    position: z.number().optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    completedAt: z.string().nullable().optional(),
    /** Agent name, informational (not imported). */
    assignee: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
    noteEntries: z
      .array(
        z
          .object({
            body: z.string(),
            author: z.string().nullable().optional(),
            createdAt: z.string().optional(),
            subtaskIndex: z.number().int().min(0).optional(),
          })
          .loose(),
      )
      .optional(),
    /** Task comments, oldest first (JSON export only); `editedAt` is not exported. */
    comments: z
      .array(z.object({ body: z.string(), author: z.string().nullable(), createdAt: z.string() }).loose())
      .optional(),
    summary: z
      .object({ changed: z.string(), remaining: z.string(), ...handoffLists })
      .loose()
      .nullable()
      .optional(),
    links: z
      .object({
        files: z.array(z.string()).optional(),
        commits: z.array(z.string()).optional(),
        prs: z.array(z.string()).optional(),
      })
      .loose()
      .optional(),
    externalRef: z.string().nullable().optional(),
    subtasks: z
      .array(
        z
          .object({
            title: z.string(),
            status: SubtaskStatusSchema.optional(),
            estimate: EstimateSchema.nullable().optional(),
            model: SubtaskModel.nullable().optional(),
            notes: z.string().nullable().optional(),
            files: z.array(z.string()).optional(),
            commits: z.array(z.string()).optional(),
          })
          .loose(),
      )
      .optional(),
    /**
     * Custom field values `{"<field name>": value}` (text string, number, date `YYYY-MM-DD`, choice option NAME,
     * multi_choice array of names, boolean); present on every task when the project has custom fields.
     */
    fields: z.record(z.string(), z.unknown()).optional(),
    /** Name of the sprint the task is planned into, null = backlog; present on every task when the project has sprints. */
    sprint: z.string().nullable().optional(),
    /** Name of the task's own app type (CONTRACT "App types"); present only when set (inherited types are not written). */
    appType: z.string().nullable().optional(),
    /** Acceptance criteria in position order; absent in files from before criteria were exported. Text is not re-validated (a stored text must always parse). */
    criteria: z.array(z.object({ text: z.string(), done: z.boolean().optional() }).loose()).optional(),
    /** Only with `documents=true`: the latest version of each document. */
    documents: z.array(z.object({ name: z.string(), content: z.string() }).loose()).optional(),
  })
  .loose();
export type ExportTask = z.infer<typeof ExportTaskSchema>;

export const ExportEnvelopeSchema = z
  .object({
    format: z.literal(EXPORT_FORMAT),
    version: z.number().int().min(1),
    exportedAt: z.string().optional(),
    generator: z
      .object({ name: z.string(), version: z.string().optional(), protocolVersion: z.number().optional() })
      .loose()
      .optional(),
    project: z
      .object({ id: z.string().optional(), name: z.string(), key: z.string().nullable().optional() })
      .loose()
      .optional(),
    scope: ExportScopeSchema.optional(),
    includeArchived: z.boolean().optional(),
    counts: z.object({ tasks: z.number().int(), subtasks: z.number().int() }).loose().optional(),
    labels: z.array(z.object({ name: z.string(), color: z.string().optional() }).loose()).optional(),
    milestones: z
      .array(
        z
          .object({
            name: z.string(),
            description: z.string().nullable().optional(),
            dueDate: z.string().nullable().optional(),
            /** Name of the milestone's app type; present only when set. */
            appType: z.string().nullable().optional(),
          })
          .loose(),
      )
      .optional(),
    /** The project's app types (CONTRACT "App types"); present only when the project has any. */
    appTypes: z.array(z.object({ name: z.string(), color: z.string().optional() }).loose()).optional(),
    /** Non-blocking relations between exported tasks (refs), once per pair; `duplicates` from the duplicate side. */
    relations: z.array(z.object({ from: z.string(), to: z.string(), kind: z.string() }).loose()).optional(),
    /** Custom field definitions (archived ones too, flag `archived`); present only when the project has any. */
    customFields: z
      .array(
        z
          .object({
            name: z.string(),
            type: z.string(),
            options: z.array(z.object({ name: z.string(), color: z.string().optional() }).loose()).optional(),
            required: z.boolean().optional(),
            onCard: z.boolean().optional(),
            inList: z.boolean().optional(),
            filterable: z.boolean().optional(),
            archived: z.boolean().optional(),
          })
          .loose(),
      )
      .optional(),
    /** Sprints of the project (all states, by start date then name); present only when the project has any. `state` stays a plain string so a future state remains readable. */
    sprints: z
      .array(
        z
          .object({
            name: z.string(),
            goal: z.string().nullable().optional(),
            /** `YYYY-MM-DD`. */
            startDate: z.string(),
            /** `YYYY-MM-DD`. */
            endDate: z.string(),
            state: z.string(),
          })
          .loose(),
      )
      .optional(),
    tasks: z.array(ExportTaskSchema),
  })
  .loose();
export type ExportEnvelope = z.infer<typeof ExportEnvelopeSchema>;

/** `GET /api/projects/:id/export/tasks` query. */
export const ExportTasksQuery = z.object({
  format: z.preprocess(emptyAsAbsent, ExportTaskFormatSchema.default('json')),
  scope: z.preprocess(emptyAsAbsent, ExportScopeSchema.default('all')),
  /** Include archived tasks (default true). */
  includeArchived: z.preprocess(emptyAsAbsent, z.stringbool().default(true)),
  /** Include the latest version of each task document (default false). */
  documents: z.preprocess(emptyAsAbsent, z.stringbool().default(false)),
});
export type ExportTasksQuery = z.output<typeof ExportTasksQuery>;

export const IMPORT_SOURCES = ['awm-json', 'csv', 'trello'] as const;
export const ImportSourceSchema = z.enum(IMPORT_SOURCES);
export type ImportSource = z.infer<typeof ImportSourceSchema>;

export const IMPORT_FIELDS = [
  'title',
  'description',
  'status',
  'priority',
  'estimate',
  'labels',
  'milestone',
  'blocked_by',
  'ref',
  'archived',
  'notes',
  'subtasks',
  'external_ref',
  'created_at',
  'completed_at',
  'summary_changed',
  'summary_remaining',
  'files',
  'commits',
  'prs',
  // Added by later tickets; recognised now, ignored with a warning until they land.
  'parent',
  'due_date',
  'sprint',
  'criteria',
  'key',
] as const;
/** A CSV column target: a base field, a later-ticket field or `field:<custom field name>`. */
export const ImportFieldSchema = z.union([z.enum(IMPORT_FIELDS), z.string().regex(/^field:.{1,100}$/)]);
export type ImportField = z.infer<typeof ImportFieldSchema>;

export const ImportOptionsSchema = z.object({
  fileName: z.string().max(300).optional(),
  delimiter: z.enum([',', ';', '\t']).optional(),
  /** CSV: the first row is a header (default true). */
  hasHeader: z.boolean().optional(),
  /** CSV: target per column INDEX; null = ignore. Overrides the detected mapping. */
  columns: z.array(ImportFieldSchema.nullable()).max(500).optional(),
  /** File value (case-insensitive) -> AWM value. */
  statusMap: z.record(z.string(), StatusSchema).optional(),
  priorityMap: z.record(z.string(), PrioritySchema).optional(),
  /** Trello: list name -> status. */
  listStatus: z.record(z.string(), StatusSchema).optional(),
  /** Trello: include archived cards and lists (default false). */
  includeClosed: z.boolean().optional(),
  /** Trello: `auto` (default) = checklists named like acceptance / criteria become criteria, the rest subtasks; or all `subtasks` / all `criteria`. */
  checklists: z.enum(['auto', 'subtasks', 'criteria']).optional(),
  /** Skip tasks whose title already exists in the project (default false). */
  skipDuplicateTitles: z.boolean().optional(),
  /** Default true. */
  createLabels: z.boolean().optional(),
  createMilestones: z.boolean().optional(),
  /**
   * Keep the file's `createdAt` / `completedAt` (awm-json; CSV `created_at` / `completed_at`) instead of the import
   * time, so Metrics / changelog / digest see the real history (default false; a migration between boards).
   */
  preserveTimestamps: z.boolean().optional(),
  /** Assign open tasks to the live agent of the target project with the file's `assignee` name (default false). */
  mapAssignees: z.boolean().optional(),
});
export type ImportOptions = z.infer<typeof ImportOptionsSchema>;

/** `POST /api/projects/:id/import` body. `dryRun: true` previews (the real pipeline, rolled back). */
export const ImportRequest = z.object({
  source: ImportSourceSchema,
  content: z.string(),
  dryRun: z.boolean(),
  options: ImportOptionsSchema.optional(),
});
export type ImportRequest = z.infer<typeof ImportRequest>;

export const IMPORT_PRESETS = ['awm', 'jira', 'asana', 'trello-csv', 'generic'] as const;
export const ImportPresetSchema = z.enum(IMPORT_PRESETS);
export type ImportPreset = z.infer<typeof ImportPresetSchema>;

/** A warning or an error of an import; `row` is the 1-based file line when known. */
export const ImportIssueSchema = z.object({ row: z.number().int().optional(), message: z.string() });
export type ImportIssue = z.infer<typeof ImportIssueSchema>;
export type ImportWarning = ImportIssue;
export type ImportError = ImportIssue;

export const ImportResultSchema = z.object({
  source: ImportSourceSchema,
  dryRun: z.boolean(),
  /** false when there are errors: nothing was (or would be) written. */
  ok: z.boolean(),
  detected: z.object({ preset: ImportPresetSchema }).optional(),
  /** CSV: one entry per column. */
  columns: z
    .array(
      z.object({
        index: z.number().int(),
        header: z.string(),
        field: ImportFieldSchema.nullable(),
        sample: z.array(z.string()),
      }),
    )
    .optional(),
  /** Distinct status values of the file (CSV column / Trello lists) and what they map to. */
  statusValues: z
    .array(z.object({ value: z.string(), count: z.number().int(), mapsTo: StatusSchema.nullable() }))
    .optional(),
  counts: z.object({
    rows: z.number().int(),
    tasks: z.number().int(),
    subtasks: z.number().int(),
    byStatus: z.record(z.string(), z.number().int()),
    labelsNew: z.array(z.object({ name: z.string(), color: LabelColorSchema })),
    labelsExisting: z.number().int(),
    milestonesNew: z.array(z.string()),
    milestonesExisting: z.number().int(),
    blockedByEdges: z.number().int(),
    /** Parent links (`parentRef`) that will be / were set. */
    parentLinks: z.number().int().optional(),
    /** Relation edges (`relates` / `duplicates`) that will be / were created. */
    relationEdges: z.number().int().optional(),
    /** Names of the custom fields that will be / were created from the file's definitions. */
    fieldsNew: z.array(z.string()).optional(),
    /** Names of the sprints that will be / were created (planned) from the file. */
    sprintsNew: z.array(z.string()).optional(),
    duplicateTitles: z.number().int(),
    skipped: z.number().int(),
    /** Tasks assigned to a project agent by name (`mapAssignees`); only when above 0. */
    assigneesMapped: z.number().int().optional(),
  }),
  /** First 20 tasks. */
  sample: z.array(
    z.object({
      title: z.string(),
      status: StatusSchema,
      priority: PrioritySchema,
      labels: z.array(z.string()),
      milestone: z.string().nullable(),
      subtasks: z.number().int(),
    }),
  ),
  /** Max 100 items; `warningCount` is the total. */
  warnings: z.array(ImportIssueSchema),
  warningCount: z.number().int(),
  errors: z.array(ImportIssueSchema),
  errorCount: z.number().int(),
  /** Only for a real run (`dryRun: false`, ok). */
  created: z
    .object({
      tasks: z.number().int(),
      subtasks: z.number().int(),
      labels: z.number().int(),
      milestones: z.number().int(),
      /** First 200 ids. */
      taskIds: z.array(z.string()),
    })
    .optional(),
});
export type ImportResult = z.infer<typeof ImportResultSchema>;

/** Max length of the `url` and `token` of a remote import. */
export const REMOTE_IMPORT_URL_MAX = 500;

/**
 * `POST /api/projects/:id/import/remote` body: the server pulls a project's export from another AWM
 * (`GET <url>/api/projects`, then `GET <url>/api/projects/<id>/export/tasks?format=json`) and runs the `awm-json`
 * import with it (CONTRACT "Export and import" -> "Remote import"). A migration between two boards in one call.
 */
export const RemoteImportRequest = z.object({
  /** Base URL of the other AWM (`http://192.168.1.20:4000`; http(s), no credentials; a path prefix is kept). */
  url: z.string().min(1).max(REMOTE_IMPORT_URL_MAX),
  /** Its API token (sent as `Authorization: Bearer`); omit when it runs without one. Never stored or echoed. */
  token: z.string().max(REMOTE_IMPORT_URL_MAX).optional(),
  /** The remote project: its id, or its name (case-insensitive). */
  project: z.string().min(1).max(200),
  dryRun: z.boolean(),
  options: ImportOptionsSchema.optional(),
  /** Remote export query (`ExportTasksQuery`): default scope `all`, archived tasks and documents included. */
  scope: ExportScopeSchema.optional(),
  includeArchived: z.boolean().optional(),
  documents: z.boolean().optional(),
});
export type RemoteImportRequest = z.infer<typeof RemoteImportRequest>;

/** `ImportResult` plus what was pulled. */
export const RemoteImportResultSchema = ImportResultSchema.extend({
  remote: z.object({
    /** The base URL as used (trailing slashes removed). */
    url: z.string(),
    project: z.object({ id: z.string(), name: z.string() }),
    /** The envelope's `exportedAt`; null when the remote did not send one. */
    exportedAt: z.string().nullable(),
  }),
});
export type RemoteImportResult = z.infer<typeof RemoteImportResultSchema>;

/**
 * Board runtime settings (CONTRACT "Server config"): `GET/PATCH /api/config`, the shape a service catalogue (HomeDashboard)
 * renders. Only these two keys; a PATCH names the ones to change (unknown keys and out-of-range values are a 400).
 * `0` turns the feature off, like the env / CLI value they default to.
 */
export const ServerSettingsPatchSchema = z
  .object({
    staleAfterMin: z.number().int().min(0).max(10_080),
    archiveAfterDays: z.number().int().min(0).max(3650),
  })
  .partial()
  .strict();
export type ServerSettingsPatch = z.infer<typeof ServerSettingsPatchSchema>;
export type ServerSettings = Required<ServerSettingsPatch>;

export const ConfigFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  type: z.enum(['boolean', 'number', 'string', 'enum', 'secret']),
  value: z.union([z.boolean(), z.number(), z.string(), z.null()]),
  options: z.array(z.string()).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  description: z.string().optional(),
  restartRequired: z.boolean().optional(),
  set: z.boolean().optional(),
});
export const ServerConfigSchema = z.object({ service: z.string(), fields: z.array(ConfigFieldSchema) });
export type ServerConfig = z.infer<typeof ServerConfigSchema>;
