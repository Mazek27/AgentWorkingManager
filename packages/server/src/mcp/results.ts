// Result shaping shared by the MCP tools and resources, so `get_task` and `awm://task/{taskId}` return the
// same JSON.
import type {
  Activity,
  Criterion,
  CustomField,
  DodItem,
  LinksResult,
  NoteEntry,
  OverlapWarning,
  Subtask,
  TaskDetail,
  TaskWithCounts,
} from '@awm/shared';
import { withoutUndoData } from '../services/activity.js';
import { namedFieldValues } from '../services/task-fields.js';

/** get_task / awm://task/{taskId} return at most this many activity entries (newest first). */
export const MCP_TASK_ACTIVITY_LIMIT = 20;
/** get_task returns at most this many questions (newest first, cancelled ones omitted). */
export const MCP_TASK_QUESTIONS_LIMIT = 10;
/** Full task results (get_task / claim_task `view: "full"`) embed at most this many reported checks, the newest. */
export const MCP_TASK_CHECKS_LIMIT = 5;
/** Full task results (get_task / claim_task `view: "full"`, awm://task/{taskId}) embed at most this many note entries, the newest; noteEntriesTotal counts all. */
export const MCP_TASK_NOTE_ENTRIES_LIMIT = 20;
/** Brief task results (the default of get_task / claim_task, update_task's `task`) embed at most this many note entries, the newest. */
export const MCP_BRIEF_NOTE_ENTRIES = 5;

/** Fields dropped from MCP results while null (REST always includes them). */
const NULLABLE_LEAN = [
  'deletedAt',
  'effort',
  'estimate',
  'model',
  'actualMinutes',
  'actualSource',
  'parentId',
  'dueDate',
  'budgetUsd',
  'sprintId',
  'gateCheck',
  'appTypeId',
  'appType',
] as const;

/**
 * Drops `deletedAt` while it is null (token economy: agents only ever see live rows, except in list_tasks
 * `deleted: true` and restore_task), and `effort`, `estimate`, `model`, `actualMinutes`, `actualSource`, `dueDate`
 * and `sprintId` / `appTypeId` / `appType` while null (no measurement, estimate, actual time, due date, sprint or app
 * type). REST always includes them.
 */
export function lean<T extends { deletedAt: string | null }>(row: T): T {
  const drop = NULLABLE_LEAN.filter((k) => k in row && (row as Record<string, unknown>)[k] === null);
  if (drop.length === 0) return row;
  const rest: Record<string, unknown> = { ...row };
  for (const k of drop) delete rest[k];
  return rest as T;
}

/** MCP task list items (list_tasks, awm://project/{projectId}/tasks) cut `description` to this many characters. */
export const MCP_LIST_DESCRIPTION_CHARS = 300;

/** Fields additionally dropped from MCP task list items while null. */
const LIST_NULLABLE_LEAN = ['dodCheck', 'externalRef', 'archivedAt'] as const;

/** An MCP task list item: see `listItem`. */
export type McpTaskListItem = Omit<TaskWithCounts, 'assignedAgent'> & {
  assignedAgent: { id: string; name: string } | null;
  descriptionTruncated?: true;
};

/**
 * A task list item for agents (token economy, CONTRACT "Task list items"): `lean`, minus `dodCheck`, `externalRef`
 * and `archivedAt` while null, `subtaskModels` while the task has no subtasks, `assignedAgent` as `{id, name}`
 * (staleness is in `orphaned`) and `description` cut to MCP_LIST_DESCRIPTION_CHARS with `descriptionTruncated: true`
 * (get_task has the full text).
 */
export function listItem(task: TaskWithCounts): McpTaskListItem {
  const row: Record<string, unknown> = { ...lean(task) };
  delete row.overlaps; // agents get overlap `warnings` from claim / link results
  delete row.fields; // custom field values: get_task only (CONTRACT "Custom fields")
  for (const k of LIST_NULLABLE_LEAN) if (row[k] === null) delete row[k];
  if (task.criteriaCounts.total === 0) delete row.criteriaCounts;
  if (task.childCounts.total === 0) delete row.childCounts;
  if (task.subtaskCounts.total === 0) delete row.subtaskModels;
  row.assignedAgent = task.assignedAgent && { id: task.assignedAgent.id, name: task.assignedAgent.name };
  if (task.description !== null && task.description.length > MCP_LIST_DESCRIPTION_CHARS) {
    row.description = task.description.slice(0, MCP_LIST_DESCRIPTION_CHARS);
    row.descriptionTruncated = true;
  }
  return row as McpTaskListItem;
}

