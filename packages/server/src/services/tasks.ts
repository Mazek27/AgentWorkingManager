import {
  type Activity,
  type AddLinksInput,
  type AddNoteInput,
  type BulkDeleteTasksInput,
  type BulkTasksResult,
  type BulkUpdateTasksInput,
  CLAIM_DEPENDENCY_HANDOFF_LIMIT,
  CLONE_TITLE_PREFIX,
  type CloneTaskInput,
  type CommitMetaSource,
  type CreateTaskInput,
  type CreateTasksInput,
  type CreateTasksResult,
  type CustomField,
  DEFAULT_PRIORITY,
  type DodCheck,
  type DodItem,
  type FieldValue,
  fieldRefId,
  formatTaskKey,
  type HandoffBrief,
  IMPORT_MAX_TASKS,
  isDodStatus,
  isSortableFieldType,
  LINK_LIMITS,
  type Links,
  type LinksResult,
  MAX_BULK_TASKS,
  MAX_CRITERIA_PER_TASK,
  MAX_DEPENDENCIES,
  MAX_LABELS_PER_TASK,
  MAX_TASK_DEPTH,
  MESSAGE_TEXT_MAX,
  type MoveTaskInput,
  type NoteEntry,
  type OverlapWarning,
  type PrLinkSource,
  type PrMatchedIn,
  type Project,
  type ProjectCounts,
  parsePrUrl,
  parseTaskKey,
  RetroSchema,
  type ReturnTaskInput,
  type Status,
  SUMMARY_TEXT_MAX,
  type SubtaskStatus,
  type SummaryInput,
  type SummaryOverflow,
  shaMatches,
  subtaskSpecOf,
  TASK_DETAIL_ACTIVITY_LIMIT,
  type Task,
  type TaskActivityQuery,
  type TaskDetail,
  type TaskFilter,
  type TaskHandoff,
  type TaskHandoffEvent,
  type TaskHandoffHistory,
  type TaskIndex,
  type TaskListView,
  type TaskPageQuery,
  type TaskRef,
  type TaskSummary,
  type Trash,
  type UpdateTaskInput,
  type UpdateTaskMcpInput,
  utf8Bytes,
} from '@awm/shared';
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, lte, max, ne, type SQL, sql } from 'drizzle-orm';
import {
  activity,
  decisions,
  labels,
  noteEntries,
  projects,
  sprints,
  subtasks,
  taskCriteria,
  taskDependencies,
  taskDocuments,
  taskLabels,
  taskPrSources,
  tasks,
} from '../db/schema.js';
import { ConflictError, DELETED_SUBTASK_HINT, DELETED_TASK_HINT, InvalidInputError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { AppTypesService } from './app-types.js';
import { taskBudgetById, taskBudgetOf } from './budget.js';
import { autoConfirmableDodIds, checksOf, TASK_DETAIL_CHECKS_LIMIT } from './checks.js';
import type { CommentsService } from './comments.js';
import { type Actor, isAgentActor, type ServiceContext } from './context.js';
import type { CountersService } from './counters.js';
import type { DocumentsService } from './documents.js';
import type { FieldsService } from './fields.js';
import { currentHandoffFeedback } from './handoff-feedback.js';
import { cutSummaryText, handoffDocument } from './handoff-overflow.js';
import type { LabelsService } from './labels.js';
import { diffLinks, isEmptyLinks, mergeCommits, mergeFiles, mergePrs, normalizeLinks, rootPathOf } from './links.js';
import type { MessagesService } from './messages.js';
import type { MilestonesService } from './milestones.js';
import type { NoteEntriesService } from './note-entries.js';
import { type NoteVersionsService, undoData } from './note-versions.js';
import { beforeIndex, planMove, renumber } from './ordering.js';
import { currentOverlapWarnings, warnFileOverlaps } from './overlap.js';
import type { PathReservationsService } from './path-reservations.js';
import type { ProjectsService } from './projects.js';
import type { QuestionsService } from './questions.js';
import { subtaskStamp } from './replay.js';
import { currentUser, humanUserColumns } from './request-user.js';
import { emitTaskChanged } from './task-events.js';
import {
  applyFieldChanges,
  assertRequiredFields,
  copyFieldValues,
  fieldDiffPayload,
  fieldValuesByTask,
  namedFieldValues,
  planFieldChanges,
  resolveFieldInput,
} from './task-fields.js';
import {
  actualOfTask,
  ancestorsOf,
  assertReady,
  authorOf,
  childrenOf,
  commitMetaOf,
  criteriaOf,
  decodeTaskCursor,
  deletedSubtasksInProject,
  deletedTasksInProject,
  dependencyHandoffs,
  dependencyRefs,
  dependentIds,
  effortTotals,
  inProgressOf,
  liveTask,
  needsInputTask,
  notesOf,
  orphanedTask,
  parseSummary,
  projectCounts,
  prSourcesOf,
  prStatusesOf,
  queryTaskList,
  queryTaskPage,
  queryTasks,
  questionsOf,
  rawSummaryOf,
  recentHandoffs,
  relationRefs,
  subtaskActuals,
  subtasksOf,
  summaryOf,
  type TaskListItemOf,
  type TaskPageOf,
  taskFilterWhere,
  taskIndexOf,
  taskLinksOf,
  upsertCommitMeta,
} from './task-queries.js';
import { applyTemplateParams, type TemplatesService } from './templates.js';

/**
 * Import-only data of one `createMany` item (`internal.extras`, never reachable from REST / MCP; CONTRACT "Export and
 * import"): written by direct inserts right after the task, in the same transaction, without activity of their own
 * (except `task.archived`). The importer has validated and capped every value.
 */
export interface ImportExtras {
  /** Archived at import time (applied to done tasks only). */
  archived?: boolean;
  notes?: string | null;
  /** Handoff; stored with the importing actor as author. */
  summary?: { changed: string; remaining: string } | null;
  /** Index-aligned with the item's `subtasks`. */
  subtasks?: Array<{ status?: SubtaskStatus; notes?: string | null; files?: string[]; commits?: string[] } | undefined>;
  /** Created at import time in this order; `author` = the original author name (null = the importing actor). */
  noteEntries?: Array<{ body: string; author: string | null; subtaskIndex?: number }>;
  links?: { files?: string[]; commits?: string[]; prs?: string[] };
  /** Task documents, version 1. */
  documents?: Array<{ name: string; content: string }>;
  /** Acceptance criteria with their tick state, in order (already validated by the importer); no `criterion.added` rows. */
  criteria?: Array<{ text: string; done: boolean }>;
  /**
   * `preserveTimestamps` (ISO, validated by the importer): the task's and its subtasks' `createdAt`; `completedAt`
   * (done tasks only) records `task.created` as `todo` at `createdAt` and a `task.status_changed` todo -> done row at
   * `completedAt`, so the status replay (Metrics, changelog) sees the real completion. Absent: the import time.
   */
  createdAt?: string;
  completedAt?: string;
  /** `mapAssignees`: a live agent of the project to assign the task to (open tasks only). */
  agentId?: string;
  /** `task.created` payload `imported` (the originals of what is not stored as is; see `createdAt` / `completedAt`). */
  imported: {
    source: string;
    originalCreatedAt?: string;
    originalCompletedAt?: string;
    externalRef?: string;
    assignee?: string;
  };
}

/** Internal options of `createMany` (the importer); never exposed through REST / MCP schemas. */
export interface CreateManyInternal {
  /** Skip the review gate (imported done / in_review tasks, like closed GitHub issues). */
  skipReviewGate?: boolean;
  /** Index-aligned with `input.tasks`. */
  extras?: Array<ImportExtras | undefined>;
}

/** Task columns an import sets on insert (`ImportExtras`): handoff, links and `archivedAt` (done tasks only). */
function importedTaskColumns(
  extras: ImportExtras,
  status: Status,
  root: string[],
  author: { agentId: string | null; agentName: string | null; userId: string | null; userName: string | null },
  ts: string,
): Partial<typeof tasks.$inferInsert> {
  const links = extras.links ?? {};
  const summary = extras.summary?.changed.trim()
    ? ({
        changed: extras.summary.changed.trim(),
        files: [],
        remaining: extras.summary.remaining.trim(),
        ...author,
        createdAt: ts,
      } satisfies TaskSummary)
    : null;
  return {
    ...(summary ? { summary: JSON.stringify(summary) } : {}),
    ...(links.files?.length
      ? { files: mergeFiles([], links.files, root).next.slice(0, LINK_LIMITS.filesPerEntity) }
      : {}),
    ...(links.commits?.length
      ? { commits: mergeCommits([], links.commits).next.slice(0, LINK_LIMITS.commitsPerEntity) }
      : {}),
    ...(links.prs?.length ? { prs: mergePrs([], links.prs).next.slice(0, LINK_LIMITS.prsPerEntity) } : {}),
    ...(extras.archived && status === 'done' ? { archivedAt: ts } : {}),
  };
}

/** Rows archived per transaction by `archiveDone` (keeps the write lock short on a large first sweep). */
export const ARCHIVE_CHUNK = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The readiness error of a create as in_progress: planning a waiting task needs no in_progress. */
const CREATE_NOT_READY_HINT =
  'create it as todo (the default; any blockedBy is fine then) and claim it once isReady: true';

/** Statuses `listOpenRefs` includes (the open ones agents work on: not done, not waiting for review). */
const OPEN_STATUSES = ['todo', 'in_progress', 'blocked'] as const satisfies readonly Status[];
/** WIP warning: at most this many held tasks are listed, titles clipped to this many chars. */
const WIP_LIST_MAX = 5;
const WIP_TITLE_MAX = 60;

/** 409 for `in_review` in a project without the review gate (CONTRACT "Review gate"). */
export const REVIEW_GATE_OFF_MESSAGE =
  'This project has no review gate: in_review is not available; set status "done" instead (the gate is turned on in the project Settings)';
/** 409 / isError for an agent setting `done` while the project requires review. */
export const REVIEW_REQUIRED_MESSAGE =
  'This project requires review: finish with status "in_review" (+ summary, dodConfirmed); a human approves it (done) or sends it back';

/**
 * The review gate (CONTRACT "Review gate") on a move of a task to `to`: `in_review` needs the project's gate;
 * with the gate on, only a human may set `done`. Other statuses pass.
 */
export function assertReviewGate(project: Pick<Project, 'reviewRequired'>, to: Status | undefined, actor: Actor): void {
  if (to === 'in_review' && !project.reviewRequired) throw new ConflictError(REVIEW_GATE_OFF_MESSAGE);
  if (to === 'done' && project.reviewRequired && isAgentActor(actor)) throw new ConflictError(REVIEW_REQUIRED_MESSAGE);
}

/** At most this many unticked criteria are named in the criteria gate message, each clipped to this many chars. */
const CRITERIA_GATE_LIST_MAX = 5;
const CRITERIA_GATE_TEXT_MAX = 80;

/** 409 / isError text for an agent finishing a task with unticked criteria while the project requires them. */
export function criteriaRequiredMessage(open: readonly { text: string }[], total: number): string {
  const listed = open
    .slice(0, CRITERIA_GATE_LIST_MAX)
    .map((c) => (c.text.length > CRITERIA_GATE_TEXT_MAX ? `${c.text.slice(0, CRITERIA_GATE_TEXT_MAX - 1)}…` : c.text));
  const more = open.length > CRITERIA_GATE_LIST_MAX ? `; and ${open.length - CRITERIA_GATE_LIST_MAX} more` : '';
  return (
    `This project requires acceptance criteria: ${open.length}/${total} not ticked: ${listed.join('; ')}${more}. ` +
    'Verify them and tick them with update_criterion (done: true), then finish again; a human can also finish the task'
  );
}

/**
 * The acceptance-criteria gate (CONTRACT "Acceptance criteria"): with the project's `requireCriteria` on, an agent
 * cannot move a task to `done` / `in_review` while `criteria` has unticked items. Humans and other statuses pass.
 */
export function assertCriteriaGate(
  project: Pick<Project, 'requireCriteria'>,
  to: Status | undefined,
  actor: Actor,
  criteria: readonly { text: string; done: boolean }[],
): void {
  if (!project.requireCriteria || !to || !isDodStatus(to) || !isAgentActor(actor)) return;
  const open = criteria.filter((c) => !c.done);
  if (open.length > 0) throw new ConflictError(criteriaRequiredMessage(open, criteria.length));
}

/** The text of the direct message to the assignee of a task sent back from review (capped at MESSAGE_TEXT_MAX). */
export function returnMessageText(task: { id: string; title: string }, comment: string): string {
  const text = `Task #${task.id} "${task.title}" was sent back from review: ${comment}`;
  return text.length > MESSAGE_TEXT_MAX ? `${text.slice(0, MESSAGE_TEXT_MAX - 1)}…` : text;
}

/** Lightweight reference to an open task (MCP resource list); server-local, never on the wire as-is. */
export interface OpenTaskRef {
  id: string;
  title: string;
  status: Status;
  projectId: string;
  projectName: string;
}

export interface ArchiveDoneOptions {
  /** Limit to one project (NotFoundError when unknown); omitted = every project (the sweeper). */
  projectId?: string;
  /** Only done tasks whose `updatedAt` is at least this many days old; 0 = every done task. */
  olderThanDays: number;
  /** True for the server's sweep (`task.archived {auto: true}`). */
  auto?: boolean;
}

type NormalisedSummary = Pick<TaskSummary, 'changed' | 'files' | 'remaining' | 'retro'>;

/** Trims and de-duplicates `files` (order kept), trims the texts; `retro` is trimmed and left out when empty. */
export function normaliseSummary(input: SummaryInput): NormalisedSummary {
  const files = [...new Set((input.files ?? []).map((f) => f.trim()).filter(Boolean))];
  const friction = (input.retro?.friction ?? []).map((f) => f.trim()).filter(Boolean);
  const notes = input.retro?.notes?.trim() ?? '';
  const retro = friction.length > 0 || notes ? { friction, ...(notes ? { notes } : {}) } : undefined;
  return {
    changed: input.changed.trim(),
    files,
    remaining: (input.remaining ?? '').trim(),
    ...(retro ? { retro } : {}),
  };
}

const sameRetro = (a: NormalisedSummary['retro'], b: NormalisedSummary['retro']) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const sameHandoff = (a: NormalisedSummary, b: NormalisedSummary) =>
  a.changed === b.changed &&
  a.remaining === b.remaining &&
  a.files.length === b.files.length &&
  a.files.every((f, i) => f === b.files[i]) &&
  sameRetro(a.retro, b.retro);

/**
 * Throws ConflictError when `confirmed` has ids that are not in `items` (CONTRACT "Definition of done"); the message
 * lists the valid `id=text` pairs so the agent can retry.
 */
export function assertKnownDodIds(confirmed: string[], items: DodItem[]): void {
  const unknown = confirmed.filter((id) => !items.some((i) => i.id === id));
  if (unknown.length === 0) return;
  const current =
    items.length > 0
      ? items.map((i) => `${i.id}=${i.text}`).join('; ')
      : '(none: the project has no Definition of Done)';
  throw new ConflictError(`Unknown DoD item ids: ${unknown.join(', ')}. Current items: ${current}`);
}

/** A DoD check of `items` with `confirmed` ids ticked (ids must be known). */
export function dodCheckOf(items: DodItem[], confirmed: string[], checkedAt: string): DodCheck {
  assertKnownDodIds(confirmed, items);
  return { checkedAt, items: items.map(({ id, text }) => ({ id, text, confirmed: confirmed.includes(id) })) };
}

/**
 * The DoD check after a status change from `cur.status` to `to` (CONTRACT "Definition of done", "Review gate"):
 * becoming a DoD status (`done`, or `in_review` under the review gate) snapshots `dod` (the project's DoD) with the
 * `confirmed` ids ticked (unknown ids -> ConflictError; no DoD clears a stale check), leaving one clears it;
 * undefined = unchanged. `confirmed` undefined on `in_review -> done` (a human approving without ticking) keeps the
 * confirmations recorded with `in_review`. Shared by `update` / `move` and the time-travel restore.
 */
export function dodOnStatusChange(
  cur: { status: Status; dodCheck: DodCheck | null },
  to: Status,
  dod: DodItem[],
  confirmed: string[] | undefined,
  ts: string,
): DodCheck | null | undefined {
  if (isDodStatus(to)) {
    assertKnownDodIds(confirmed ?? [], dod);
    const carried =
      confirmed ??
      (cur.status === 'in_review' && cur.dodCheck
        ? cur.dodCheck.items.filter((i) => i.confirmed && dod.some((d) => d.id === i.id)).map((i) => i.id)
        : []);
    if (dod.length > 0) return dodCheckOf(dod, carried, ts);
    return cur.dodCheck !== null ? null : undefined;
  }
  if (isDodStatus(cur.status) && cur.dodCheck !== null) return null;
  return undefined;
}

/** `dod {confirmed, total}` of a `task.status_changed` payload for a new DoD check (empty when there is none). */
export const dodSummary = (check: DodCheck | null | undefined): { dod?: { confirmed: number; total: number } } =>
  check ? { dod: { confirmed: check.items.filter((i) => i.confirmed).length, total: check.items.length } } : {};

/** A full tasks row (Task plus the detail-only columns: summary, files, commits). */
type TaskRow = typeof tasks.$inferSelect;

/**
 * How `addLinks` got its one PR when it is not a plain manual link (CONTRACT "Links"): writes the
 * `task_pr_sources` row and records `pr.linked` (the PR's `title`, `repo`, `number` go into its payload).
 */
export interface PrSourceInput {
  source: Exclude<PrLinkSource, 'manual'>;
  matchedKey: string;
  matchedIn: PrMatchedIn;
  title: string | null;
  repo: string;
  number: number;
}

export interface AddLinksOptions {
  /** ISO time dating the activity row (a replayed hook write). */
  at?: string;
  /** Link source of the single PR in `input.prs` (the PR key sync); without it a new PR link is `manual`. */
  prSource?: PrSourceInput;
  /** Source of `input.commitMeta` rows: `plugin` for REST (the plugin's hook / outbox), `manual` (default) for MCP. */
  commitMetaSource?: Exclude<CommitMetaSource, 'github'>;
}

export interface GetTaskOptions {
  includeDeleted?: boolean;
  /** Max `activity` entries (0..TASK_DETAIL_ACTIVITY_LIMIT, the default). */
  activityLimit?: number;
}

type TaskPatch = Partial<
  Pick<
    Task,
    | 'title'
    | 'description'
    | 'notes'
    | 'assignedAgentId'
    | 'position'
    | 'milestoneId'
    | 'sprintId'
    | 'priority'
    | 'estimate'
    | 'parentId'
    | 'dueDate'
    | 'budgetUsd'
    | 'appTypeId'
  >
>;
const PATCHABLE = [
  'title',
  'description',
  'notes',
  'assignedAgentId',
  'position',
  'milestoneId',
  'sprintId',
  'priority',
  'estimate',
  'parentId',
  'dueDate',
  'budgetUsd',
  'appTypeId',
] as const;

/** ConflictError message for planning a task into a completed sprint (CONTRACT "Sprints": completed = read-only). */
export const sprintReadOnlyMessage = (name: string) => `Sprint ${name} is completed (read-only)`;

export type TasksService = ReturnType<typeof createTasksService>;

export function createTasksService(
  ctx: ServiceContext,
  deps: {
    activity: ActivityService;
    agents: AgentsService;
    projects: ProjectsService;
    questions: QuestionsService;
    templates: TemplatesService;
    milestones: MilestonesService;
    labels: LabelsService;
    appTypes: AppTypesService;
    fields: FieldsService;
    noteVersions: NoteVersionsService;
    noteEntries: NoteEntriesService;
    comments: CommentsService;
    documents: DocumentsService;
    messages: MessagesService;
    counters: CountersService;
    pathReservations: PathReservationsService;
  },
) {
  const { db } = ctx;

  /**
   * The milestone id an input asks for: `milestone` (a name, resolved in the project; NotFoundError lists the
   * available names) wins over `milestoneId` (checked to exist and belong to the project); `null` clears it;
   * undefined = not mentioned.
   */
  const resolveMilestoneId = (
    projectId: string,
    input: { milestone?: string | null; milestoneId?: string | null },
  ): string | null | undefined => {
    if (input.milestone !== undefined) {
      return input.milestone === null ? null : deps.milestones.mustGetByName(projectId, input.milestone).id;
    }
    if (input.milestoneId === undefined || input.milestoneId === null) return input.milestoneId;
    const m = deps.milestones.mustGet(input.milestoneId);
    if (m.projectId !== projectId) throw new ConflictError(`Milestone ${m.name} belongs to another project`);
    return m.id;
  };

  /**
   * The sprint id an input asks for (CONTRACT "Sprints"): `sprint` (a name, case-insensitive, or `active` for the
   * project's active sprint) wins over `sprintId`; `null` = backlog; undefined = not mentioned. Reads the `sprints`
   * table directly. Unknown name / id or no active sprint -> NotFoundError; another project's sprint -> ConflictError;
   * a completed sprint -> ConflictError (read-only), unless it is `current` (the task is already there: a no-op).
   * Only the target is checked: moving a task OUT of a completed sprint is allowed.
   */
  const resolveSprintId = (
    projectId: string,
    input: { sprint?: string | null; sprintId?: string | null },
    current: string | null = null,
  ): string | null | undefined => {
    let row: typeof sprints.$inferSelect | undefined;
    if (input.sprint !== undefined) {
      if (input.sprint === null) return null;
      const ref = input.sprint.trim();
      if (ref.toLowerCase() === 'active') {
        row = db
          .select()
          .from(sprints)
          .where(and(eq(sprints.projectId, projectId), eq(sprints.state, 'active')))
          .get();
        if (!row) {
          const err = new NotFoundError('Sprint', 'active');
          err.message = 'No active sprint in this project';
          throw err;
        }
      } else {
        // `name` is COLLATE NOCASE in the DDL, so `=` matches case-insensitively.
        row = db
          .select()
          .from(sprints)
          .where(and(eq(sprints.projectId, projectId), eq(sprints.name, ref)))
          .get();
        if (!row) {
          const open = db
            .select({ name: sprints.name })
            .from(sprints)
            .where(and(eq(sprints.projectId, projectId), inArray(sprints.state, ['planned', 'active'])))
            .orderBy(asc(sprints.startDate), asc(sprints.name))
            .all()
            .map((x) => x.name);
          const err = new NotFoundError('Sprint', ref);
          err.message = `Sprint not found: ${ref} (${open.length ? `available: ${open.join(', ')}` : 'no planned or active sprint'})`;
          throw err;
        }
      }
    } else {
      if (input.sprintId === undefined || input.sprintId === null) return input.sprintId;
      row = db.select().from(sprints).where(eq(sprints.id, input.sprintId)).get();
      if (!row) throw new NotFoundError('Sprint', input.sprintId);
      if (row.projectId !== projectId) throw new ConflictError(`Sprint ${row.name} belongs to another project`);
    }
    if (row.state === 'completed' && row.id !== current) throw new ConflictError(sprintReadOnlyMessage(row.name));
    return row.id;
  };

  /**
   * The labels an input asks for (CONTRACT "Labels"): `labels` (names, case-insensitive; NotFoundError lists the
   * available ones) wins over `labelIds` (NotFoundError for an unknown id, ConflictError for another project's
   * label); deduplicated; undefined = not mentioned.
   */
  const resolveLabels = (
    projectId: string,
    input: { labels?: string[]; labelIds?: string[] },
  ): { id: string; name: string }[] | undefined => {
    if (input.labels !== undefined) return deps.labels.resolveNames(projectId, input.labels);
    if (input.labelIds !== undefined) return deps.labels.resolveIds(projectId, input.labelIds);
    return undefined;
  };

  const assertLabelCount = (n: number) => {
    if (n > MAX_LABELS_PER_TASK) throw new ConflictError(`Too many labels (max ${MAX_LABELS_PER_TASK})`);
  };

  /**
   * Acceptance criteria of a new task (CONTRACT "Acceptance criteria"): the explicit texts as given (explicit
   * duplicates are kept, like `criteria.add`), then the template's texts not already present (trimmed,
   * case-insensitive; the first spelling wins). Over MAX_CRITERIA_PER_TASK -> ConflictError.
   */
  const mergeCriteria = (explicit: readonly string[], fromTemplate: readonly string[]): string[] => {
    const merged = [...explicit];
    const seen = new Set(explicit.map((t) => t.trim().toLowerCase()));
    for (const text of fromTemplate) {
      const k = text.trim().toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(text);
    }
    if (merged.length > MAX_CRITERIA_PER_TASK && fromTemplate.length > 0) {
      throw new ConflictError(`Too many acceptance criteria (max ${MAX_CRITERIA_PER_TASK}) including the template's`);
    }
    return merged;
  };

  /** The task's current labels (id + name), by name. */
  const labelsOfTask = (taskId: string): { id: string; name: string }[] =>
    db
      .select({ id: labels.id, name: labels.name })
      .from(taskLabels)
      .innerJoin(labels, eq(labels.id, taskLabels.labelId))
      .where(eq(taskLabels.taskId, taskId))
      .orderBy(asc(labels.name))
      .all();

  /** The project's fields (archived included) when the filter has `fields` clauses; none otherwise. */
  const fieldDefsFor = (projectId: string, filter: TaskFilter) =>
    filter.fields?.length ? deps.fields.allOf(projectId) : [];

  /** The field of `sort=field:<id>` on the paged list: a live, sortable field of the project, else InvalidInputError. */
  const sortFieldOf = (projectId: string, fieldId: string): CustomField => {
    const field = deps.fields.get(fieldId);
    if (!field || field.projectId !== projectId) throw new InvalidInputError(`Invalid sort: unknown field ${fieldId}`);
    if (field.archivedAt !== null) throw new InvalidInputError(`Invalid sort: field ${field.name} is archived`);
    if (!isSortableFieldType(field.type))
      throw new InvalidInputError(`Invalid sort: field ${field.name} (${field.type}) cannot be sorted`);
    return field;
  };

  // A replayed hook write (actor.replayed) must not make its agent look live.
  const touch = (actor: Actor) => {
    if (actor?.agentId && !actor.replayed) deps.agents.touch(actor.agentId);
  };

  /** Runs `fn` per distinct id (input order); an error gets the id as prefix and keeps its class (bulk MCP edits). */
  const eachTask = <T>(ids: string[], fn: (id: string) => T): T[] =>
    [...new Set(ids)].map((id) => {
      try {
        return fn(id);
      } catch (err) {
        if (err instanceof Error) err.message = `${id}: ${err.message}`;
        throw err;
      }
    });

  /** NotFoundError for a task that is missing, with the restore hint when it is in the trash. */
  const notFound = (id: string): NotFoundError => {
    const row = db.select({ deletedAt: tasks.deletedAt }).from(tasks).where(eq(tasks.id, id)).get();
    return new NotFoundError('Task', id, row?.deletedAt ? DELETED_TASK_HINT : undefined);
  };

  /**
   * The task id a reference names (CONTRACT "Task keys"): `ref` itself when it is a task id (deleted tasks too),
   * else the task whose key it is (`AWM-12`, any case; deleted tasks too, so the restore hint still shows), else
   * `ref` unchanged (the caller's lookup then fails with NotFound for it, as before keys).
   */
  const resolveRef = (ref: string): string => {
    if (db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, ref)).get()) return ref;
    const key = parseTaskKey(ref);
    if (!key) return ref;
    const row = db
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(sql`${projects.key} = ${key.projectKey} COLLATE NOCASE`, eq(tasks.number, key.number)))
      .get();
    return row?.id ?? ref;
  };

  /** The live (not trashed) task a reference (id or key) names, or null; never throws (the PR key sync uses it). */
  const findRef = (ref: string): TaskRow | null => {
    const t = db
      .select()
      .from(tasks)
      .where(eq(tasks.id, resolveRef(ref)))
      .get();
    return t && !t.deletedAt ? t : null;
  };

  /**
   * PR link sources after a manual change of the task's PRs (CONTRACT "Links"); must run inside `ctx.mutate`.
   * `removed` URLs get `removed_at` (a `manual` row is inserted when there is none), so the PR key sync never links
   * them to this task again; `added` URLs (a human or agent linking them again) become `manual` and live.
   */
  const notePrChanges = (taskId: string, added: string[], removed: string[], ts: string) => {
    if (added.length > 0) {
      db.update(taskPrSources)
        .set({ source: 'manual', matchedKey: null, matchedIn: null, linkedAt: ts, removedAt: null })
        .where(and(eq(taskPrSources.taskId, taskId), inArray(taskPrSources.url, added)))
        .run();
    }
    for (const url of removed) {
      db.insert(taskPrSources)
        .values({ taskId, url, source: 'manual', matchedKey: null, matchedIn: null, linkedAt: ts, removedAt: ts })
        .onConflictDoUpdate({ target: [taskPrSources.taskId, taskPrSources.url], set: { removedAt: ts } })
        .run();
    }
  };
  /** `filter` with its `parent` filter resolved when it is a task key (`AWM-12`, CONTRACT "Task keys"). */
  const withParentRef = <F extends { parent?: string }>(filter: F): F =>
    filter.parent && filter.parent !== 'none' ? { ...filter, parent: resolveRef(filter.parent) } : filter;

  /** The live task row; a deleted task is NotFound with the restore hint (CONTRACT "Soft delete"). */
  const mustGetTask = (id: string): TaskRow => {
    const t = db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!t) throw new NotFoundError('Task', id);
    if (t.deletedAt) throw new NotFoundError('Task', id, DELETED_TASK_HINT);
    return t;
  };

  /** The write of `addNote` (doc there); returns the entry. */
  const addNoteEntry = (id: string, input: AddNoteInput, actor?: Actor, opts: { at?: string } = {}): NoteEntry => {
    const written = ctx.mutate(() => {
      const task = mustGetTask(id);
      const ts = now();
      const entry = deps.noteEntries.add(id, input, actor, opts.at ?? ts);
      db.update(tasks).set({ updatedAt: ts }).where(eq(tasks.id, id)).run();
      if (entry.subtaskId) {
        const cur = db
          .select({ updatedAt: subtasks.updatedAt })
          .from(subtasks)
          .where(eq(subtasks.id, entry.subtaskId))
          .get();
        const updatedAt = subtaskStamp(cur?.updatedAt ?? ts, opts.at, ts);
        db.update(subtasks).set({ updatedAt }).where(eq(subtasks.id, entry.subtaskId)).run();
        ctx.emit({ type: 'subtask.changed', projectId: task.projectId, taskId: id, subtaskId: entry.subtaskId });
      }
      deps.activity.record({
        projectId: task.projectId,
        taskId: id,
        subtaskId: entry.subtaskId,
        agentId: actor?.agentId,
        type: 'note.added',
        payload: { text: input.text, subtaskId: entry.subtaskId, entryId: entry.id },
        createdAt: opts.at,
      });
      emitTask(task.projectId, id, task.status);
      return entry;
    });
    touch(actor);
    return written;
  };

  /**
   * The body of `addLinks` (doc there); must run inside `ctx.mutate` (the PR key sync runs it for many PRs in one
   * transaction). With `opts.prSource` the one PR in `input.prs` gets its `task_pr_sources` row and `pr.linked`.
   */
  const addLinksTx = (id: string, input: AddLinksInput, actor: Actor, opts: AddLinksOptions = {}): LinksResult => {
    if ((opts.prSource || input.prSource) && (input.prs?.length !== 1 || input.subtaskId)) {
      throw new InvalidInputError('prSource needs exactly one PR and no subtaskId');
    }
    let prSource = opts.prSource;
    if (!prSource && input.prSource) {
      // The plugin's source (REST): repo / number from the URL; a PR URL that is not github.com stays a manual link.
      const parsed = parsePrUrl(input.prs![0]);
      if (parsed) prSource = { ...input.prSource, title: null, repo: parsed.repo, number: parsed.number };
    }
    const task = mustGetTask(id);
    // Same rule as the AddLinksInput schema, for callers that skip it.
    if (input.subtaskId && input.prs?.length) throw new InvalidInputError('prs are task-level: omit subtaskId');
    let sub: { id: string; files: string[]; commits: string[]; updatedAt: string } | undefined;
    if (input.subtaskId) {
      const found = db.select().from(subtasks).where(eq(subtasks.id, input.subtaskId)).get();
      if (!found || found.taskId !== id) throw new NotFoundError('Subtask', input.subtaskId);
      if (found.deletedAt) throw new NotFoundError('Subtask', input.subtaskId, DELETED_SUBTASK_HINT);
      sub = found;
    }
    const target = sub ?? task;
    const files = mergeFiles(target.files, input.files ?? [], rootPathOf(db, task.projectId));
    const commits = mergeCommits(target.commits, input.commits ?? []);
    // PRs are task-level (the schema rejects them with subtaskId), so they always merge into the task.
    const prs = mergePrs(task.prs, input.prs ?? []);
    if (files.next.length > LINK_LIMITS.filesPerEntity) {
      throw new ConflictError(`Too many files linked (max ${LINK_LIMITS.filesPerEntity})`);
    }
    if (commits.next.length > LINK_LIMITS.commitsPerEntity) {
      throw new ConflictError(`Too many commits linked (max ${LINK_LIMITS.commitsPerEntity})`);
    }
    if (prs.next.length > LINK_LIMITS.prsPerEntity) {
      throw new ConflictError(`Too many PRs linked (max ${LINK_LIMITS.prsPerEntity})`);
    }
    const added: LinksResult['added'] = {
      files: files.added,
      commits: commits.added,
      ...(prs.added.length > 0 ? { prs: prs.added } : {}),
    };
    const out: LinksResult = {
      taskId: id,
      subtaskId: sub?.id ?? null,
      files: files.next,
      commits: commits.next,
      prs: prs.next,
      added,
    };
    const ts = now();
    // Commit metadata is not a link: stored even when every commit was already linked (keyed by the stored, longer SHA).
    const metaRows = (input.commitMeta ?? []).flatMap((m) => {
      const stored = commits.next.filter((c) => shaMatches(c, m.sha)).sort((a, b) => b.length - a.length)[0];
      return stored ? [{ sha: stored, subject: m.subject, author: m.author, committedAt: m.committedAt }] : [];
    });
    const metaChanged =
      upsertCommitMeta(db, task.projectId, metaRows, opts.commitMetaSource ?? 'manual', ts).length > 0;
    if (isEmptyLinks(added) && prs.added.length === 0) {
      if (metaChanged) emitTask(task.projectId, id, task.status);
      return out;
    }

    if (sub) {
      db.update(subtasks)
        .set({ files: files.next, commits: commits.next, updatedAt: subtaskStamp(sub.updatedAt, opts.at, ts) })
        .where(eq(subtasks.id, sub.id))
        .run();
      db.update(tasks).set({ updatedAt: ts }).where(eq(tasks.id, id)).run();
      ctx.emit({ type: 'subtask.changed', projectId: task.projectId, taskId: id, subtaskId: sub.id });
    } else {
      db.update(tasks)
        .set({ files: files.next, commits: commits.next, prs: prs.next, updatedAt: ts })
        .where(eq(tasks.id, id))
        .run();
    }
    deps.activity.record({
      projectId: task.projectId,
      taskId: id,
      subtaskId: sub?.id ?? null,
      agentId: actor?.agentId,
      type: 'links.changed',
      payload: {
        subtaskId: sub?.id ?? null,
        added,
        removed: { files: [], commits: [] },
        before: { files: target.files, commits: target.commits, ...(prs.added.length > 0 ? { prs: task.prs } : {}) },
        // A backdated row keeps when it was written: its `before` describes that moment (time travel undoes by it).
        ...(opts.at !== undefined ? { recordedAt: ts } : {}),
      },
      createdAt: opts.at,
    });
    if (prSource && prs.added.length === 1) {
      const url = prs.added[0]!;
      const src = prSource;
      db.insert(taskPrSources)
        .values({
          taskId: id,
          url,
          source: src.source,
          matchedKey: src.matchedKey,
          matchedIn: src.matchedIn,
          linkedAt: ts,
          removedAt: null,
        })
        .onConflictDoUpdate({
          target: [taskPrSources.taskId, taskPrSources.url],
          set: {
            source: src.source,
            matchedKey: src.matchedKey,
            matchedIn: src.matchedIn,
            linkedAt: ts,
            removedAt: null,
          },
        })
        .run();
      deps.activity.record({
        projectId: task.projectId,
        taskId: id,
        agentId: actor?.agentId,
        type: 'pr.linked',
        payload: {
          url,
          repo: src.repo,
          number: src.number,
          title: src.title,
          source: src.source,
          matchedKey: src.matchedKey,
          matchedIn: src.matchedIn,
        },
        createdAt: opts.at,
      });
    } else if (prs.added.length > 0) {
      // A manual link of a PR that was unlinked before (or linked by key) makes it a live manual link.
      notePrChanges(id, prs.added, [], ts);
    }
    emitTask(task.projectId, id, task.status);
    // File overlaps of the newly added files (task or subtask target alike: both count as the task's files).
    const warnings = warnFileOverlaps(ctx, deps, { task, files: files.added, actor });
    if (warnings.length > 0) out.warnings = warnings;
    return out;
  };

  /**
   * The task's detail; null when missing or deleted (unless `includeDeleted`, for the UI's trash view). `activityLimit`
   * (default TASK_DETAIL_ACTIVITY_LIMIT) caps `activity`; 0 skips it.
   */
  function get(id: string, opts: GetTaskOptions = {}): TaskDetail | null {
    const [task] = queryTasks(db, and(eq(tasks.id, id), opts.includeDeleted ? undefined : liveTask), 'board', {
      fields: 'all',
    });
    if (!task) return null;
    const activityLimit = opts.activityLimit ?? TASK_DETAIL_ACTIVITY_LIMIT;
    const subs = subtasksOf(db, id);
    const actual = actualOfTask(db, task);
    const links = taskLinksOf(db, id);
    const effort = effortTotals(subs);
    const budget = taskBudgetOf(db, task, effort?.costUsd);
    return {
      ...task,
      notes: notesOf(db, id),
      summary: summaryOf(db, id),
      handoffFeedback: currentHandoffFeedback(db, id, currentUser()?.id ?? null),
      ...links,
      prSources: prSourcesOf(db, id, links.prs),
      prStatuses: prStatusesOf(db, links.prs),
      commitMeta: commitMetaOf(db, task.projectId, [...new Set([...links.commits, ...subs.flatMap((x) => x.commits)])]),
      subtasks: subs,
      criteria: criteriaOf(db, id),
      checks: checksOf(db, id, TASK_DETAIL_CHECKS_LIMIT),
      activity: activityLimit > 0 ? deps.activity.listForTask(id, activityLimit) : [],
      ...dependencyRefs(db, id),
      relations: relationRefs(db, id),
      questions: questionsOf(db, id),
      ...deps.noteEntries.forDetail(id),
      ...deps.comments.forDetail(id),
      documents: deps.documents.forDetail(id),
      autoResumeAttempts:
        db
          .select({ n: count() })
          .from(activity)
          .where(and(eq(activity.taskId, id), eq(activity.type, 'task.auto_resumed')))
          .get()?.n ?? 0,
      effort,
      ...(budget ? { budget } : {}),
      actualMinutes: actual?.minutes ?? null,
      actualSource: actual?.source ?? null,
      subtaskActualMinutes: subtaskActuals(db, id, subs),
      ancestors: ancestorsOf(db, id),
      children: childrenOf(db, id),
    };
  }

  const mustGetDetail = (id: string, opts: GetTaskOptions = {}): TaskDetail => {
    const d = get(id, opts);
    if (!d) throw notFound(id);
    return d;
  };

  /** The task's current assignee when it is another agent that is still live (not stale), else null. */
  const liveOtherHolder = (task: Task, agentId: string, nowMs: number) => {
    if (!task.assignedAgentId || task.assignedAgentId === agentId) return null;
    const holder = deps.agents.get(task.assignedAgentId);
    return holder && !deps.agents.isStale(holder, nowMs) ? holder : null;
  };

  /**
   * Current live prerequisite ids of a task. Edges to deleted tasks are hidden: `blockedBy` replaces only the live
   * ones, so a hidden edge comes back when its task is restored.
   */
  const prerequisiteIds = (taskId: string): string[] =>
    db
      .select({ id: taskDependencies.dependsOnTaskId })
      .from(taskDependencies)
      .innerJoin(tasks, eq(tasks.id, taskDependencies.dependsOnTaskId))
      .where(and(eq(taskDependencies.taskId, taskId), liveTask))
      .all()
      .map((r) => r.id);

  /** Every dependency edge of the project (edges of deleted tasks too): task id -> prerequisite ids. */
  const projectEdges = (projectId: string): Map<string, string[]> => {
    const edges = new Map<string, string[]>();
    const rows = db
      .select({ from: taskDependencies.taskId, to: taskDependencies.dependsOnTaskId })
      .from(taskDependencies)
      .innerJoin(tasks, eq(tasks.id, taskDependencies.taskId))
      .where(eq(tasks.projectId, projectId))
      .all();
    for (const { from, to } of rows) edges.set(from, [...(edges.get(from) ?? []), to]);
    return edges;
  };

  /**
   * First cycle the edges `task -> ids` would close, as a path starting and ending at `task.id`, or null.
   * Walks every edge in the task's project (edges of deleted tasks too, so a restore can never close a cycle),
   * starting from `ids` only. The task's own current edges need no replacing: the walk ends when it reaches
   * `task.id`, so it never follows them, and a cycle through them that skips `ids` would already exist (each edge
   * is checked when added). `edges` = a caller-kept `projectEdges` map (bulk create).
   */
  const findCycle = (
    task: Task,
    ids: string[],
    edges: Map<string, string[]> = projectEdges(task.projectId),
  ): string[] | null => {
    const visited = new Set<string>();
    const path = [task.id];
    const walk = (node: string): boolean => {
      path.push(node);
      if (node === task.id) return true;
      if (!visited.has(node)) {
        visited.add(node);
        for (const next of edges.get(node) ?? []) if (walk(next)) return true;
      }
      path.pop();
      return false;
    };
    for (const id of ids) if (walk(id)) return path;
    return null;
  };

  /**
   * Replaces the task's prerequisites with `ids` (deduped). Must run inside `ctx.mutate`.
   * Unknown id -> NotFoundError; self, other project, too many, cycle -> ConflictError (nothing written).
   * Records `task.dependencies_changed {added, removed}`; an unchanged set writes nothing. `emit: false` (bulk create)
   * writes the row without its `activity.added` / `task.changed` events. `edges` (bulk create): a `projectEdges` map
   * the cycle check reads instead of the database; it is updated with the task's new prerequisites.
   */
  const setDependencies = (
    task: Task,
    ids: string[],
    actor: Actor,
    opts: { emit?: boolean; edges?: Map<string, string[]> } = {},
  ): void => {
    // Entries may be task keys (`AWM-12`, CONTRACT "Task keys").
    const wanted = [...new Set(ids.map(resolveRef))];
    if (wanted.includes(task.id)) throw new ConflictError(`Task #${task.id} cannot depend on itself`);
    if (wanted.length > MAX_DEPENDENCIES) {
      throw new ConflictError(`A task can have at most ${MAX_DEPENDENCIES} dependencies`);
    }
    const found = wanted.length > 0 ? db.select().from(tasks).where(inArray(tasks.id, wanted)).all() : [];
    for (const id of wanted) {
      const dep = found.find((t) => t.id === id);
      if (!dep) throw new NotFoundError('Task', id);
      if (dep.deletedAt) throw new NotFoundError('Task', id, DELETED_TASK_HINT);
      if (dep.projectId !== task.projectId) throw new ConflictError(`Task #${id} belongs to another project`);
    }
    const current = prerequisiteIds(task.id);
    const added = wanted.filter((id) => !current.includes(id));
    const removed = current.filter((id) => !wanted.includes(id));
    if (added.length === 0 && removed.length === 0) return;
    const cycle = added.length > 0 ? findCycle(task, wanted, opts.edges) : null;
    if (cycle) throw new ConflictError(`Dependency cycle: ${cycle.map((id) => `#${id}`).join(' -> ')}`);
    opts.edges?.set(task.id, [...(opts.edges.get(task.id) ?? []).filter((id) => !removed.includes(id)), ...added]);

    const ts = now();
    if (removed.length > 0) {
      db.delete(taskDependencies)
        .where(and(eq(taskDependencies.taskId, task.id), inArray(taskDependencies.dependsOnTaskId, removed)))
        .run();
    }
    for (const id of added) {
      db.insert(taskDependencies).values({ taskId: task.id, dependsOnTaskId: id, createdAt: ts }).run();
    }
    db.update(tasks).set({ updatedAt: ts }).where(eq(tasks.id, task.id)).run();
    const emit = opts.emit !== false;
    deps.activity.record(
      {
        projectId: task.projectId,
        taskId: task.id,
        agentId: actor?.agentId,
        type: 'task.dependencies_changed',
        payload: { added, removed },
      },
      { emit },
    );
    if (emit) emitTask(task.projectId, task.id, task.status);
  };

  /**
   * Queues `task.changed` for one task with its status (CONTRACT "Events": the web refetches only the Board columns of
   * `status` and `from`). `status` omitted = read from the row (none when the row is gone); `from` = the status before,
   * sent only when it differs.
   */
  const emitTask = (projectId: string, taskId: string, status?: Status, from?: Status) =>
    emitTaskChanged(ctx, projectId, taskId, status, from);

  /** Queues `task.changed` for every task waiting on `task` (their readiness may have changed). */
  const emitDependents = (task: Task) => {
    for (const depId of dependentIds(db, task.id)) emitTask(task.projectId, depId);
  };

  /** Raw `parent_id` of a task row (trashed rows included); undefined for a missing row. */
  const rawParentOf = (id: string): string | null | undefined =>
    db.select({ parentId: tasks.parentId }).from(tasks).where(eq(tasks.id, id)).get()?.parentId;

  /** Levels of the task's subtree (1 = no children; trashed descendants included); 1 for a task not created yet. */
  const subtreeHeight = (id: string | null): number => {
    if (id === null) return 1;
    const seen = new Set([id]);
    let frontier = [id];
    let height = 1;
    for (;;) {
      const next = db
        .select({ id: tasks.id })
        .from(tasks)
        .where(inArray(tasks.parentId, frontier))
        .all()
        .map((r) => r.id)
        .filter((c) => !seen.has(c));
      if (next.length === 0) return height;
      for (const c of next) seen.add(c);
      frontier = next;
      height++;
    }
  };

  /**
   * Parent rules (CONTRACT "Parent tasks (epics)") for putting `task` (`id: null` for a task not created yet) under
   * `parentId`: unknown parent -> NotFoundError, in the trash -> NotFoundError with the restore hint; itself, another
   * project, a cycle, more than MAX_TASK_DEPTH levels -> ConflictError. The cycle and depth checks walk every row,
   * trashed ones included, so a restore can never close a cycle or exceed the depth.
   */
  const assertParent = (task: { id: string | null; projectId: string }, parentId: string): void => {
    if (task.id === parentId) throw new ConflictError(`Task #${parentId} cannot be its own parent`);
    const parent = db
      .select({ id: tasks.id, projectId: tasks.projectId, deletedAt: tasks.deletedAt })
      .from(tasks)
      .where(eq(tasks.id, parentId))
      .get();
    if (!parent) throw new NotFoundError('Task', parentId);
    if (parent.deletedAt) throw new NotFoundError('Task', parentId, DELETED_TASK_HINT);
    if (parent.projectId !== task.projectId) throw new ConflictError(`Task #${parentId} belongs to another project`);
    // The parent and its ancestors (raw chain); reaching the task itself closes a cycle.
    const chain = [parentId];
    for (let next = rawParentOf(parentId); next; next = rawParentOf(next)) {
      if (next === task.id) {
        throw new ConflictError(`Parent cycle: ${[task.id, ...chain, task.id].map((id) => `#${id}`).join(' -> ')}`);
      }
      if (chain.includes(next)) break; // a cycle above the task (corrupt data): stop walking
      chain.push(next);
    }
    if (chain.length + subtreeHeight(task.id) > MAX_TASK_DEPTH) {
      throw new ConflictError(`Tasks nest at most ${MAX_TASK_DEPTH} levels`);
    }
  };

  /** Queues `task.changed` for the parent task `parentId` (its epic progress / children may have changed). */
  const emitParent = (projectId: string, parentId: string | null | undefined) => {
    if (parentId) emitTask(projectId, parentId);
  };

  /**
   * The body of `update` (doc there); must run inside `ctx.mutate`. `statusExtra` is merged into the
   * `task.status_changed` payload (`move` folds its `position {from, to}` in there). Returns false when nothing
   * changed (no writes).
   */
  const applyUpdate = (
    id: string,
    rawInput: UpdateTaskInput,
    actor: Actor,
    statusExtra: Record<string, unknown> = {},
  ): boolean => {
    const cur = mustGetTask(id);
    // `parentId` may be a task key (`AWM-12`, CONTRACT "Task keys").
    const input = rawInput.parentId ? { ...rawInput, parentId: resolveRef(rawInput.parentId) } : rawInput;
    // Parent rules before any write (null = top-level, no checks).
    if (input.parentId !== undefined && input.parentId !== null) assertParent(cur, input.parentId);
    if (input.blockedBy !== undefined) setDependencies(cur, input.blockedBy, actor);
    const patch: TaskPatch = {};
    const milestoneId = resolveMilestoneId(cur.projectId, input);
    const sprintId = resolveSprintId(cur.projectId, input, cur.sprintId);
    // The task's own app type (CONTRACT "App types"): `appType` (name) wins over `appTypeId`; null clears.
    const appTypeId = deps.appTypes.resolveRef(cur.projectId, input);
    for (const key of PATCHABLE) {
      const value =
        key === 'milestoneId'
          ? milestoneId
          : key === 'sprintId'
            ? sprintId
            : key === 'appTypeId'
              ? appTypeId
              : input[key];
      if (value !== undefined && value !== (cur[key] ?? null)) Object.assign(patch, { [key]: value });
    }
    // A paused agent or one with a stop request gets no new work (CONTRACT "Agent pause and stop").
    if (patch.assignedAgentId) deps.agents.assertAgentActive(patch.assignedAgentId);
    if (actor?.agentId && patch.assignedAgentId !== undefined) {
      // Agents must not take a task from a live other agent this way (CONTRACT "Claiming"); the UI may.
      const holder = liveOtherHolder(cur, actor.agentId, Date.now());
      if (holder) throw new ConflictError(`Task is held by ${holder.name}; use claim_task`);
    }
    const changed: string[] = Object.keys(patch);
    // Labels REPLACE the set (`[]` clears); the name diff goes into the `task.updated` payload.
    const wantedLabels = resolveLabels(cur.projectId, input);
    // `before` = the replaced label ids, sorted: time travel undoes the set with it (`before.labels`).
    let labelDiff:
      | { add: { id: string; name: string }[]; remove: { id: string; name: string }[]; before: string[] }
      | undefined;
    if (wantedLabels !== undefined) {
      assertLabelCount(wantedLabels.length);
      const current = labelsOfTask(id);
      const add = wantedLabels.filter((l) => !current.some((c) => c.id === l.id));
      const remove = current.filter((c) => !wantedLabels.some((l) => l.id === c.id));
      if (add.length > 0 || remove.length > 0) {
        labelDiff = { add, remove, before: current.map((c) => c.id).sort() };
        changed.push('labels');
      }
    }
    // Custom fields MERGE (only the named fields change; null clears); clearing a required value is a conflict.
    const resolvedFields = resolveFieldInput(deps.fields, cur.projectId, input);
    const fieldChanges = resolvedFields ? planFieldChanges(db, id, resolvedFields, { forbidClearRequired: true }) : [];
    if (fieldChanges.length > 0) changed.push('fields');
    const statusChanged = input.status !== undefined && input.status !== cur.status;
    const project = deps.projects.mustGet(cur.projectId);
    if (statusChanged) {
      assertReviewGate(project, input.status, actor);
      assertCriteriaGate(project, input.status, actor, criteriaOf(db, id));
    }
    // Definition of done (`done`, and `in_review` with the review gate): undefined = leave dod_check as is.
    let dodValue: DodCheck | null | undefined;
    let dodAutoConfirmed: string[] = [];
    const confirmed = input.dodConfirmed === undefined ? undefined : [...new Set(input.dodConfirmed)];
    if (confirmed !== undefined && !isDodStatus(input.status ?? cur.status)) {
      throw new ConflictError(
        `dodConfirmed only applies when the task is or becomes done${project.reviewRequired ? ' or in_review' : ''}`,
      );
    }
    if (statusChanged) {
      // Approving a task in review without dodConfirmed keeps the confirmations recorded with in_review.
      const dod = isDodStatus(input.status!) ? project.definitionOfDone : [];
      dodValue = dodOnStatusChange(cur, input.status!, dod, confirmed, now());
      // Reported checks confirm the "typecheck + tests green" item on their own when both newest runs passed.
      if (dodValue && isDodStatus(input.status!)) {
        const auto = autoConfirmableDodIds(
          db,
          id,
          dodValue.items.filter((i) => !i.confirmed),
        );
        if (auto.length > 0) {
          dodValue = {
            ...dodValue,
            items: dodValue.items.map((i) => (auto.includes(i.id) ? { ...i, confirmed: true } : i)),
          };
          dodAutoConfirmed = auto;
        }
      }
    } else if (confirmed !== undefined) {
      // Already done / in review: replace the confirmed set (validated against the snapshot), or take the snapshot now.
      const stored = cur.dodCheck;
      if (stored) {
        const next = dodCheckOf(stored.items, confirmed, now());
        if (next.items.some((item, i) => item.confirmed !== stored.items[i].confirmed)) dodValue = next;
      } else {
        const dod = project.definitionOfDone;
        assertKnownDodIds(confirmed, dod);
        if (dod.length > 0) dodValue = dodCheckOf(dod, confirmed, now());
      }
      if (dodValue !== undefined) changed.push('dodCheck');
    }
    // Summary: null clears (task.updated {changed: ['summary']}); an object writes a new handoff unless
    // it equals the stored one (task.handoff).
    let summaryValue: string | null | undefined;
    let handoff: NormalisedSummary | undefined;
    if (input.summary === null) {
      if (rawSummaryOf(db, id) !== null) {
        summaryValue = null;
        changed.push('summary');
      }
    } else if (input.summary !== undefined) {
      const next = normaliseSummary(input.summary);
      const stored = parseSummary(rawSummaryOf(db, id));
      if (!stored || !sameHandoff(stored, next)) {
        handoff = next;
        const agentId = actor?.agentId ?? null;
        const stamped: TaskSummary = {
          ...next,
          agentId,
          agentName: agentId ? (deps.agents.get(agentId)?.name ?? null) : null,
          ...humanUserColumns(agentId),
          createdAt: now(),
        };
        summaryValue = JSON.stringify(stamped);
      }
    }
    // Links: files/commits REPLACE the lists; a new handoff's files are merged into the files (up to the cap).
    const prevLinks: Links = { files: cur.files, commits: cur.commits };
    let nextLinks = prevLinks;
    const replacing = input.files !== undefined || input.commits !== undefined;
    if (replacing || (handoff && handoff.files.length > 0)) {
      const root = rootPathOf(db, cur.projectId);
      const replaced = normalizeLinks({ files: input.files, commits: input.commits }, root);
      nextLinks = { files: replaced.files ?? prevLinks.files, commits: replaced.commits ?? prevLinks.commits };
      if (handoff && handoff.files.length > 0) {
        const limit = Math.max(nextLinks.files.length, LINK_LIMITS.filesPerEntity);
        nextLinks = { ...nextLinks, files: mergeFiles(nextLinks.files, handoff.files, root).next.slice(0, limit) };
      }
    }
    // PRs: `prs` REPLACES the task's list (normalised, de-duplicated); the diff joins the same `links.changed`.
    // A removed PR gets `removed_at` in task_pr_sources (the key sync never relinks it); a re-added one becomes manual.
    const nextPrs = input.prs !== undefined ? mergePrs([], input.prs).next : cur.prs;
    const prsAdded = nextPrs.filter((u) => !cur.prs.includes(u));
    const prsRemoved = cur.prs.filter((u) => !nextPrs.includes(u));
    const prsChanged = prsAdded.length > 0 || prsRemoved.length > 0;
    const fileDiff = diffLinks(prevLinks, nextLinks);
    const linkDiff = {
      added: { ...fileDiff.added, ...(prsAdded.length > 0 ? { prs: prsAdded } : {}) },
      removed: { ...fileDiff.removed, ...(prsRemoved.length > 0 ? { prs: prsRemoved } : {}) },
    };
    const fileLinksChanged = !isEmptyLinks(fileDiff.added) || !isEmptyLinks(fileDiff.removed);
    const linksChanged = fileLinksChanged || prsChanged;

    // Archiving: archived => done. Evaluated against the resulting status (status is applied first).
    const nextStatus = statusChanged ? input.status! : cur.status;
    if (input.archived === true && nextStatus !== 'done') {
      throw new ConflictError(`Only done tasks can be archived (status: ${nextStatus})`);
    }
    let archive:
      | {
          archivedAt: string | null;
          activity: { type: 'task.archived' | 'task.unarchived'; payload: Record<string, unknown> };
        }
      | undefined;
    if (cur.archivedAt !== null && nextStatus !== 'done') {
      archive = { archivedAt: null, activity: { type: 'task.unarchived', payload: { reason: 'reopened' } } };
    } else if (cur.archivedAt !== null && input.archived === false) {
      archive = { archivedAt: null, activity: { type: 'task.unarchived', payload: { reason: 'manual' } } };
    } else if (cur.archivedAt === null && input.archived === true) {
      archive = { archivedAt: now(), activity: { type: 'task.archived', payload: { auto: false } } };
    }

    if (changed.length === 0 && !statusChanged && !handoff && !linksChanged && !archive) return false;
    if (statusChanged && input.status === 'in_progress') assertReady(db, cur, actor);
    // Notes history: keep the text being replaced or cleared (no-op when it was empty).
    const notesVersionId =
      patch.notes !== undefined ? deps.noteVersions.snapshot({ taskId: id }, cur.notes, actor) : null;

    db.update(tasks)
      .set({
        ...patch,
        ...(statusChanged ? { status: input.status } : {}),
        ...(summaryValue !== undefined ? { summary: summaryValue } : {}),
        ...(fileLinksChanged ? nextLinks : {}),
        ...(prsChanged ? { prs: nextPrs } : {}),
        ...(dodValue !== undefined ? { dodCheck: dodValue } : {}),
        ...(archive ? { archivedAt: archive.archivedAt } : {}),
        updatedAt: now(),
      })
      .where(eq(tasks.id, id))
      .run();
    if (prsChanged) notePrChanges(id, prsAdded, prsRemoved, now());
    if (labelDiff) {
      if (labelDiff.remove.length > 0) {
        db.delete(taskLabels)
          .where(
            and(
              eq(taskLabels.taskId, id),
              inArray(
                taskLabels.labelId,
                labelDiff.remove.map((l) => l.id),
              ),
            ),
          )
          .run();
      }
      const ts = now();
      for (const l of labelDiff.add) db.insert(taskLabels).values({ taskId: id, labelId: l.id, createdAt: ts }).run();
    }
    if (fieldChanges.length > 0) applyFieldChanges(db, id, fieldChanges, now());
    const base = { projectId: cur.projectId, taskId: id, agentId: actor?.agentId };
    if (statusChanged) {
      deps.activity.record({
        ...base,
        type: 'task.status_changed',
        payload: {
          from: cur.status,
          to: input.status,
          ...dodSummary(dodValue),
          ...(dodAutoConfirmed.length > 0 ? { dodAutoConfirmed } : {}),
          ...statusExtra,
        },
      });
    }
    if (linksChanged) {
      deps.activity.record({
        ...base,
        type: 'links.changed',
        // Undo data: the replaced lists (`prs` only when the PRs changed).
        payload: { subtaskId: null, ...linkDiff, before: { ...prevLinks, ...(prsChanged ? { prs: cur.prs } : {}) } },
      });
    }
    if (handoff) deps.activity.record({ ...base, type: 'task.handoff', payload: { ...handoff } });
    if (changed.length > 0) {
      const labelsPayload = labelDiff
        ? { labels: { added: labelDiff.add.map((l) => l.name), removed: labelDiff.remove.map((l) => l.name) } }
        : {};
      // Time travel undoes the row with the replaced values (`undoData`; the label set as `before.labels`, ids).
      const undo = undoData(cur, Object.keys(patch), notesVersionId);
      if (labelDiff)
        undo.before = { ...(undo.before as Record<string, unknown> | undefined), labels: labelDiff.before };
      // Field values: display diff by name (option names) and the replaced stored values by field id (`before.fields`).
      const fieldsPayload = fieldChanges.length > 0 ? { fields: fieldDiffPayload(fieldChanges) } : {};
      if (fieldChanges.length > 0) {
        undo.before = {
          ...(undo.before as Record<string, unknown> | undefined),
          fields: Object.fromEntries(fieldChanges.map((c) => [c.field.id, c.from])),
        };
      }
      // A milestone move also records the old and new id (`milestoneId {from, to}`), which the forecast reads.
      const milestonePayload =
        patch.milestoneId !== undefined ? { milestoneId: { from: cur.milestoneId, to: patch.milestoneId } } : {};
      // Same for a sprint move (`sprintId {from, to}`; null = backlog). Time travel does not track it (CONTRACT "Time travel").
      const sprintPayload =
        patch.sprintId !== undefined ? { sprintId: { from: cur.sprintId, to: patch.sprintId } } : {};
      // A parent change records the old and new parent (`parentId {from, to}`); time travel ignores it.
      const parentPayload =
        patch.parentId !== undefined ? { parentId: { from: cur.parentId, to: patch.parentId } } : {};
      // Same for the own app type (`appTypeId {from, to}`); time travel ignores it.
      const appTypePayload =
        patch.appTypeId !== undefined ? { appTypeId: { from: cur.appTypeId ?? null, to: patch.appTypeId } } : {};
      deps.activity.record({
        ...base,
        type: 'task.updated',
        payload: {
          changed,
          ...labelsPayload,
          ...fieldsPayload,
          ...milestonePayload,
          ...sprintPayload,
          ...parentPayload,
          ...appTypePayload,
          ...undo,
        },
      });
    }
    if (archive) deps.activity.record({ ...base, ...archive.activity });
    emitTask(cur.projectId, id, nextStatus, cur.status);
    // The parent shows the child's status / title in its progress and children list; a move changes both parents.
    if (statusChanged || patch.title !== undefined || patch.parentId !== undefined)
      emitParent(cur.projectId, cur.parentId);
    if (patch.parentId) emitParent(cur.projectId, patch.parentId);
    // An epic's descendants inherit its app type on read (CONTRACT "App types"): every card may change.
    if (
      patch.appTypeId !== undefined &&
      db.select({ id: tasks.id }).from(tasks).where(eq(tasks.parentId, id)).limit(1).get()
    ) {
      ctx.emit({ type: 'task.changed', projectId: cur.projectId });
    }
    // The project-wide decision log shows linked task titles (`taskTitle`); it refetches on decision.changed only.
    if (
      patch.title !== undefined &&
      db.select({ id: decisions.id }).from(decisions).where(eq(decisions.taskId, id)).limit(1).get()
    ) {
      ctx.emit({ type: 'decision.changed', projectId: cur.projectId });
    }
    // Agent cleanup (CONTRACT "Agent cleanup"), last: the assignee's last open task is done -> remove it; the assignee
    // got an open task (assigned, or reopened from done / sent back from review) -> restore it.
    const assignedAgentId = patch.assignedAgentId !== undefined ? patch.assignedAgentId : cur.assignedAgentId;
    if (statusChanged && input.status === 'done') {
      deps.questions.cancelOpenForTask(cur, actor, 'task_done');
      deps.counters.releaseForTask(cur, 'task_done', actor);
      deps.pathReservations.clearForTask(cur, 'task_done', actor);
      deps.agents.removeAfterTaskDone({ id, projectId: cur.projectId, assignedAgentId });
    } else if (
      assignedAgentId &&
      nextStatus !== 'done' &&
      nextStatus !== 'in_review' &&
      (patch.assignedAgentId || (statusChanged && (cur.status === 'done' || cur.status === 'in_review')))
    ) {
      deps.agents.restoreIfWorking(assignedAgentId);
    }
    // Crossing the done boundary changes the readiness of the tasks waiting on this one.
    if (statusChanged && (cur.status === 'done' || input.status === 'done')) emitDependents(cur);
    return true;
  };

  /**
   * Descendants of `id` (children, grandchildren, ...; BFS over `parent_id`, nearest first, board order per level)
   * matching `where` (a condition on `tasks`); the walk only goes through matching rows.
   */
  const descendantsOf = (id: string, where: SQL): TaskRow[] => {
    const out: TaskRow[] = [];
    const seen = new Set([id]);
    let frontier = [id];
    while (frontier.length > 0) {
      const next = db
        .select()
        .from(tasks)
        .where(and(inArray(tasks.parentId, frontier), where))
        .orderBy(asc(tasks.position), asc(tasks.createdAt), asc(tasks.id))
        .all()
        .filter((t) => !seen.has(t.id));
      for (const t of next) seen.add(t.id);
      out.push(...next);
      frontier = next.map((t) => t.id);
    }
    return out;
  };

  /**
   * The body of `delete` (doc there); must run inside `ctx.mutate`. Trashes `cur` and its live descendants with one
   * `deletedAt` stamp; returns the trashed ids (`cur` first).
   */
  const applyDelete = (cur: TaskRow, actor: Actor): string[] => {
    const ts = now();
    const rows = [cur, ...descendantsOf(cur.id, liveTask)];
    db.update(tasks)
      .set({ deletedAt: ts, updatedAt: ts })
      .where(
        inArray(
          tasks.id,
          rows.map((r) => r.id),
        ),
      )
      .run();
    for (const row of rows) {
      deps.activity.record({
        projectId: row.projectId,
        taskId: row.id,
        agentId: actor?.agentId,
        type: 'task.deleted',
        payload: { title: row.title, ...(row.id !== cur.id ? { cascadeFrom: cur.id } : {}) },
      });
      emitTask(row.projectId, row.id, row.status);
      deps.questions.emitOpenForTask(row);
      deps.counters.releaseForTask(row, 'task_deleted', actor);
      deps.pathReservations.clearForTask(row, 'task_deleted', actor);
      emitDependents(row);
    }
    emitParent(cur.projectId, cur.parentId);
    return rows.map((r) => r.id);
  };

  /**
   * The live tasks `ids` (deduplicated, input order) of `projectId`, for a bulk operation: an unknown / deleted id is
   * a NotFoundError, a task of another project a ConflictError.
   */
  const bulkTargets = (projectId: string, ids: string[]): TaskRow[] =>
    [...new Set(ids)].map((id) => {
      const t = mustGetTask(id);
      if (t.projectId !== projectId) throw new ConflictError(`Task #${id} belongs to another project`);
      return t;
    });

  /** The project's highest task position (0 when it has none; deleted and archived tasks count). */
  const maxPosition = (projectId: string): number =>
    db
      .select({ m: max(tasks.position) })
      .from(tasks)
      .where(eq(tasks.projectId, projectId))
      .get()?.m ?? 0;

  /**
   * The next task number of the project (CONTRACT "Task keys"): bumps `projects.next_task_number` and returns the
   * number it held. A counter behind the numbers in use (a task an older server inserted, numbered by the boot heal
   * meanwhile) is lifted first, so a number is never handed out twice. Must run inside `ctx.mutate`.
   */
  const nextTaskNumber = (projectId: string): number => {
    const inUse =
      db
        .select({ m: max(tasks.number) })
        .from(tasks)
        .where(and(eq(tasks.projectId, projectId), isNotNull(tasks.number)))
        .get()?.m ?? 0;
    const row = db
      .update(projects)
      .set({ nextTaskNumber: sql`max(${projects.nextTaskNumber}, ${inUse + 1}) + 1` })
      .where(eq(projects.id, projectId))
      .returning({ next: projects.nextTaskNumber })
      .get();
    return (row?.next ?? inUse + 2) - 1;
  };

  /**
   * Inserts one task at `position` with its subtasks (explicit ones first, then the template's steps) and records
   * `task.created` + one `subtask.created` per subtask; must run inside `ctx.mutate`. `subtask.created` rows never
   * emit (the `task.created` event refreshes the same views); `emit: false` (bulk create) silences `task.created`
   * too. Dependencies, the readiness gate, the parent rules (`assertParent`) and `task.changed` are the caller's job.
   * The template also fills the description, priority and estimate the input leaves out and appends its acceptance
   * criteria (`mergeCriteria`). An unknown template / milestone, too many labels / criteria and the criteria gate
   * (`opts.criteriaGate`) throw before anything is written.
   */
  const insertTask = (
    project: {
      id: string;
      key?: string | null;
      definitionOfDone: DodItem[];
      reviewRequired: boolean;
      requireCriteria: boolean;
    },
    input: CreateTaskInput,
    actorId: string | undefined,
    position: number,
    opts: {
      externalRef?: string;
      schedule?: { id: string; name: string; run: 'auto' | 'manual' };
      emit: boolean;
      /** The original's id when the task is a clone (`clonedFrom` in `task.created`); its field values are copied. */
      clonedFrom?: string;
      /** Import-only data (`createMany` internal). */
      extras?: ImportExtras;
      /** Enforce the project's required custom fields (REST / MCP creates; schedules, imports and clones are exempt). */
      requireFields?: boolean;
      /** Prefix of the required-fields error (names the item of a bulk create). */
      requiredPrefix?: string;
      /** Run the acceptance-criteria gate on the merged criteria (explicit + template's) for this actor. */
      criteriaGate?: { actor: Actor | undefined };
    },
  ): { task: TaskRow; subtaskIds: string[] } => {
    // Custom field values (by id / by name); a clone copies the original's rows instead.
    const resolvedFields = opts.clonedFrom ? undefined : resolveFieldInput(deps.fields, project.id, input);
    if (opts.requireFields) assertRequiredFields(deps.fields.liveOf(project.id), resolvedFields, opts.requiredPrefix);
    // Read in this IMMEDIATE transaction: an unknown name throws before anything is written.
    const fromTemplate = input.template ? deps.templates.forTask(project.id, input.template) : null;
    if (input.templateParams && Object.keys(input.templateParams).length > 0 && !fromTemplate) {
      throw new InvalidInputError('templateParams needs template');
    }
    // The template's texts with its `{{param}}`s substituted (a required param without value -> InvalidInputError).
    const template = fromTemplate
      ? {
          ...fromTemplate.template,
          ...applyTemplateParams(fromTemplate.template, input.templateParams),
        }
      : null;
    const milestoneId = resolveMilestoneId(project.id, input) ?? null;
    const sprintId = resolveSprintId(project.id, input) ?? null;
    // The explicit app type wins over the template's (CONTRACT "App types").
    const appTypeId = deps.appTypes.resolveRef(project.id, input) ?? fromTemplate?.appTypeId ?? null;
    // Explicit labels, then the template's (union, deduplicated; labels deleted since were already skipped).
    const explicitLabels = resolveLabels(project.id, input) ?? [];
    const templateLabels = fromTemplate ? deps.labels.resolveIds(project.id, fromTemplate.labelIds) : [];
    const taskLabelList = [
      ...explicitLabels,
      ...templateLabels.filter((l) => !explicitLabels.some((e) => e.id === l.id)),
    ];
    assertLabelCount(taskLabelList.length);
    // Acceptance criteria, all unticked (CONTRACT "Acceptance criteria"). The single merge point: explicit texts
    // first, then the template's (deduplicated against them, capped); checked here, before anything is written.
    const criteriaTexts = mergeCriteria(input.criteria ?? [], template?.criteria ?? []);
    if (opts.criteriaGate) {
      assertCriteriaGate(
        project,
        input.status,
        opts.criteriaGate.actor,
        criteriaTexts.map((text) => ({ text, done: false })),
      );
    }
    const ts = now();
    // A task created as done (or in review) gets a DoD snapshot like one set to it later (nothing confirmed yet).
    const dod = input.status && isDodStatus(input.status) ? project.definitionOfDone : [];
    const extras = opts.extras;
    const root = extras ? rootPathOf(db, project.id) : [];
    const author = extras ? authorOf(db, actorId ? { agentId: actorId } : undefined) : null;
    const status = input.status ?? 'todo';
    const number = nextTaskNumber(project.id);
    // Preserved history of an imported task (`ImportExtras.createdAt` / `completedAt`); otherwise the insert time.
    const createdAt = extras?.createdAt ?? ts;
    const completedAt = extras?.completedAt !== undefined && status === 'done' ? extras.completedAt : null;
    const task = db
      .insert(tasks)
      .values({
        id: newId(),
        projectId: project.id,
        title: input.title,
        // The task's own description wins (an empty string counts as given); the template's only fills a gap.
        description: input.description ?? template?.taskDescription ?? null,
        status,
        assignedAgentId: input.agentId ?? extras?.agentId ?? null,
        notes: extras?.notes || null,
        position,
        createdAt,
        updatedAt: completedAt ?? createdAt,
        dodCheck: dod.length > 0 ? dodCheckOf(dod, [], ts) : null,
        externalRef: opts.externalRef ?? null,
        milestoneId,
        sprintId,
        priority: input.priority ?? template?.priority ?? DEFAULT_PRIORITY,
        estimate: input.estimate ?? template?.estimate ?? null,
        number,
        parentId: input.parentId ?? null,
        dueDate: input.dueDate ?? null,
        budgetUsd: input.budgetUsd ?? null,
        appTypeId,
        ...(extras ? importedTaskColumns(extras, status, root, author!, ts) : {}),
      })
      .returning()
      .get();
    for (const l of taskLabelList)
      db.insert(taskLabels).values({ taskId: task.id, labelId: l.id, createdAt: ts }).run();
    let fieldsSet: Record<string, FieldValue> = {};
    if (opts.clonedFrom || (resolvedFields && resolvedFields.size > 0)) {
      if (opts.clonedFrom) copyFieldValues(db, opts.clonedFrom, task.id, ts);
      else
        applyFieldChanges(
          db,
          task.id,
          [...resolvedFields!.values()].map(({ field, value }) => ({ field, from: null, to: value })),
          ts,
        );
      fieldsSet = namedFieldValues(
        deps.fields.liveOf(project.id),
        fieldValuesByTask(db, eq(tasks.id, task.id), 'all').get(task.id),
      );
    }
    // Explicit subtasks first, then the template's steps with their estimate and model (a snapshot: later template
    // edits never touch the task), then one `Verify: <text>` subtask per verification item, always last.
    const steps = [
      ...(input.subtasks ?? []).map(subtaskSpecOf),
      ...(template?.steps ?? []).map(({ title, estimate, model }) => ({ title, estimate, model })),
      ...(template?.verifySteps ?? []).map((title) => ({ title, estimate: null, model: null })),
    ];
    // Acceptance criteria rows: the merged texts (explicit + template's, `mergeCriteria`, all unticked), then an
    // imported task's criteria with their tick state.
    const criteriaItems = [...criteriaTexts.map((text) => ({ text, done: false })), ...(extras?.criteria ?? [])];
    const base = { projectId: task.projectId, taskId: task.id, agentId: actorId };
    deps.activity.record(
      {
        ...base,
        type: 'task.created',
        ...(extras?.createdAt !== undefined ? { createdAt } : {}),
        payload: {
          title: task.title,
          ...(project.key ? { key: formatTaskKey(project.key, number) } : {}),
          subtaskCount: steps.length,
          ...(criteriaItems.length > 0 ? { criteriaCount: criteriaItems.length } : {}),
          // A preserved completion: created as todo, done at `completedAt` (the row below).
          status: completedAt !== null ? 'todo' : task.status,
          priority: task.priority,
          ...(task.estimate !== null ? { estimate: task.estimate } : {}),
          ...(task.parentId !== null ? { parentId: task.parentId } : {}),
          ...(task.dueDate !== null ? { dueDate: task.dueDate } : {}),
          ...(template ? { template: template.name } : {}),
          ...(milestoneId ? { milestone: deps.milestones.mustGet(milestoneId).name } : {}),
          ...(sprintId
            ? { sprint: db.select({ name: sprints.name }).from(sprints).where(eq(sprints.id, sprintId)).get()!.name }
            : {}),
          ...(taskLabelList.length > 0 ? { labels: taskLabelList.map((l) => l.name) } : {}),
          ...(appTypeId ? { appType: deps.appTypes.mustGet(appTypeId).name } : {}),
          ...(Object.keys(fieldsSet).length > 0 ? { fields: fieldsSet } : {}),
          ...(opts.externalRef ? { externalRef: opts.externalRef } : {}),
          ...(opts.clonedFrom ? { clonedFrom: opts.clonedFrom } : {}),
          ...(opts.schedule
            ? { scheduleId: opts.schedule.id, schedule: opts.schedule.name, scheduleRun: opts.schedule.run }
            : {}),
          ...(extras ? { imported: extras.imported } : {}),
        },
      },
      { emit: opts.emit },
    );
    if (completedAt !== null) {
      deps.activity.record(
        {
          ...base,
          type: 'task.status_changed',
          createdAt: completedAt,
          payload: { from: 'todo', to: 'done', imported: true },
        },
        { emit: opts.emit },
      );
    }
    const subtaskIds = steps.map(({ title, estimate, model }, i) => {
      const x = extras?.subtasks?.[i];
      const sub = db
        .insert(subtasks)
        .values({
          id: newId(),
          taskId: task.id,
          title,
          status: x?.status ?? 'todo',
          notes: x?.notes || null,
          position: i + 1,
          createdAt,
          updatedAt: createdAt,
          estimate,
          model,
          ...(x?.files?.length
            ? { files: mergeFiles([], x.files, root).next.slice(0, LINK_LIMITS.filesPerEntity) }
            : {}),
          ...(x?.commits?.length
            ? { commits: mergeCommits([], x.commits).next.slice(0, LINK_LIMITS.commitsPerEntity) }
            : {}),
        })
        .returning()
        .get();
      deps.activity.record(
        {
          ...base,
          subtaskId: sub.id,
          type: 'subtask.created',
          ...(extras?.createdAt !== undefined ? { createdAt } : {}),
          payload: {
            title,
            status: sub.status,
            ...(estimate !== null ? { estimate } : {}),
            ...(model !== null ? { model } : {}),
          },
        },
        { emit: false },
      );
      return sub.id;
    });
    criteriaItems.forEach(({ text, done }, i) => {
      db.insert(taskCriteria)
        .values({ id: newId(), taskId: task.id, text, done, position: i + 1, createdAt: ts, updatedAt: ts })
        .run();
    });
    if (extras) insertImportedRows(task, subtaskIds, extras, author!, ts, base, opts.emit);
    return { task, subtaskIds };
  };

  /** Note entries, documents and the `task.archived` row of an imported task (`ImportExtras`); inside `insertTask`. */
  const insertImportedRows = (
    task: TaskRow,
    subtaskIds: string[],
    extras: ImportExtras,
    author: ReturnType<typeof authorOf>,
    ts: string,
    base: { projectId: string; taskId: string; agentId: string | undefined },
    emit: boolean,
  ): void => {
    for (const e of extras.noteEntries ?? []) {
      const subtaskId = e.subtaskIndex !== undefined ? (subtaskIds[e.subtaskIndex] ?? null) : null;
      db.insert(noteEntries)
        .values({
          id: newId(),
          taskId: task.id,
          subtaskId,
          body: e.body,
          ...(e.author !== null ? { agentId: null, agentName: e.author, userId: null, userName: null } : author),
          createdAt: ts,
        })
        .run();
    }
    for (const d of extras.documents ?? []) {
      db.insert(taskDocuments)
        .values({
          id: newId(),
          projectId: task.projectId,
          taskId: task.id,
          subtaskId: null,
          name: d.name,
          content: d.content,
          size: utf8Bytes(d.content),
          version: 1,
          ...author,
          createdAt: ts,
          updatedAt: ts,
        })
        .run();
    }
    if (task.archivedAt !== null)
      deps.activity.record({ ...base, type: 'task.archived', payload: { auto: false } }, { emit });
  };

  return {
    /**
     * Tasks matching `filter` (CONTRACT "Task list filters"); throws NotFoundError for an unknown project.
     * `deleted: true` lists only deleted tasks, newest deleted first.
     */
    list<V extends TaskListView | undefined = undefined>(
      projectId: string,
      filter: TaskFilter = {},
      view?: V,
    ): TaskListItemOf<V>[] {
      deps.projects.mustGet(projectId);
      const where = taskFilterWhere(projectId, withParentRef(filter), fieldDefsFor(projectId, filter));
      return queryTaskList(db, where, filter.deleted ? 'deleted' : 'board', view);
    },

    /**
     * One page of the tasks matching `query` (CONTRACT "Pagination"): the list filters plus `orphaned` / `needsInput`
     * (in SQL, so pages are never thinned), `sort` (board order, priority first, due date first or a custom field's
     * value first; the trash ignores it), keyset `cursor` (InvalidInputError when malformed or from another sort / field),
     * `total` of all matches. A field sort must name a live sortable field of the project (InvalidInputError otherwise).
     */
    page<V extends TaskListView | undefined = undefined>(
      projectId: string,
      query: TaskPageQuery & { view?: V },
    ): TaskPageOf<V> {
      deps.projects.mustGet(projectId);
      const { limit, cursor, orphaned, needsInput, sort, view, ...filter } = query;
      const sortFieldId = filter.deleted ? null : fieldRefId(sort);
      const field = sortFieldId === null ? undefined : sortFieldOf(projectId, sortFieldId);
      const order = filter.deleted
        ? 'deleted'
        : field
          ? 'field'
          : sort === 'priority'
            ? 'priority'
            : sort === 'due'
              ? 'due'
              : 'board';
      const where = and(
        taskFilterWhere(projectId, withParentRef(filter), fieldDefsFor(projectId, filter)),
        orphaned ? orphanedTask : undefined,
        needsInput ? needsInputTask : undefined,
      )!;
      return queryTaskPage(db, where, {
        order,
        limit,
        field,
        cursor: cursor === undefined ? undefined : decodeTaskCursor(cursor, order, field),
        view: view as V | undefined,
      });
    },

    /** Ids, titles, statuses and counts of the project's live tasks (archived ones with `includeArchived`). */
    index(projectId: string, includeArchived = false): TaskIndex {
      deps.projects.mustGet(projectId);
      return taskIndexOf(db, projectId, includeArchived);
    },

    /**
     * The task's activity (its subtasks' included), newest first, older than `before` when given. NotFoundError for an
     * unknown task, and for a deleted one unless `includeDeleted`.
     */
    activity(id: string, query: TaskActivityQuery): Activity[] {
      if (query.includeDeleted) {
        if (!db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, id)).get()) throw new NotFoundError('Task', id);
      } else {
        mustGetTask(id);
      }
      return deps.activity.listForTask(id, query.limit, query.before);
    },

    /**
     * The task's handoff history from its `task.handoff` rows, with the `task.claimed` / `task.released` rows in
     * between, both oldest first (CONTRACT "Handoff summary", History). 404 for an unknown or deleted task.
     */
    handoffHistory(id: string): TaskHandoffHistory {
      mustGetTask(id);
      const rows = db
        .select()
        .from(activity)
        .where(and(eq(activity.taskId, id), inArray(activity.type, ['task.handoff', 'task.claimed', 'task.released'])))
        .orderBy(asc(activity.createdAt), asc(sql`${activity}.rowid`))
        .all();
      const handoffs: TaskHandoff[] = [];
      const events: TaskHandoffEvent[] = [];
      for (const r of rows) {
        if (r.type === 'task.handoff') {
          const p = r.payload;
          const retro = p.retro ? RetroSchema.safeParse(p.retro) : null;
          handoffs.push({
            id: r.id,
            agentId: r.agentId,
            agentName: r.agentName,
            userName: r.userName,
            createdAt: r.createdAt,
            changed: typeof p.changed === 'string' ? p.changed : '',
            files: Array.isArray(p.files) ? p.files.filter((f): f is string => typeof f === 'string') : [],
            remaining: typeof p.remaining === 'string' ? p.remaining : '',
            ...(retro?.success ? { retro: retro.data } : {}),
          });
        } else {
          events.push({
            id: r.id,
            type: r.type === 'task.claimed' ? 'claimed' : 'released',
            agentId: r.agentId,
            agentName: r.agentName,
            createdAt: r.createdAt,
          });
        }
      }
      return { handoffs, events };
    },

    get,

    resolveRef,

    findRef,

    addLinksTx,

    /**
     * The task's live direct children that are not done (board order), for the "done with open children" warning
     * (CONTRACT "Parent tasks (epics)"). Read-only; no status rule. Empty for an unknown task.
     */
    openChildren(taskId: string): TaskRef[] {
      return db
        .select({ id: tasks.id, title: tasks.title, status: tasks.status })
        .from(tasks)
        .where(and(eq(tasks.parentId, taskId), liveTask, ne(tasks.status, 'done')))
        .orderBy(asc(tasks.position), asc(tasks.createdAt), asc(tasks.id))
        .all();
    },

    /** Like `get`, but a missing task is a NotFoundError (with the restore hint when it is deleted). */
    mustGet: mustGetDetail,

    /** The project's trash: deleted tasks and deleted subtasks of live tasks, newest deleted first. */
    trash(projectId: string): Trash {
      deps.projects.mustGet(projectId);
      return { tasks: deletedTasksInProject(db, projectId), subtasks: deletedSubtasksInProject(db, projectId) };
    },

    /** Badge counts of the project (trash, archived, live tasks per status) without loading the rows. */
    counts(projectId: string): ProjectCounts {
      deps.projects.mustGet(projectId);
      return projectCounts(db, projectId);
    },

    /**
     * Open tasks (todo / in_progress / blocked) across all projects, newest `updatedAt` first, at most `limit`.
     * Read-only: no activity, no events, no agent touch (MCP resource list).
     */
    listOpenRefs(limit: number): OpenTaskRef[] {
      return db
        .select({
          id: tasks.id,
          title: tasks.title,
          status: tasks.status,
          projectId: tasks.projectId,
          projectName: projects.name,
        })
        .from(tasks)
        .innerJoin(projects, eq(tasks.projectId, projects.id))
        .where(and(inArray(tasks.status, [...OPEN_STATUSES]), liveTask))
        .orderBy(desc(tasks.updatedAt), asc(tasks.id))
        .limit(limit)
        .all();
    },

    /**
     * `opts.externalRef` is internal (GitHub import; REST / MCP never pass it): stored on the row and added to
     * the `task.created` payload. Callers must have checked it is not linked yet (unique per project). `opts.schedule`
     * is internal too (recurring tasks): its id, name and trigger go into the `task.created`
     * payload as `scheduleId` / `schedule` / `scheduleRun` (`auto` = the scheduler, `manual` = "run now").
     */
    create(
      rawInput: CreateTaskInput,
      actor?: Actor,
      opts: {
        externalRef?: string;
        schedule?: { id: string; name: string; run: 'auto' | 'manual' };
        skipReviewGate?: boolean;
        /** Skip the required custom fields check (schedule runs and GitHub imports skip it anyway). */
        skipRequiredFields?: boolean;
      } = {},
    ): TaskDetail {
      // `parentId` may be a task key (`AWM-12`, CONTRACT "Task keys").
      const input = rawInput.parentId ? { ...rawInput, parentId: resolveRef(rawInput.parentId) } : rawInput;
      const actorId = actor?.agentId ?? input.agentId;
      const id = ctx.mutate(() => {
        const project = deps.projects.mustGet(input.projectId);
        if (input.agentId) deps.agents.assertAgentActive(input.agentId);
        if (!opts.skipReviewGate) assertReviewGate(project, input.status, actor);
        if (input.parentId !== undefined) assertParent({ id: null, projectId: project.id }, input.parentId);
        // Required custom fields bind people and agents; system creates (schedule runs, GitHub import) are exempt.
        const requireFields = !(opts.schedule || opts.externalRef || opts.skipRequiredFields);
        const { task } = insertTask(project, input, actorId, maxPosition(project.id) + 1, {
          externalRef: opts.externalRef,
          schedule: opts.schedule,
          emit: true,
          requireFields,
          criteriaGate: { actor },
        });
        const creator = actorId ? { agentId: actorId } : undefined;
        if (input.blockedBy && input.blockedBy.length > 0) setDependencies(task, input.blockedBy, creator);
        if (task.status === 'in_progress') assertReady(db, task, creator, CREATE_NOT_READY_HINT);
        if (input.agentId) deps.agents.restoreIfWorking(input.agentId); // CONTRACT "Agent cleanup"
        emitTask(task.projectId, task.id, task.status);
        emitParent(task.projectId, task.parentId);
        return task.id;
      });
      if (actorId) deps.agents.touch(actorId);
      return mustGetDetail(id);
    },

    /**
     * Creates `input.tasks` in ONE transaction (all or nothing; CONTRACT "Bulk create") at consecutive positions after
     * the project's last task, in input order, each like `create` (template, milestone, status, subtasks, agentId).
     * `blockedBy` entries are item `key`s (of earlier or later items) or existing task ids; they are set once every
     * task of the batch exists, with the usual dependency rules (unknown -> NotFoundError; self, other project, cycle
     * -> ConflictError). `parentId` (a key, an existing task id or task key) is set the same way after every insert, with the
     * parent rules of `create` (a cyclic batch -> ConflictError); these items' `task.created` rows carry no `parentId`.
     * Records the same activity rows as `create` but emits only one `task.changed {projectId}` + one
     * `activity.added {projectId}`. Returns lean refs in input order.
     * `internal` (the importer only; never reachable from REST / MCP): `skipReviewGate`, index-aligned `extras`
     * (`ImportExtras`, written with each task) and a cap of IMPORT_MAX_TASKS instead of MAX_BULK_TASKS.
     */
    createMany(input: CreateTasksInput, actor?: Actor, internal?: CreateManyInternal): CreateTasksResult {
      const actorId = actor?.agentId ?? input.agentId;
      // REST / MCP validate MAX_BULK_TASKS at the boundary; the importer (internal) may pass up to IMPORT_MAX_TASKS.
      const cap = internal ? IMPORT_MAX_TASKS : MAX_BULK_TASKS;
      if (input.tasks.length > cap) throw new InvalidInputError(`Too many tasks (max ${cap})`);
      const keys = input.tasks.flatMap((t) => (t.key === undefined ? [] : [t.key]));
      if (new Set(keys).size !== keys.length) throw new ConflictError('Task keys must be unique within the batch');
      const created = ctx.mutate(() => {
        const project = deps.projects.mustGet(input.projectId);
        if (input.agentId) deps.agents.assertAgentActive(input.agentId);
        if (!internal?.skipReviewGate) {
          for (const item of input.tasks) {
            assertReviewGate(project, item.status, actor);
          }
        }
        let position = maxPosition(project.id);
        const keyToId = new Map<string, string>();
        const rows = input.tasks.map(({ key, blockedBy: _refs, parentId: _parent, ...item }, i) => {
          const row = insertTask(
            project,
            { ...item, projectId: project.id, agentId: input.agentId },
            actorId,
            ++position,
            internal
              ? {
                  emit: false,
                  extras: internal.extras?.[i],
                  ...(internal.skipReviewGate ? {} : { criteriaGate: { actor } }),
                }
              : {
                  emit: false,
                  requireFields: true,
                  requiredPrefix: `tasks[${i}] "${item.title}": `,
                  criteriaGate: { actor },
                },
          );
          if (key !== undefined) keyToId.set(key, row.task.id);
          return { key, ...row };
        });
        // After every insert, so a key may name a later item; a key wins over an equal task id.
        const creator = actorId ? { agentId: actorId } : undefined;
        // One edge map for the whole batch: the cycle check would otherwise read every edge of the project per task.
        const edges = input.tasks.some((t) => t.blockedBy?.length) ? projectEdges(project.id) : undefined;
        rows.forEach(({ task }, i) => {
          const refs = input.tasks[i].blockedBy;
          if (refs && refs.length > 0) {
            setDependencies(
              task,
              refs.map((ref) => keyToId.get(ref) ?? ref),
              creator,
              { emit: false, edges },
            );
          }
        });
        // Parents likewise (a key or an existing task id), one link at a time: the last link of a chain sees it whole.
        rows.forEach(({ task }, i) => {
          const ref = input.tasks[i].parentId;
          if (ref === undefined) return;
          const parentId = keyToId.get(ref) ?? resolveRef(ref);
          assertParent(task, parentId);
          db.update(tasks).set({ parentId }).where(eq(tasks.id, task.id)).run();
        });
        // Only items created as in_progress are gated: a todo (or blocked) item may wait on any task (planning).
        for (const { task } of rows) {
          if (task.status === 'in_progress') assertReady(db, task, creator, CREATE_NOT_READY_HINT);
        }
        if (input.agentId) deps.agents.restoreIfWorking(input.agentId); // CONTRACT "Agent cleanup"
        ctx.emit({ type: 'task.changed', projectId: project.id });
        ctx.emit({ type: 'activity.added', projectId: project.id });
        return rows;
      });
      if (actorId) deps.agents.touch(actorId);
      const fresh = new Map(
        queryTasks(
          db,
          inArray(
            tasks.id,
            created.map((r) => r.task.id),
          ),
        ).map((t) => [t.id, t]),
      );
      return {
        tasks: created.map(({ key, task, subtaskIds }) => {
          const t = fresh.get(task.id);
          return {
            ...(key !== undefined ? { key } : {}),
            id: task.id,
            taskKey: t?.key ?? null,
            title: task.title,
            status: t?.status ?? task.status,
            position: t?.position ?? task.position,
            blockedBy: t?.blockedBy ?? [],
            isReady: t?.isReady ?? true,
            subtaskIds,
          };
        }),
      };
    },

    /** Latest handoffs of the project, newest first (`GET /api/projects/:id/handoffs`). NotFoundError for an unknown project. */
    recentHandoffs(projectId: string, limit: number): HandoffBrief[] {
      deps.projects.mustGet(projectId);
      return recentHandoffs(db, projectId, limit);
    },

    /** Handoffs of the task's prerequisites (blockedBy) that have one, for `claim_task`. */
    dependencyHandoffs(taskId: string, limit: number = CLAIM_DEPENDENCY_HANDOFF_LIMIT): HandoffBrief[] {
      return dependencyHandoffs(db, taskId, limit);
    },

    /**
     * Records `task.status_changed` for a status change and `task.updated {changed}` for other fields.
     * `blockedBy` replaces the prerequisites (`task.dependencies_changed`). An agent actor cannot move a
     * not-ready task to `in_progress` (ConflictError); the UI can. Moving to `done` cancels the task's open
     * questions (`question.cancelled {reason: 'task_done'}`) in the same transaction, and may remove the assignee from
     * the agent lists (`agent.removed {reason: 'task_done'}`, CONTRACT "Agent cleanup"); the actor is touched first.
     * `summary` (any status) stores the handoff with author + time and records `task.handoff {changed, files,
     * remaining}` after `task.status_changed`; an identical summary is a no-op; `null` clears it
     * (`task.updated {changed: ['summary']}`). Status changes never touch the summary.
     * Definition of done (CONTRACT "Definition of done"): becoming `done` snapshots the project's DoD into
     * `dodCheck` with the `dodConfirmed` ids ticked (`task.status_changed` gets `dod {confirmed, total}`); on a
     * task that is already done `dodConfirmed` replaces the confirmed set (`task.updated [dodCheck]`); leaving
     * `done` clears it. Unknown ids, or `dodConfirmed` on a task that is not (becoming) done -> ConflictError.
     * Unconfirmed items never block.
     * Archiving (CONTRACT "Archiving"), applied after the status: `archived: true` needs the resulting status to be
     * `done` (ConflictError otherwise, nothing written) and records `task.archived {auto: false}`; `archived: false`
     * records `task.unarchived {reason: 'manual'}`; leaving `done` on an archived task unarchives it
     * (`task.unarchived {reason: 'reopened'}`). A value equal to the current state is a no-op. Both bump `updatedAt`.
     * Labels (CONTRACT "Labels"): `labels` (names) or `labelIds` replace the set (`[]` clears); a change adds
     * `'labels'` to `task.updated` `changed` with `labels {added, removed}` (names); an unknown label is a
     * NotFoundError, another project's a ConflictError (nothing written).
     * Custom fields (CONTRACT "Custom fields"): `fieldValues` (ids) / `fields` (names, option names) MERGE; a change
     * adds `'fields'` to `changed` with `fields {<name>: {from, to}}` (display form) and `before.fields {<fieldId>:
     * value | null}`; clearing a required field's value is a ConflictError.
     */
    update(id: string, input: UpdateTaskInput, actor?: Actor): TaskDetail {
      // Touch first: becoming done may remove the actor (CONTRACT "Agent cleanup"), which a later touch would undo.
      touch(actor);
      ctx.mutate(() => applyUpdate(id, input, actor));
      return mustGetDetail(id);
    },

    /**
     * MCP `update_task`: like `update`, but `summary.changed` / `remaining` may exceed SUMMARY_TEXT_MAX. A field over
     * the limit is cut (pointer line to the document) and the full handoff is attached as task document
     * `handoff-<UTC date>.md`, in the same transaction as the update, so a rejected update attaches nothing.
     */
    updateWithHandoffOverflow(
      id: string,
      input: UpdateTaskMcpInput,
      actor?: Actor,
    ): { detail: TaskDetail; summaryOverflow?: SummaryOverflow } {
      const full = input.summary;
      if (!full || (full.changed.length <= SUMMARY_TEXT_MAX && full.remaining.length <= SUMMARY_TEXT_MAX)) {
        touch(actor);
        ctx.mutate(() => applyUpdate(id, input as UpdateTaskInput, actor));
        return { detail: mustGetDetail(id) };
      }
      const date = now().slice(0, 10);
      const name = `handoff-${date}.md`;
      touch(actor);
      const summaryOverflow = ctx.mutate((): SummaryOverflow => {
        applyUpdate(
          id,
          {
            ...input,
            summary: {
              ...full,
              changed: cutSummaryText(full.changed, name),
              remaining: cutSummaryText(full.remaining, name),
            },
          },
          actor,
        );
        const doc = deps.documents.attach(id, { name, content: handoffDocument(date, full) }, actor);
        return { documentId: doc.id, name: doc.name };
      });
      return { detail: mustGetDetail(id), summaryOverflow };
    },

    /**
     * Sets (or with null / '' / [] clears) one custom field value on one task, by field name (any case) and option
     * names (MCP `set_field`): exactly `update(taskId, {fields: {[fieldName]: value}})`, same rules, activity and errors.
     */
    setFieldValue(taskId: string, fieldName: string, value: unknown, actor?: Actor): TaskDetail {
      touch(actor);
      ctx.mutate(() => applyUpdate(taskId, { fields: { [fieldName]: value } }, actor));
      return mustGetDetail(taskId);
    },

    /**
     * Moves the task in the project-wide order and optionally into another status (CONTRACT "Reordering"), in one
     * IMMEDIATE transaction. The task goes in front of `beforeId`; with `status`, `beforeId` must have that status.
     * A null/omitted or stale `beforeId` (unknown, the task itself, another project, another status) appends at the
     * end: after the last task of the target status when `status` is given (end of the list when there is none),
     * else at the end of the project. Every task of the project, archived ones included, is renumbered 1..N in
     * `position, createdAt, id` order (only changed rows are written; siblings keep their `updatedAt` and get no
     * activity). A status change goes through `update` (readiness, DoD snapshot, question cancel, unarchive on
     * reopen) and logs one `task.status_changed` with `position {from, to}` folded in when the order changed; a
     * same-status move logs `task.updated {changed: ['position'], from, to}` (1-based). Nothing changed -> no writes.
     */
    move(id: string, input: MoveTaskInput, actor?: Actor): TaskDetail {
      touch(actor); // first, like `update`
      ctx.mutate(() => {
        const cur = mustGetTask(id);
        const target = input.status ?? cur.status;
        const rows = db
          .select({ id: tasks.id, status: tasks.status, position: tasks.position })
          .from(tasks)
          .where(eq(tasks.projectId, cur.projectId))
          .orderBy(asc(tasks.position), asc(tasks.createdAt), asc(tasks.id))
          .all();
        const plan = planMove(rows, id, (rest) => {
          if (input.status === undefined) return beforeIndex(rest, input.beforeId);
          const at = beforeIndex(rest, input.beforeId, (r) => r.status === target);
          if (at < rest.length) return at;
          for (let i = rest.length - 1; i >= 0; i--) if (rest[i].status === target) return i + 1;
          return rest.length;
        })!;
        const statusChanged = target !== cur.status;
        const orderChanged = plan.to !== plan.from;
        if (!statusChanged && !orderChanged) return;

        // Old positions of every renumbered row (siblings included): time travel undoes the move with them.
        const positions = renumber(plan.next, (rowId, position) => {
          db.update(tasks).set({ position }).where(eq(tasks.id, rowId)).run();
        });
        const position = { from: plan.from + 1, to: plan.to + 1 };
        if (statusChanged) {
          // `positions` even when the order did not change: closing gaps (purge, legacy data) renumbers siblings too.
          const renumbered = Object.keys(positions).length > 0 ? { positions } : {};
          applyUpdate(id, { status: target }, actor, { ...(orderChanged ? { position } : {}), ...renumbered });
          return;
        }
        db.update(tasks).set({ updatedAt: now() }).where(eq(tasks.id, id)).run();
        deps.activity.record({
          projectId: cur.projectId,
          taskId: id,
          agentId: actor?.agentId,
          type: 'task.updated',
          payload: { changed: ['position'], ...position, positions },
        });
        emitTask(cur.projectId, id, cur.status);
      });
      return mustGetDetail(id);
    },

    /**
     * Atomically takes a todo/in_progress task for `agentId` (CONTRACT "Claiming"): allowed when it is
     * unassigned, already yours, or held by a stale agent; sets the assignee and `in_progress`.
     * A repeat claim that changes nothing records no activity and emits no events.
     */
    claim(id: string, agentId: string): TaskDetail {
      return this.claimWithWarnings(id, agentId).task;
    },

    /**
     * `claim` plus the file-overlap warnings of ALL the task's files (AWM-578, `warnFileOverlaps`): notes and
     * `task.overlap_warned` are written in the claim's transaction, once per (task pair, file); a repeat claim that
     * changes nothing writes nothing but still returns the current overlaps.
     */
    /** Current file-overlap warnings of the task (read-only; nothing is written). */
    overlapWarnings(task: { id: string; projectId: string }): OverlapWarning[] {
      return currentOverlapWarnings(db, task);
    },

    claimWithWarnings(id: string, agentId: string): { task: TaskDetail; warnings: OverlapWarning[] } {
      const warnings = ctx.mutate((): OverlapWarning[] => {
        const cur = mustGetTask(id);
        deps.agents.assertInProject(agentId, cur.projectId);
        if (cur.status === 'done') throw new ConflictError('Task is done');
        deps.agents.assertAgentActive(agentId); // CONTRACT "Agent pause and stop"
        if (cur.status === 'blocked') throw new ConflictError('Task is blocked; set it to todo or in_progress first');
        if (cur.status === 'in_review') {
          throw new ConflictError('Task is in review: it waits for a human to approve it or send it back');
        }
        assertReady(db, cur, { agentId });
        const holder = liveOtherHolder(cur, agentId, Date.now());
        if (holder) throw new ConflictError(`Task is held by ${holder.name} (last seen ${holder.lastSeenAt})`);

        const assigneeChanged = cur.assignedAgentId !== agentId;
        const statusChanged = cur.status !== 'in_progress';
        const actor = { agentId };
        if (!assigneeChanged && !statusChanged) return warnFileOverlaps(ctx, deps, { task: cur, actor, write: false });
        db.update(tasks)
          .set({ assignedAgentId: agentId, status: 'in_progress', updatedAt: now() })
          .where(eq(tasks.id, id))
          .run();
        const base = { projectId: cur.projectId, taskId: id, agentId };
        if (assigneeChanged) {
          // Reaching here with another assignee means liveOtherHolder found it stale.
          const previousAgentId = cur.assignedAgentId;
          deps.activity.record({
            ...base,
            type: 'task.claimed',
            payload: { previousAgentId, stale: previousAgentId !== null },
          });
        }
        if (statusChanged) {
          deps.activity.record({
            ...base,
            type: 'task.status_changed',
            payload: { from: cur.status, to: 'in_progress' },
          });
        }
        deps.agents.restoreIfWorking(agentId); // CONTRACT "Agent cleanup"
        emitTask(cur.projectId, id, 'in_progress', cur.status);
        return warnFileOverlaps(ctx, deps, { task: { ...cur, status: 'in_progress' }, actor });
      });
      deps.agents.touch(agentId);
      return { task: mustGetDetail(id), warnings };
    },

    /**
     * The WIP warning for `agentId` (CONTRACT "Priority and WIP limit"): text when the project's `wipLimit` is > 0 and
     * the agent holds more live in_progress tasks than that, else undefined. Read-only (no activity, no event); the
     * claim REST route / MCP tool call it after the claim committed, so it never changes the claim.
     */
    wipWarning(agentId: string): string | undefined {
      const agent = deps.agents.mustGet(agentId);
      const limit = deps.projects.mustGet(agent.projectId).wipLimit;
      if (limit <= 0) return undefined;
      const held = inProgressOf(db, agentId);
      if (held.length <= limit) return undefined;
      const clip = (title: string) => (title.length > WIP_TITLE_MAX ? `${title.slice(0, WIP_TITLE_MAX - 1)}…` : title);
      const listed = held.slice(0, WIP_LIST_MAX).map((t) => `#${t.id} '${clip(t.title)}'`);
      const list = listed.join(', ') + (held.length > WIP_LIST_MAX ? ', …' : '');
      return `WIP limit exceeded: you now have ${held.length} tasks in progress (limit ${limit}): ${list}. Finish or release_task one before taking more.`;
    },

    /**
     * MCP `update_task` with `taskIds` (CONTRACT "Bulk edits over MCP"): `updateWithHandoffOverflow` on every id, in
     * input order (duplicates dropped), in ONE IMMEDIATE transaction: all or nothing. An error names the failing task
     * (`<id>: <message>`, same error class). Returns one result per task.
     */
    updateManyWithHandoffOverflow(
      ids: string[],
      input: UpdateTaskMcpInput,
      actor?: Actor,
    ): Array<{ detail: TaskDetail; summaryOverflow?: SummaryOverflow }> {
      return ctx.mutate(() => eachTask(ids, (id) => this.updateWithHandoffOverflow(id, input, actor)));
    },

    /** `release` on every id (`release_task` with `taskIds`), in ONE transaction like `updateManyWithHandoffOverflow`. */
    releaseMany(ids: string[], agentId: string, note?: string): Array<{ taskId: string; status: Status }> {
      return ctx.mutate(() => eachTask(ids, (id) => this.release(id, agentId, note)));
    },

    /**
     * Gives your task back: unassigns it and moves `in_progress` back to `todo` (`blocked`/`todo` stay).
     * With `note`, writes it as a note entry (`note.added {entryId}`). Subtasks are left untouched.
     */
    release(id: string, agentId: string, note?: string): { taskId: string; status: Status } {
      const status = ctx.mutate(() => {
        const cur = mustGetTask(id);
        deps.agents.mustGet(agentId);
        if (cur.status === 'done') throw new ConflictError('Task is done');
        if (cur.assignedAgentId !== agentId) throw new ConflictError('Task is not assigned to you');
        const to: Status = cur.status === 'in_progress' ? 'todo' : cur.status;
        db.update(tasks).set({ assignedAgentId: null, status: to, updatedAt: now() }).where(eq(tasks.id, id)).run();
        const base = { projectId: cur.projectId, taskId: id, agentId };
        deps.activity.record({ ...base, type: 'task.released', payload: { statusFrom: cur.status, statusTo: to } });
        if (to !== cur.status) {
          deps.activity.record({ ...base, type: 'task.status_changed', payload: { from: cur.status, to } });
        }
        if (note) {
          const entry = deps.noteEntries.add(id, { text: note }, { agentId });
          deps.activity.record({
            ...base,
            type: 'note.added',
            payload: { text: note, subtaskId: null, entryId: entry.id },
          });
        }
        deps.pathReservations.clearForTask(cur, 'task_released', { agentId });
        emitTask(cur.projectId, id, to, cur.status);
        return to;
      });
      deps.agents.touch(agentId);
      return { taskId: id, status };
    },

    /**
     * Sends a task in review back (CONTRACT "Review gate"), human only (an agent actor -> ConflictError), in one
     * IMMEDIATE transaction: `in_review` -> `in_progress` through `update` (the DoD check is cleared), the comment as a
     * note entry (`note.added`) and as a task comment (`comment.added`, the task's Comments thread), a direct message
     * from the human to the assignee (`message.posted`; none when the task is unassigned) and
     * `task.returned {comment, toAgentId, entryId, commentId, messageId}`. The assignee is kept.
     */
    returnFromReview(id: string, input: ReturnTaskInput, actor?: Actor): TaskDetail {
      ctx.mutate(() => {
        if (isAgentActor(actor)) throw new ConflictError('Only a human can send a task back from review');
        const cur = mustGetTask(id);
        if (cur.status !== 'in_review') throw new ConflictError(`Task is not in review (status: ${cur.status})`);
        applyUpdate(id, { status: 'in_progress' }, actor);
        const base = { projectId: cur.projectId, taskId: id, agentId: actor?.agentId };
        const text = `**Sent back from review:** ${input.comment}`;
        const entry = deps.noteEntries.add(id, { text }, actor);
        deps.activity.record({ ...base, type: 'note.added', payload: { text, subtaskId: null, entryId: entry.id } });
        const { comment } = deps.comments.add(id, { body: text }, actor);
        const toAgentId = cur.assignedAgentId;
        const message = toAgentId
          ? deps.messages.post({ projectId: cur.projectId, text: returnMessageText(cur, input.comment), toAgentId })
          : null;
        deps.activity.record({
          ...base,
          type: 'task.returned',
          payload: {
            comment: input.comment,
            toAgentId,
            entryId: entry.id,
            commentId: comment.id,
            messageId: message?.id ?? null,
          },
        });
        emitTask(cur.projectId, id, 'in_progress');
      });
      return mustGetDetail(id);
    },

    /**
     * Archives done tasks untouched for `olderThanDays` days (CONTRACT "Archiving"): `status = 'done' AND archived_at
     * IS NULL AND updated_at <= now - N days`, optionally in one project. One IMMEDIATE transaction per chunk of
     * ARCHIVE_CHUNK rows (the conditions are re-checked inside it, so a concurrent reopen wins); sets
     * `archivedAt = updatedAt = now` and records one `task.archived {auto, olderThanDays}` per task, but emits only one
     * `task.changed {projectId}` + one `activity.added {projectId}` per affected project and chunk.
     */
    archiveDone(opts: ArchiveDoneOptions, actor?: Actor): { archived: number } {
      if (opts.projectId) deps.projects.mustGet(opts.projectId);
      const cutoff = new Date(Date.now() - opts.olderThanDays * DAY_MS).toISOString();
      const eligible = and(
        opts.projectId ? eq(tasks.projectId, opts.projectId) : undefined,
        eq(tasks.status, 'done'),
        isNull(tasks.archivedAt),
        liveTask,
        lte(tasks.updatedAt, cutoff),
      );
      const payload = { auto: opts.auto === true, olderThanDays: opts.olderThanDays };
      let archived = 0;
      for (;;) {
        const n = ctx.mutate(() => {
          const rows = db
            .select({ id: tasks.id, projectId: tasks.projectId })
            .from(tasks)
            .where(eligible)
            .orderBy(asc(tasks.updatedAt))
            .limit(ARCHIVE_CHUNK)
            .all();
          if (rows.length === 0) return 0;
          const ts = now();
          db.update(tasks)
            .set({ archivedAt: ts, updatedAt: ts })
            .where(
              and(
                inArray(
                  tasks.id,
                  rows.map((r) => r.id),
                ),
                eligible,
              ),
            )
            .run();
          const projectIds = new Set<string>();
          for (const r of rows) {
            projectIds.add(r.projectId);
            deps.activity.record(
              { projectId: r.projectId, taskId: r.id, agentId: actor?.agentId, type: 'task.archived', payload },
              { emit: false },
            );
          }
          for (const projectId of projectIds) {
            ctx.emit({ type: 'task.changed', projectId });
            ctx.emit({ type: 'activity.added', projectId });
          }
          return rows.length;
        });
        archived += n;
        if (n < ARCHIVE_CHUNK) break;
      }
      touch(actor);
      return { archived };
    },

    /**
     * Moves the task to the trash (CONTRACT "Soft delete"): sets `deletedAt` (and `updatedAt`); status, assignee,
     * notes, position, subtasks, questions, links, dependency edges and `parentId` are kept untouched. The task then
     * answers NotFound everywhere except `get(id, {includeDeleted})`, the trash and `restore`. Tasks waiting on it stop
     * counting it as a prerequisite (`task.changed` for each, no activity). Open questions emit `question.changed`
     * so waiters wake (and get NotFound). Already deleted / missing -> NotFoundError.
     * Cascade (CONTRACT "Parent tasks (epics)"): every live descendant (children, grandchildren, ...) goes to the
     * trash too, with the SAME `deletedAt` stamp and its own `task.deleted {title, cascadeFrom: <id>}` row (and the
     * same events). The task's parent gets `task.changed`. Purging relies on the FK: children of a purged parent
     * (restored on their own) get `parent_id` NULL.
     */
    delete(id: string, actor?: Actor): void {
      ctx.mutate(() => applyDelete(mustGetTask(id), actor));
      touch(actor);
    },

    /**
     * Applies `input.patch` to every task in `input.ids` of the project in ONE transaction (CONTRACT "Bulk update"):
     * each task goes through the same path as `update` (its own `task.status_changed` / `task.updated` / `task.archived`
     * rows, readiness, review gate, DoD snapshot, agent cleanup), so any failure (unknown or deleted id -> NotFoundError;
     * another project, archiving a task that is not done, label cap -> ConflictError) writes nothing. Labels are added /
     * removed per task; custom field values MERGE into each task (clearing a required value -> ConflictError). Returns
     * the ids of the tasks that changed.
     */
    bulkUpdate(projectId: string, input: BulkUpdateTasksInput, actor?: Actor): BulkTasksResult {
      touch(actor);
      const { addLabelIds, removeLabelIds, ...rest } = input.patch;
      const changed = ctx.mutate(() => {
        deps.projects.mustGet(projectId);
        const targets = bulkTargets(projectId, input.ids);
        // Resolved once: an unknown / foreign label fails before any task is written.
        const add = addLabelIds ? deps.labels.resolveIds(projectId, addLabelIds).map((l) => l.id) : [];
        const remove = new Set(removeLabelIds ?? []);
        return targets.flatMap((t) => {
          const patch: UpdateTaskInput = { ...rest };
          if (add.length > 0 || remove.size > 0) {
            const current = labelsOfTask(t.id).map((l) => l.id);
            patch.labelIds = [...new Set([...current, ...add])].filter((id) => !remove.has(id));
          }
          return applyUpdate(t.id, patch, actor) ? [t.id] : [];
        });
      });
      return { changed };
    },

    /**
     * Moves the tasks in `ids` into sprint `sprintId` (`null` = the backlog) through the `update` path: one
     * `task.updated {changed: ['sprintId'], sprintId: {from, to}, before.sprintId}` and one `task.changed` per moved
     * task. Tasks already there are skipped. Only the target is guarded (another project's sprint / a completed one
     * -> ConflictError, unknown -> NotFoundError); moving tasks OUT of a completed sprint is allowed. Runs in its own
     * `ctx.mutate`, which nests (a savepoint) when called inside another service's `ctx.mutate`, e.g. by
     * `sprints.complete`; events are then published when the outermost transaction commits. Unknown / deleted task id
     * -> NotFoundError (nothing written). No agent heartbeat (the caller's). Returns the ids of the moved tasks.
     */
    moveTasks(ids: string[], sprintId: string | null, actor?: Actor): string[] {
      return ctx.mutate(() =>
        ids.flatMap((id) => {
          const cur = mustGetTask(id);
          if (cur.sprintId === sprintId) return [];
          return applyUpdate(id, { sprintId }, actor) ? [id] : [];
        }),
      );
    },

    /**
     * Moves every task in `ids` of the project to the trash in ONE transaction (CONTRACT "Bulk update"), each like
     * `delete` (`task.deleted`, descendants cascade); an unknown / already deleted id -> NotFoundError, another
     * project's -> ConflictError (nothing written). A target already trashed by an earlier target's cascade (a
     * descendant of it) is skipped, not a NotFoundError. Returns every target id.
     */
    bulkDelete(projectId: string, input: BulkDeleteTasksInput, actor?: Actor): BulkTasksResult {
      const changed = ctx.mutate(() => {
        deps.projects.mustGet(projectId);
        const targets = bulkTargets(projectId, input.ids);
        const trashed = new Set<string>();
        for (const t of targets) {
          if (trashed.has(t.id)) continue;
          for (const id of applyDelete(t, actor)) trashed.add(id);
        }
        return targets.map((t) => t.id);
      });
      touch(actor);
      return { changed };
    },

    /**
     * Copies the task as a new `todo` task at the end of the project (CONTRACT "Cloning"): title (`input.title`, default
     * `Copy: <title>`), description, priority, estimate, labels, the own app type, milestone (`input.milestone` / `milestoneId` override
     * it; null = none), prerequisites, every custom field value (archived fields included; required fields are not
     * checked), the parent (`parentId`: the copy is a sibling; children are not cloned) and the
     * live subtasks (title, estimate, model; all `todo`) and the acceptance criteria (texts, all unticked). Not copied: status,
     * assignee, sprint (the copy starts in the backlog), notes, note entries, documents, links, PRs, questions, handoff, DoD check, due date (a copied date
     * would usually be stale). Records `task.created`
     * with `clonedFrom` plus the usual `subtask.created` rows. Unknown / deleted task -> NotFoundError.
     */
    clone(id: string, input: CloneTaskInput = {}, actor?: Actor): TaskDetail {
      touch(actor);
      const newId = ctx.mutate(() => {
        const cur = mustGetTask(id);
        const project = deps.projects.mustGet(cur.projectId);
        const override = resolveMilestoneId(cur.projectId, input);
        const milestoneId = override === undefined ? cur.milestoneId : override;
        const steps = subtasksOf(db, id).map((s) => ({
          title: s.title,
          ...(s.estimate !== null ? { estimate: s.estimate } : {}),
          ...(s.model !== null ? { model: s.model } : {}),
        }));
        const { task } = insertTask(
          project,
          {
            projectId: cur.projectId,
            title: input.title ?? `${CLONE_TITLE_PREFIX}${cur.title}`.slice(0, 300),
            ...(cur.description !== null ? { description: cur.description } : {}),
            status: 'todo',
            subtasks: steps,
            criteria: criteriaOf(db, id).map((c) => c.text),
            ...(milestoneId ? { milestoneId } : {}),
            priority: cur.priority,
            ...(cur.estimate !== null ? { estimate: cur.estimate } : {}),
            labelIds: labelsOfTask(id).map((l) => l.id),
            ...(cur.appTypeId ? { appTypeId: cur.appTypeId } : {}),
            // A sibling of the original (same parent; the original's children are not cloned).
            ...(cur.parentId !== null ? { parentId: cur.parentId } : {}),
          },
          actor?.agentId,
          maxPosition(cur.projectId) + 1,
          { emit: true, clonedFrom: id },
        );
        const prereqs = prerequisiteIds(id);
        if (prereqs.length > 0) setDependencies(task, prereqs, actor, { emit: false });
        emitTask(task.projectId, task.id, task.status);
        emitParent(task.projectId, task.parentId);
        return task.id;
      });
      return mustGetDetail(newId);
    },

    /**
     * Brings a deleted task back exactly as it was (status, assignee, notes, position, parent, subtasks except the
     * ones deleted on their own). Missing (never existed / purged) -> NotFoundError; live -> ConflictError.
     * Records `task.restored {title}`. The descendants trashed in the same cascade (same `deletedAt` stamp, walked
     * through such rows only) come back too, each with `task.restored {title, cascadeFrom: <id>}`; a descendant
     * trashed on its own before stays in the trash (and so does its subtree). A task restored while its parent is in
     * the trash shows no parent (effective `parentId` null) until the parent comes back. The parent gets `task.changed`.
     */
    restore(id: string, actor?: Actor): TaskDetail {
      ctx.mutate(() => {
        const cur = db.select().from(tasks).where(eq(tasks.id, id)).get();
        if (!cur) throw new NotFoundError('Task', id);
        if (!cur.deletedAt) throw new ConflictError('Task is not deleted');
        const rows = [cur, ...descendantsOf(id, eq(tasks.deletedAt, cur.deletedAt))];
        db.update(tasks)
          .set({ deletedAt: null, updatedAt: now() })
          .where(
            inArray(
              tasks.id,
              rows.map((r) => r.id),
            ),
          )
          .run();
        for (const row of rows) {
          deps.activity.record({
            projectId: row.projectId,
            taskId: row.id,
            agentId: actor?.agentId,
            type: 'task.restored',
            payload: { title: row.title, ...(row.id !== id ? { cascadeFrom: id } : {}) },
          });
          emitTask(row.projectId, row.id, row.status);
          deps.questions.emitOpenForTask(row);
          emitDependents(row);
        }
        emitParent(cur.projectId, cur.parentId);
      });
      touch(actor);
      return mustGetDetail(id);
    },

    /**
     * Appends files/commits (normalised, de-duplicated, SHA prefix rule) to the task, or to its subtask
     * `subtaskId`, and PR URLs to the task (task-level only; CONTRACT "Links"). Over the per-entity cap -> ConflictError (nothing written). Adding only
     * duplicates records no activity and emits no events. Never changes a status. `opts.at` (ISO) dates the
     * activity row (a replayed hook write, CONTRACT "Original timestamp (hook outbox)"); the task's `updatedAt` stays
     * now, a subtask's becomes `at` (never earlier than before, see `subtaskStamp`). `opts.prSource` (the PR key sync)
     * records how its single PR got linked (`task_pr_sources` + `pr.linked`); a PR linked without it is `manual` and
     * clears an earlier unlink (`removed_at`).
     */
    addLinks(id: string, input: AddLinksInput, actor?: Actor, opts: AddLinksOptions = {}): LinksResult {
      const result = ctx.mutate(() => addLinksTx(id, input, actor, opts));
      touch(actor);
      return result;
    },

    /**
     * Writes one note entry on the task, or on its subtask `subtaskId` (a live subtask of the task, else NotFoundError),
     * bumps `updatedAt` (and the subtask's), records `note.added {text, subtaskId, entryId}` and emits `task.changed`
     * (+ `subtask.changed`). The `notes` scratchpad is not touched (CONTRACT "Note entries"). `opts.at` (ISO) dates
     * the entry and the activity row (a replayed hook write); the task's `updatedAt` stays now, the subtask's becomes
     * `at` (never earlier than before, see `subtaskStamp`).
     */
    addNote(id: string, input: AddNoteInput, actor?: Actor, opts: { at?: string } = {}): TaskDetail {
      addNoteEntry(id, input, actor, opts);
      return mustGetDetail(id);
    },

    /** `addNote` without the task detail: returns the entry that was written (the MCP `add_note` ack). */
    addNoteEntry,

    /** The task's budget status `{limit, spent, pct}` (CONTRACT "Budgets"); null without a budget or for an unknown task. */
    budgetOf: (id: string) => taskBudgetById(db, id),
  };
}