/** A one-line MCP task list item (`list_tasks` with `compact: true`): see `compactListItem`. */
export interface McpCompactTaskItem {
  id: string;
  key?: string;
  title: string;
  status: string;
  priority: string;
  assignee?: string;
  isReady: boolean;
  blockedBy?: string[];
  subtasks?: { done: number; total: number };
  milestone?: string;
  /** The effective app type's name (own or inherited). */
  appType?: string;
  parentId?: string;
  orphaned?: true;
  openQuestions?: number;
}

/**
 * A one-line list item (CONTRACT "Task list items", `list_tasks` default): id, key, title, status, priority,
 * `assignee` (name), isReady, `blockedBy` as task keys (id when the key is unknown), `subtasks` {done, total},
 * `milestone` (name, else id) and, only when set, appType (the effective type's name), parentId, orphaned and openQuestions. No description; get_task has it.
 */
export function compactListItem(
  task: TaskWithCounts,
  ctx: { keyOf: (id: string) => string; milestoneName: (id: string) => string },
): McpCompactTaskItem {
  const item: McpCompactTaskItem = {
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    isReady: task.isReady,
  };
  if (task.key) item.key = task.key;
  if (task.assignedAgent) item.assignee = task.assignedAgent.name;
  if (task.blockedBy.length > 0) item.blockedBy = task.blockedBy.map(ctx.keyOf);
  if (task.subtaskCounts.total > 0) item.subtasks = { done: task.subtaskCounts.done, total: task.subtaskCounts.total };
  if (task.milestoneId) item.milestone = ctx.milestoneName(task.milestoneId);
  if (task.appType) item.appType = task.appType.name;
  if (task.parentId) item.parentId = task.parentId;
  if (task.orphaned) item.orphaned = true;
  if (task.openQuestions > 0) item.openQuestions = task.openQuestions;
  return item;
}

/** A criterion for agents: just `{id, text, done}` (token economy). */
export const leanCriterion = (
  c: Pick<Criterion, 'id' | 'text' | 'done'>,
): { id: string; text: string; done: boolean } => ({
  id: c.id,
  text: c.text,
  done: c.done,
});

const leanSubtasks = (subtasks: Subtask[]): Subtask[] => subtasks.map(lean);

/** The activity row without the time-travel undo data (`withoutUndoData`). */
function leanActivity(row: Activity): Activity {
  const payload = withoutUndoData(row.payload);
  return payload === row.payload ? row : { ...row, payload };
}

function withNamedFields<T extends { fields?: Record<string, unknown> }>(row: T, defs: readonly CustomField[]): T {
  const { fields, ...rest } = row;
  const named = namedFieldValues(defs, fields as Parameters<typeof namedFieldValues>[1]);
  return (Object.keys(named).length > 0 ? { ...rest, fields: named } : rest) as T;
}

// structuredContent must be a JSON object, so TaskDetail is returned as-is (it is one) with activity and
// questions trimmed (cancelled questions are noise for agents) and null `deletedAt` dropped.
// `fields` becomes `{<name>: value}` (option names; `defs` = the project's live fields), omitted when empty.
export const trim = (detail: TaskDetail, defs: readonly CustomField[]): TaskDetail => {
  const out = trimmed(detail, defs) as Partial<TaskDetail>;
  if (detail.childCounts.total === 0) delete out.childCounts;
  if (detail.subtaskCounts.total === 0) delete out.subtaskModels;
  if (detail.ancestors.length === 0) delete out.ancestors;
  if (detail.children.length === 0) delete out.children;
  if (detail.checks !== undefined) {
    if (detail.checks.length === 0) delete out.checks;
    else out.checks = detail.checks.slice(0, MCP_TASK_CHECKS_LIMIT);
  }
  return out as TaskDetail;
};
const trimmed = (detail: TaskDetail, defs: readonly CustomField[]): TaskDetail => ({
  ...withNamedFields(lean(detail), defs),
  subtasks: leanSubtasks(detail.subtasks),
  criteria: detail.criteria.map(leanCriterion) as TaskDetail['criteria'],
  activity: detail.activity.slice(0, MCP_TASK_ACTIVITY_LIMIT).map(leanActivity),
  questions: detail.questions.filter((q) => q.status !== 'cancelled').slice(0, MCP_TASK_QUESTIONS_LIMIT),
  noteEntries: detail.noteEntries.slice(-MCP_TASK_NOTE_ENTRIES_LIMIT),
});

/** The `get_task` result: the trimmed detail plus the project's current Definition of Done. */
export const taskResult = (
  detail: TaskDetail,
  definitionOfDone: DodItem[],
  defs: readonly CustomField[],
): TaskDetail & { definitionOfDone: DodItem[] } => ({
  ...trim(detail, defs),
  definitionOfDone,
});

/**
 * What the brief task view (CONTRACT "MCP task views and acks") does with each TaskDetail field: `keep`, `nonNull`
 * (kept only while not null) or `drop`.
 *
 * An allow-list on purpose: the brief is the default answer of get_task / claim_task / update_task and must stay
 * small, so a new TaskDetail field (often another list) must not grow it unnoticed. `satisfies` makes the map
 * exhaustive: a field added to TaskDetail fails the typecheck here until it is classified, so a new field is never
 * dropped silently either. Keys that are not TaskDetail fields are dropped.
 */
const BRIEF_FIELDS = {
  id: 'keep',
  key: 'keep',
  number: 'keep',
  projectId: 'keep',
  title: 'keep',
  description: 'keep',
  status: 'keep',
  priority: 'keep',
  assignedAgentId: 'keep',
  assignedAgent: 'keep', // cut to {id, name} below
  labels: 'keep',
  appType: 'nonNull', // effective type {id, name, color, inheritedFrom}
  appTypeId: 'drop', // the own type = appType with inheritedFrom null
  milestoneId: 'keep',
  sprintId: 'keep',
  parentId: 'keep',
  estimate: 'keep',
  dueDate: 'keep',
  isReady: 'keep',
  orphaned: 'keep',
  openQuestions: 'keep',
  blockedBy: 'keep',
  subtaskCounts: 'keep',
  subtaskModels: 'keep',
  criteriaCounts: 'keep',
  childCounts: 'keep',
  hasNotes: 'keep',
  hasHandoff: 'keep',
  prs: 'keep',
  prCount: 'keep',
  prState: 'keep',
  prChecks: 'keep',
  actualMinutes: 'keep',
  fields: 'keep',
  dodCheck: 'keep',
  gateCheck: 'nonNull',
  budgetUsd: 'nonNull',
  budget: 'nonNull', // {limit, spent, pct}; absent without a budget (CONTRACT "Budgets")
  summary: 'keep',
  createdAt: 'keep',
  updatedAt: 'keep',
  archivedAt: 'nonNull',
  externalRef: 'nonNull',
  deletedAt: 'nonNull',
  ancestors: 'keep',
  children: 'keep',
  subtasks: 'keep',
  criteria: 'keep',
  questions: 'keep',
  documents: 'keep',
  blockedByTasks: 'keep',
  blocks: 'keep',
  relations: 'keep',
  noteEntries: 'keep', // the newest MCP_BRIEF_NOTE_ENTRIES
  noteEntriesTotal: 'keep',
  commentsTotal: 'keep',
  autoResumeAttempts: 'keep',
  // Only in `view: "full"` (or awm://task/{taskId}): history, the scratchpad text, the link lists and the measurements.
  position: 'drop',
  overlaps: 'drop', // agents get the `warnings` of claim / link results; REST and `view: "full"` keep it
  notes: 'drop',
  activity: 'drop',
  files: 'drop',
  commits: 'drop',
  commitMeta: 'drop',
  prSources: 'drop',
  prStatuses: 'drop',
  comments: 'drop',
  effort: 'drop',
  actualSource: 'drop',
  subtaskActualMinutes: 'drop',
  checks: 'drop',
  handoffFeedback: 'drop', // a UI rating of the caller; agents never rate
} as const satisfies Record<keyof TaskDetail, 'keep' | 'nonNull' | 'drop'>;

type BriefFields = typeof BRIEF_FIELDS;
type FieldsAs<V> = { [K in keyof BriefFields]: BriefFields[K] extends V ? K : never }[keyof BriefFields];

/** The brief task view (`briefTask`): the kept fields, `nonNull` ones optional, `assignedAgent` as `{id, name}`. */
export type McpTaskBrief = Omit<Pick<TaskDetail, FieldsAs<'keep'>>, 'assignedAgent'> &
  Partial<Pick<TaskDetail, FieldsAs<'nonNull'>>> & {
    assignedAgent: { id: string; name: string } | null;
  };

/**
 * The brief task view (CONTRACT "MCP task views and acks") of a `trim`med detail: the fields BRIEF_FIELDS keeps,
 * `assignedAgent` as `{id, name}` (staleness is in `orphaned`) and only the newest MCP_BRIEF_NOTE_ENTRIES note
 * entries (`noteEntriesTotal` counts all). Fields `trim` already left out stay out.
 */
export function briefTask(trimmed: TaskDetail): McpTaskBrief {
  const src = trimmed as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    const rule = (BRIEF_FIELDS as Record<string, string>)[k];
    if (rule === 'keep' || (rule === 'nonNull' && v !== null && v !== undefined)) out[k] = v;
  }
  if (typeof out.hasNotes !== 'boolean') {
    out.hasNotes = typeof trimmed.notes === 'string' && trimmed.notes.trim() !== '';
  }
  out.assignedAgent = trimmed.assignedAgent && { id: trimmed.assignedAgent.id, name: trimmed.assignedAgent.name };
  if (Array.isArray(trimmed.noteEntries)) out.noteEntries = trimmed.noteEntries.slice(-MCP_BRIEF_NOTE_ENTRIES);
  return out as McpTaskBrief;
}

/** The brief `get_task` result: `briefTask` of `taskResult`, with the project's current Definition of Done. */
export const briefTaskResult = (
  detail: TaskDetail,
  definitionOfDone: DodItem[],
  defs: readonly CustomField[],
): McpTaskBrief & { definitionOfDone: DodItem[] } => ({
  ...briefTask(trim(detail, defs)),
  definitionOfDone,
});

/** The `add_note` result: which entry was written, not the task. */
export type NoteAck = { ok: true; taskId: string; noteEntryId: string; subtaskId?: string };

/** `add_note` ack: `{ok, taskId, noteEntryId, subtaskId?}` (`subtaskId` only for a subtask entry). */
export const noteAck = (entry: NoteEntry): NoteAck => ({
  ok: true,
  taskId: entry.taskId,
  noteEntryId: entry.id,
  ...(entry.subtaskId !== null ? { subtaskId: entry.subtaskId } : {}),
});

/** The `add_links` result: counts of what this call added and of the target's lists, not the lists. */
export type LinksAck = {
  ok: true;
  taskId: string;
  subtaskId?: string;
  added: { files: number; commits: number; prs?: number };
  total: { files: number; commits: number; prs: number };
  /** File overlaps with other open tasks (AWM-578); only when there are any. */
  warnings?: OverlapWarning[];
};

/**
 * `add_links` ack: `added` counts this call's new links (`prs` only when it added any), `total` the target's lists
 * after it (`prs` is task-level, also for a subtask target).
 */
export const linksAck = (r: LinksResult): LinksAck => ({
  ok: true,
  taskId: r.taskId,
  ...(r.subtaskId !== null ? { subtaskId: r.subtaskId } : {}),
  added: {
    files: r.added.files.length,
    commits: r.added.commits.length,
    ...(r.added.prs ? { prs: r.added.prs.length } : {}),
  },
  total: { files: r.files.length, commits: r.commits.length, prs: r.prs.length },
  ...(r.warnings?.length ? { warnings: r.warnings } : {}),
});

/** The `update_criterion` result: the criterion and how many of the task's criteria are still open. */
export type CriterionAck = {
  ok: true;
  taskId: string;
  criterion: { id: string; text: string; done: boolean };
  criteriaOpen: number;
};

/** `update_criterion` ack: `{ok, taskId, criterion: {id, text, done}, criteriaOpen}`. */
export const criterionAck = (c: Criterion, criteriaOpen: number): CriterionAck => ({
  ok: true,
  taskId: c.taskId,
  criterion: leanCriterion(c),
  criteriaOpen,
});
