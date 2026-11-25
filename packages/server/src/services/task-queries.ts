import {
  type ActivityType,
  type ActualSource,
  addDays,
  type ChildCounts,
  type CommitMeta,
  type CommitMetaSource,
  type CriteriaCounts,
  type Criterion,
  type CustomField,
  type DeletedSubtask,
  DUE_SOON_DAYS,
  type DueFilter,
  decisionLine,
  type EffortTotals,
  effortCostUsd,
  type FieldBrief,
  HANDOFF_BRIEF_TEXT_MAX,
  type HandoffBrief,
  isChoiceFieldType,
  isTaskOrphaned,
  type Links,
  MAX_TASK_DEPTH,
  type ModelPrices,
  NOT_ORPHANABLE_STATUSES,
  type PrChecks,
  PrioritySchema,
  type ProjectCounts,
  type PrSource,
  type PrState,
  type PrStatus,
  priceForModel,
  type Question,
  type QuestionStatus,
  type Status,
  type Subtask,
  type SubtaskModelCounts,
  shaMatches,
  shortenNotesAndDecisions,
  TASK_FILTER_MAX_TERMS,
  type Task,
  type TaskAppTypeRef,
  type TaskCard,
  type TaskFilter,
  type TaskGraphNode,
  type TaskIndex,
  type TaskLabelRef,
  type TaskListView,
  type TaskPage,
  type TaskRef,
  type TaskRelationEdge,
  type TaskRelationRef,
  type TaskRelationSide,
  type TaskSummary,
  TaskSummarySchema,
  type TaskWithCounts,
  utcDay,
} from '@awm/shared';
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notInArray,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import {
  activity,
  agents,
  appTypes,
  commitMeta,
  customFields,
  decisions,
  labels,
  milestones,
  noteEntries,
  prStatuses,
  questions,
  sprints,
  subtasks,
  taskCriteria,
  taskDependencies,
  taskDocuments,
  taskLabels,
  taskPrSources,
  taskRelations,
  tasks,
  taskTemplates,
  users,
} from '../db/schema.js';
import { ConflictError, DELETED_SUBTASK_HINT, DELETED_TASK_HINT, InvalidInputError, NotFoundError } from '../errors.js';
import { emptyCounts, emptyModelCounts, type StatusCounts } from '../util.js';
import type { Actor } from './context.js';
import { inProgressTimes, subtaskActualMinutes, taskActual } from './metrics.js';
import { getModelPrices } from './model-prices.js';
import { overlapRefsFor } from './overlap.js';
import { humanUserColumns } from './request-user.js';
import {
  fieldFilterMatch,
  fieldSortKey,
  fieldValuesByTask,
  type SortField,
  textFieldTermMatch,
} from './task-fields.js';

// Read helpers shared by the tasks and agents services (avoids a service dependency cycle).

/** Condition on `tasks`: the task is live (not in the trash; CONTRACT "Soft delete"). */
export const liveTask = isNull(tasks.deletedAt);
/** Condition on `subtasks`: the subtask itself is live (callers also need its task to be live). */
export const liveSubtask = isNull(subtasks.deletedAt);

/** The live task's id and project; NotFoundError (with the restore hint when it is in the trash) otherwise. */
export function mustGetLiveTaskRef(db: Db, taskId: string): { id: string; projectId: string } {
  const row = db
    .select({ id: tasks.id, projectId: tasks.projectId, deletedAt: tasks.deletedAt })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get();
  if (!row) throw new NotFoundError('Task', taskId);
  if (row.deletedAt) throw new NotFoundError('Task', taskId, DELETED_TASK_HINT);
  return { id: row.id, projectId: row.projectId };
}

/** NotFoundError unless `subtaskId` is a live subtask of `taskId` (with the restore hint when it is in the trash). */
export function assertLiveSubtaskOf(db: Db, taskId: string, subtaskId: string): void {
  const sub = db
    .select({ taskId: subtasks.taskId, deletedAt: subtasks.deletedAt })
    .from(subtasks)
    .where(eq(subtasks.id, subtaskId))
    .get();
  if (!sub || sub.taskId !== taskId) throw new NotFoundError('Subtask', subtaskId);
  if (sub.deletedAt) throw new NotFoundError('Subtask', subtaskId, DELETED_SUBTASK_HINT);
}

/** Author columns of a row written by `actor` (names denormalised like activity); a human row carries the request's user. */
export function authorOf(
  db: Db,
  actor: Actor,
): { agentId: string | null; agentName: string | null; userId: string | null; userName: string | null } {
  const agentId = actor?.agentId ?? null;
  const agentName = agentId
    ? (db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).get()?.name ?? null)
    : null;
  return { agentId, agentName, ...humanUserColumns(agentId) };
}

/** Names of the project's milestones, sorted case-insensitively (register_agent `milestones`). */
export function milestoneNamesOf(db: Db, projectId: string): string[] {
  return db
    .select({ name: milestones.name })
    .from(milestones)
    .where(eq(milestones.projectId, projectId))
    .orderBy(asc(milestones.name))
    .all()
    .map((r) => r.name);
}

/** register_agent lines of the project's accepted decisions (`decisionLine`), newest (highest number) first. */
export function acceptedDecisionLines(db: Db, projectId: string): string[] {
  return db
    .select({ number: decisions.number, title: decisions.title, decision: decisions.decision })
    .from(decisions)
    .where(and(eq(decisions.projectId, projectId), eq(decisions.status, 'accepted')))
    .orderBy(desc(decisions.number))
    .all()
    .map((d) => decisionLine(d));
}

/**
 * The combined register_agent short form of a project's notes and accepted decisions (one source of truth:
 * `shortenNotesAndDecisions`, CONTRACT "Decision log"); `lines` = all accepted decision lines.
 */
export function notesAndDecisionsShort(db: Db, projectId: string, notes: string | null) {
  const lines = acceptedDecisionLines(db, projectId);
  return { lines, short: shortenNotesAndDecisions(notes, lines) };
}

/** Names of the project's labels, sorted case-insensitively (register_agent `labels`). */
/** Names of the active users (CONTRACT "Users"), sorted case-insensitively (register_agent `users`). */
export function activeUserNames(db: Db): string[] {
  return db
    .select({ name: users.name })
    .from(users)
    .where(isNull(users.deactivatedAt))
    .orderBy(asc(sql`lower(${users.name})`))
    .all()
    .map((u) => u.name);
}

/** Names of the project's app types, sorted case-insensitively (register_agent `appTypes`). */
export function appTypeNamesOf(db: Db, projectId: string): string[] {
  return db
    .select({ name: appTypes.name })
    .from(appTypes)
    .where(eq(appTypes.projectId, projectId))
    .orderBy(asc(appTypes.name))
    .all()
    .map((r) => r.name);
}

export function labelNamesOf(db: Db, projectId: string): string[] {
  return db
    .select({ name: labels.name })
    .from(labels)
    .where(eq(labels.projectId, projectId))
    .orderBy(asc(labels.name))
    .all()
    .map((r) => r.name);
}

/** The project's live custom fields in position order as `register_agent` lists them (`options` = names, choice types only). */
export function fieldBriefsOf(db: Db, projectId: string): FieldBrief[] {
  return db
    .select()
    .from(customFields)
    .where(and(eq(customFields.projectId, projectId), isNull(customFields.archivedAt)))
    .orderBy(asc(customFields.position), asc(customFields.id))
    .all()
    .map((f) => ({
      name: f.name,
      type: f.type,
      required: f.required,
      ...(isChoiceFieldType(f.type) ? { options: (f.options ?? []).map((o) => o.name) } : {}),
    }));
}

/** Labels per task matching `where` (a condition on `tasks`), each list sorted by name case-insensitively. */
export function labelsByTask(db: Db, where: SQL): Map<string, TaskLabelRef[]> {
  const rows = db
    .select({ taskId: taskLabels.taskId, id: labels.id, name: labels.name, color: labels.color })
    .from(taskLabels)
    .innerJoin(tasks, eq(tasks.id, taskLabels.taskId))
    .innerJoin(labels, eq(labels.id, taskLabels.labelId))
    .where(where)
    .orderBy(asc(labels.name), asc(labels.id))
    .all();
  const map = new Map<string, TaskLabelRef[]>();
  for (const { taskId, ...label } of rows) {
    const list = map.get(taskId);
    if (list) list.push(label);
    else map.set(taskId, [label]);
  }
  return map;
}

/** Names of the project's task templates, sorted case-insensitively (register_agent `templates`). */
export function templateNamesOf(db: Db, projectId: string): string[] {
  return db
    .select({ name: taskTemplates.name })
    .from(taskTemplates)
    .where(eq(taskTemplates.projectId, projectId))
    .orderBy(asc(taskTemplates.name))
    .all()
    .map((r) => r.name);
}

/**
 * Per task: its live subtasks per status (`subtaskCounts`) and per model (`subtaskModels`, `none` = without a model),
 * from one query grouped by task, status and model. Tasks without live subtasks are absent.
 */
function subtaskCounts(db: Db, where: SQL): Map<string, { counts: StatusCounts; models: SubtaskModelCounts }> {
  const rows = db
    .select({ taskId: subtasks.taskId, status: subtasks.status, model: subtasks.model, n: count() })
    .from(subtasks)
    .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
    .where(and(where, liveSubtask))
    .groupBy(subtasks.taskId, subtasks.status, subtasks.model)
    .all();
  const map = new Map<string, { counts: StatusCounts; models: SubtaskModelCounts }>();
  for (const r of rows) {
    let entry = map.get(r.taskId);
    if (!entry) map.set(r.taskId, (entry = { counts: emptyCounts(), models: emptyModelCounts() }));
    entry.counts[r.status] += r.n;
    entry.counts.total += r.n;
    entry.models[r.model ?? 'none'] += r.n;
  }
  return map;
}

/** Acceptance criteria ticked / total per task (CONTRACT "Acceptance criteria"); tasks without criteria are absent. */
function criteriaCountsByTask(db: Db, where: SQL): Map<string, CriteriaCounts> {
  const rows = db
    .select({ taskId: taskCriteria.taskId, total: count(), done: sql<number>`coalesce(sum(${taskCriteria.done}), 0)` })
    .from(taskCriteria)
    .innerJoin(tasks, eq(tasks.id, taskCriteria.taskId))
    .where(where)
    .groupBy(taskCriteria.taskId)
    .all();
  return new Map(rows.map((r) => [r.taskId, { total: r.total, done: Number(r.done) || 0 }]));
}

/** A task's acceptance criteria in checklist order (position, createdAt, id). */
export function criteriaOf(db: Db, taskId: string): Criterion[] {
  return db
    .select()
    .from(taskCriteria)
    .where(eq(taskCriteria.taskId, taskId))
    .orderBy(asc(taskCriteria.position), asc(taskCriteria.createdAt), asc(taskCriteria.id))
    .all();
}

const prereq = alias(tasks, 'prereq');
// Insertion order of edges (created_at ties broken by rowid).
const edgeOrder = [asc(taskDependencies.createdAt), asc(sql`${taskDependencies}.rowid`)];

/**
 * Prerequisite ids and readiness per dependent task matching `where` (a condition on `tasks`). Deleted prerequisites
 * are ignored (their edges stay and count again after a restore).
 */
function dependencyState(db: Db, where: SQL): Map<string, { blockedBy: string[]; isReady: boolean }> {
  const rows = db
    .select({ taskId: taskDependencies.taskId, depId: prereq.id, depStatus: prereq.status })
    .from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.taskId))
    .innerJoin(prereq, eq(prereq.id, taskDependencies.dependsOnTaskId))
    .where(and(where, isNull(prereq.deletedAt)))
    .orderBy(...edgeOrder)
    .all();
  const map = new Map<string, { blockedBy: string[]; isReady: boolean }>();
  for (const r of rows) {
    const d = map.get(r.taskId) ?? { blockedBy: [], isReady: true };
    d.blockedBy.push(r.depId);
    if (r.depStatus !== 'done') d.isReady = false;
    map.set(r.taskId, d);
  }
  return map;
}

/** Number of `open` questions per task matching `where` (a condition on `tasks`). */
function openQuestionCounts(db: Db, where: SQL): Map<string, number> {
  const rows = db
    .select({ taskId: questions.taskId, n: count() })
    .from(questions)
    .innerJoin(tasks, eq(tasks.id, questions.taskId))
    .where(and(where, eq(questions.status, 'open')))
    .groupBy(questions.taskId)
    .all();
  return new Map(rows.map((r) => [r.taskId, r.n]));
}

const child = alias(tasks, 'child');
/** The parent row of a task when it is live (the effective parent, CONTRACT "Parent tasks (epics)"). */
const liveParent = alias(tasks, 'live_parent');
const liveParentJoin = and(eq(liveParent.id, tasks.parentId), isNull(liveParent.deletedAt));

/**
 * Epic progress per task matching `where` (a condition on `tasks`, the parent): its live direct children, archived
 * ones included and counted as done (CONTRACT "Parent tasks (epics)"). Tasks without children are absent.
 */
function childCounts(db: Db, where: SQL): Map<string, ChildCounts> {
  const rows = db
    .select({
      parentId: tasks.id,
      total: count(),
      done: sql<number>`sum(CASE WHEN ${child.status} = 'done' OR ${child.archivedAt} IS NOT NULL THEN 1 ELSE 0 END)`,
    })
    .from(child)
    .innerJoin(tasks, eq(tasks.id, child.parentId))
    .where(and(where, isNull(child.deletedAt)))
    .groupBy(tasks.id)
    .all();
  return new Map(rows.map((r) => [r.parentId, { total: r.total, done: Number(r.done) || 0 }]));
}

/**
 * App type a task inherits from its nearest live typed ancestor (an epic, CONTRACT "App types"), correlated on the outer
 * `tasks` row; NULL when the task has its own type (not needed), no typed ancestor, or the chain hits a trashed task.
 */
const epicAppTypeSql = sql<string | null>`CASE WHEN ${tasks.appTypeId} IS NULL THEN (WITH RECURSIVE anc(id, d) AS (
  SELECT ${tasks.parentId}, 1
  UNION ALL SELECT p.parent_id, anc.d + 1 FROM tasks p JOIN anc ON p.id = anc.id
    WHERE p.deleted_at IS NULL AND p.app_type_id IS NULL AND anc.d < ${MAX_TASK_DEPTH})
  SELECT p.app_type_id FROM anc JOIN tasks p ON p.id = anc.id
    WHERE p.deleted_at IS NULL AND p.app_type_id IS NOT NULL ORDER BY anc.d LIMIT 1) END`;
/** App type of the outer `tasks` row's milestone, NULL when none. */
const milestoneAppTypeSql = sql<
  string | null
>`(SELECT m.app_type_id FROM ${milestones} m WHERE m.id = ${tasks.milestoneId})`;
/** The effective app type id of the outer `tasks` row: own, else nearest typed epic, else milestone (CONTRACT "App types"). */
export const effectiveAppTypeSql = sql<
  string | null
>`COALESCE(${tasks.appTypeId}, ${epicAppTypeSql}, ${milestoneAppTypeSql})`;

/**
 * The effective `TaskAppTypeRef` per row from its own / epic / milestone type ids (one app_types read for all rows):
 * own (inheritedFrom null), else the epic's, else the milestone's; null when none.
 */
function appTypeRefs<R>(
  db: Db,
  rows: readonly R[],
  idsOf: (r: R) => { own: string | null | undefined; epic: string | null; milestone: string | null },
): (TaskAppTypeRef | null)[] {
  const all = rows.map(idsOf);
  const wanted = [...new Set(all.flatMap((x) => [x.own, x.epic, x.milestone]).filter((v): v is string => !!v))];
  if (wanted.length === 0) return all.map(() => null);
  const byId = new Map(
    db
      .select({ id: appTypes.id, name: appTypes.name, color: appTypes.color })
      .from(appTypes)
      .where(inArray(appTypes.id, wanted))
      .all()
      .map((t) => [t.id, t]),
  );
  const ref = (id: string | null | undefined, inheritedFrom: TaskAppTypeRef['inheritedFrom']) => {
    const t = id ? byId.get(id) : undefined;
    return t ? { ...t, inheritedFrom } : null;
  };
  return all.map((x) => ref(x.own, null) ?? ref(x.epic, 'epic') ?? ref(x.milestone, 'milestone'));
}

// Task lists never carry the handoff summary or the linked files/commits/PRs (TaskDetail only); they get `prCount`.
// List items carry no notes text (CONTRACT "Task list items"): only whether there are any.
const {
  summary: _summary,
  files: _files,
  commits: _commits,
  prs: _prs,
  notes: _notes,
  ...taskColumns
} = getTableColumns(tasks);
/**
 * The task key (`AWM-12`, CONTRACT "Task keys"): the project's key + the task's number; NULL while either is missing
 * (a row an older server wrote, until the boot heal). Correlated on the outer `tasks` row.
 */
export const taskKeySql = sql<
  string | null
>`(SELECT p.key FROM projects p WHERE p.id = ${tasks.projectId}) || '-' || ${tasks.number}`;

const listColumns = {
  ...taskColumns,
  key: taskKeySql,
  hasNotes: sql<boolean>`(${tasks.notes} IS NOT NULL AND trim(${tasks.notes}) <> '')`.mapWith(Boolean),
  hasHandoff: sql<boolean>`(${tasks.summary} IS NOT NULL)`.mapWith(Boolean),
};
/** `view=card` rows never read `description` (CONTRACT "Task list items"). */
const { description: _description, ...cardColumns } = listColumns;
/** The assignee columns a `view=card` item keeps (`TaskAgentRef`; `staleAt` also decides `orphaned`). */
const agentRefColumns = { id: agents.id, name: agents.name, lastSeenAt: agents.lastSeenAt, staleAt: agents.staleAt };

/** Row order of the task lists: board order (position, createdAt, id), or newest deleted first (the trash). */
const listOrderBy = (order: 'board' | 'deleted') =>
  order === 'deleted'
    ? [desc(tasks.deletedAt), desc(sql`${tasks}.rowid`)]
    : [asc(tasks.position), asc(tasks.createdAt), asc(tasks.id)];

/** The item type of a task list in `view` (CONTRACT "Task list items"): no view = the full `TaskWithCounts`. */
export type TaskListItemOf<V extends TaskListView | undefined> = V extends 'card'
  ? TaskCard
  : V extends 'graph'
    ? TaskGraphNode
    : TaskWithCounts;
/** A page of `view` items (`TaskPage` / `TaskCardPage` / `TaskGraphPage`). */
export type TaskPageOf<V extends TaskListView | undefined> = Omit<TaskPage, 'items'> & { items: TaskListItemOf<V>[] };

/** The task's notes scratchpad (TaskDetail only; list items carry `hasNotes`); null for an unknown task. */
export function notesOf(db: Db, taskId: string): string | null {
  return db.select({ notes: tasks.notes }).from(tasks).where(eq(tasks.id, taskId)).get()?.notes ?? null;
}

/** The task's own linked files, commits and PR URLs (TaskDetail); empty lists for an unknown task. */
export function taskLinksOf(db: Db, taskId: string): Links & { prs: string[] } {
  return (
    db
      .select({ files: tasks.files, commits: tasks.commits, prs: tasks.prs })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .get() ?? { files: [], commits: [], prs: [] }
  );
}

/** Cached status of each URL in `prs` that has a `pr_statuses` row, in `prs` order (TaskDetail.prStatuses). */
export function prStatusesOf(db: Db, prs: readonly string[]): PrStatus[] {
  if (prs.length === 0) return [];
  const rows = db
    .select()
    .from(prStatuses)
    .where(inArray(prStatuses.url, [...prs]))
    .all();
  const byUrl = new Map(rows.map((r) => [r.url, r]));
  return prs.flatMap((url) => {
    const r = byUrl.get(url);
    if (!r) return [];
    return [
      {
        url: r.url,
        repo: r.repo,
        number: r.number,
        title: r.title,
        state: r.state,
        checks: r.checks,
        mergedAt: r.mergedAt,
        fetchedAt: r.fetchedAt,
        checkedAt: r.checkedAt,
        error: r.error,
      },
    ];
  });
}

// PR rollup of a list item (CONTRACT "PR status"): only rows fetched successfully at least once count.
// State: any open -> open, else any draft -> draft, else any merged -> merged, else closed; null without rows.
// Checks: worst over the open/draft PRs (failure > pending > success > none); null without one.
const linkedPrRows = sql`FROM json_each(${tasks.prs}) AS j JOIN pr_statuses AS ps ON ps.url = j.value WHERE ps.checked_at IS NOT NULL`;
const hasPrs = sql`json_valid(${tasks.prs}) AND ${tasks.prs} <> '[]'`;
const prStateRollup = sql<PrState | null>`CASE WHEN ${hasPrs} THEN (SELECT CASE
  WHEN SUM(ps.state = 'open') > 0 THEN 'open'
  WHEN SUM(ps.state = 'draft') > 0 THEN 'draft'
  WHEN SUM(ps.state = 'merged') > 0 THEN 'merged'
  WHEN COUNT(*) > 0 THEN 'closed' END ${linkedPrRows}) END`;
const prChecksRollup = sql<PrChecks | null>`CASE WHEN ${hasPrs} THEN (SELECT CASE
  MAX(CASE ps.checks WHEN 'failure' THEN 3 WHEN 'pending' THEN 2 WHEN 'success' THEN 1 ELSE 0 END)
  WHEN 3 THEN 'failure' WHEN 2 THEN 'pending' WHEN 1 THEN 'success' WHEN 0 THEN 'none' END
  ${linkedPrRows} AND ps.state IN ('open', 'draft')) END`;

/**
 * Link sources of the PRs still linked to the task (CONTRACT "Links"): rows without `removed_at` whose URL is in
 * `prs`, in `prs` order. A PR without a row is `manual` and has no entry.
 */
export function prSourcesOf(db: Db, taskId: string, prs: string[]): PrSource[] {
  if (prs.length === 0) return [];
  const rows = db
    .select({
      url: taskPrSources.url,
      source: taskPrSources.source,
      matchedKey: taskPrSources.matchedKey,
      matchedIn: taskPrSources.matchedIn,
      linkedAt: taskPrSources.linkedAt,
    })
    .from(taskPrSources)
    .where(and(eq(taskPrSources.taskId, taskId), isNull(taskPrSources.removedAt)))
    .all();
  const byUrl = new Map(rows.map((r) => [r.url, r]));
  return prs.flatMap((url) => {
    const row = byUrl.get(url);
    return row ? [row] : [];
  });
}

/**
 * Tasks (with subtask counts, assigned agent, blockedBy, isReady, orphaned, openQuestions, prCount, the PR rollup, childCounts, the
 * effective `parentId`: null while the parent is in the trash, and custom field values) matching `where`, ordered by
 * position, createdAt, id (`order: 'deleted'`: newest deleted first, for the trash). `where` decides whether deleted
 * tasks are included: callers add `liveTask` (or a `deletedAt` condition).
 * `fields`: `'list'` (default) = values of the live fields shown on cards or rows, `'all'` = every live field (detail).
 * `view: 'card'`: `TaskCard` items straight from SQL (no `description` read, only the assignee's `TaskAgentRef` columns).
 */
export function queryTasks(
  db: Db,
  where: SQL | undefined,
  order?: 'board' | 'deleted',
  opts?: { fields?: 'list' | 'all'; view?: undefined },
): TaskWithCounts[];
export function queryTasks(
  db: Db,
  where: SQL | undefined,
  order: 'board' | 'deleted',
  opts: { fields?: 'list' | 'all'; view: 'card' },
): TaskCard[];
export function queryTasks(
  db: Db,
  where: SQL | undefined,
  order: 'board' | 'deleted' = 'board',
  opts: { fields?: 'list' | 'all'; view?: 'card' } = {},
): TaskWithCounts[] | TaskCard[] {
  const rollups = {
    prCount: sql<number>`CASE WHEN json_valid(${tasks.prs}) THEN json_array_length(${tasks.prs}) ELSE 0 END`,
    prState: prStateRollup,
    prChecks: prChecksRollup,
    liveParentId: liveParent.id,
    epicAppTypeId: epicAppTypeSql,
    milestoneAppTypeId: milestoneAppTypeSql,
  };
  const rows =
    opts.view === 'card'
      ? db
          .select({ task: cardColumns, agent: agentRefColumns, ...rollups })
          .from(tasks)
          .leftJoin(agents, eq(agents.id, tasks.assignedAgentId))
          .leftJoin(liveParent, liveParentJoin)
          .where(where)
          .orderBy(...listOrderBy(order))
          .all()
      : db
          .select({ task: listColumns, agent: agents, ...rollups })
          .from(tasks)
          .leftJoin(agents, eq(agents.id, tasks.assignedAgentId))
          .leftJoin(liveParent, liveParentJoin)
          .where(where)
          .orderBy(...listOrderBy(order))
          .all();
  if (rows.length === 0) return [];
  const scope =
    where ??
    inArray(
      tasks.id,
      rows.map((r) => r.task.id),
    );
  const counts = subtaskCounts(db, scope);
  const deps = dependencyState(db, scope);
  const open = openQuestionCounts(db, scope);
  const labelMap = labelsByTask(db, scope);
  const actual = actualByTask(
    db,
    scope,
    rows.map((r) => r.task),
  );
  const criteria = criteriaCountsByTask(db, scope);
  const fieldMap = fieldValuesByTask(db, scope, opts.fields ?? 'list');
  const children = childCounts(db, scope);
  const overlaps = overlapRefsFor(
    db,
    rows.map((r) => r.task),
  );
  const appTypeOf = appTypeRefs(db, rows, (r) => ({
    own: r.task.appTypeId,
    epic: r.epicAppTypeId ?? null,
    milestone: r.milestoneAppTypeId ?? null,
  }));
  return rows.map(({ task, prCount, prState, prChecks, agent, liveParentId }, i) => ({
    ...task,
    ...(overlaps.has(task.id) ? { overlaps: overlaps.get(task.id) } : {}),
    // The effective parent: null while the parent is in the trash.
    parentId: liveParentId ?? null,
    subtaskCounts: counts.get(task.id)?.counts ?? emptyCounts(),
    subtaskModels: counts.get(task.id)?.models ?? emptyModelCounts(),
    assignedAgent: agent,
    blockedBy: deps.get(task.id)?.blockedBy ?? [],
    isReady: deps.get(task.id)?.isReady ?? true,
    orphaned: isTaskOrphaned({ status: task.status, assignedAgent: agent }),
    openQuestions: open.get(task.id) ?? 0,
    prCount: Number(prCount) || 0,
    prState: prState ?? null,
    prChecks: prChecks ?? null,
    labels: labelMap.get(task.id) ?? [],
    appType: appTypeOf[i] ?? null,
    fields: fieldMap.get(task.id) ?? {},
    actualMinutes: actual.get(task.id)?.minutes ?? null,
    criteriaCounts: criteria.get(task.id) ?? { total: 0, done: 0 },
    childCounts: children.get(task.id) ?? { total: 0, done: 0 },
  })) as TaskWithCounts[] | TaskCard[];
}

/**
 * `view=graph` items (`TaskGraphNode`, CONTRACT "Task list items") matching `where`, in `order` like queryTasks: one
 * lean select (key, effective parent, `orphaned` and `hasHandoff` in SQL) plus the `blockedBy` and open-question maps; none of the
 * list enrichment (counts, labels, fields, actual time, PR rollup) runs.
 */
export function queryTaskGraph(db: Db, where: SQL | undefined, order: 'board' | 'deleted' = 'board'): TaskGraphNode[] {
  const rows = db
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      key: taskKeySql,
      title: tasks.title,
      status: tasks.status,
      priority: tasks.priority,
      position: tasks.position,
      milestoneId: tasks.milestoneId,
      parentId: liveParent.id,
      orphaned: sql<number>`CASE WHEN ${orphanedTask} THEN 1 ELSE 0 END`,
      hasHandoff: sql<boolean>`(${tasks.summary} IS NOT NULL)`.mapWith(Boolean),
    })
    .from(tasks)
    .leftJoin(liveParent, liveParentJoin)
    .where(where)
    .orderBy(...listOrderBy(order))
    .all();
  if (rows.length === 0) return [];
  const scope =
    where ??
    inArray(
      tasks.id,
      rows.map((r) => r.id),
    );
  const deps = dependencyState(db, scope);
  const open = openQuestionCounts(db, scope);
  return rows.map((r) => ({
    id: r.id,
    projectId: r.projectId,
    key: r.key,
    title: r.title,
    status: r.status,
    priority: r.priority,
    position: r.position,
    blockedBy: deps.get(r.id)?.blockedBy ?? [],
    milestoneId: r.milestoneId ?? null,
    parentId: r.parentId ?? null,
    openQuestions: open.get(r.id) ?? 0,
    orphaned: Number(r.orphaned) === 1,
    hasHandoff: r.hasHandoff,
  }));
}

/** The tasks matching `where` as items of `view` (CONTRACT "Task list items"): full, card or graph, each from its own query. */
export function queryTaskList<V extends TaskListView | undefined = undefined>(
  db: Db,
  where: SQL | undefined,
  order: 'board' | 'deleted' = 'board',
  view?: V,
): TaskListItemOf<V>[] {
  const items =
    view === 'graph'
      ? queryTaskGraph(db, where, order)
      : view === 'card'
        ? queryTasks(db, where, order, { view: 'card' })
        : queryTasks(db, where, order);
  return items as TaskListItemOf<V>[];
}

/** A task's actual time and where it comes from (`TaskDetail.actualMinutes` / `actualSource`); null when it has none. */
export function actualOfTask(
  db: Db,
  task: Pick<Task, 'id' | 'title' | 'status' | 'createdAt' | 'archivedAt'>,
): { minutes: number; source: ActualSource } | null {
  return actualByTask(db, eq(tasks.id, task.id), [task]).get(task.id) ?? null;
}

/** Activity types the task-level status replay of the actual time reads (CONTRACT "Estimates and actual time"). */
const TASK_TIME_TYPES: ActivityType[] = [
  'task.created',
  'task.status_changed',
  'task.claimed',
  'task.released',
  'task.deleted',
  'task.restored',
];

const timeRowColumns = {
  type: activity.type,
  taskId: activity.taskId,
  subtaskId: activity.subtaskId,
  agentId: activity.agentId,
  agentName: activity.agentName,
  payload: activity.payload,
  createdAt: activity.createdAt,
};

/**
 * Actual time per task matching `where` (a condition on `tasks`; CONTRACT "Estimates and actual time"): the time spent
 * `in_progress` replayed from its task-level status rows, else the summed effort of its live subtasks. Tasks with
 * neither are absent.
 */
function actualByTask(
  db: Db,
  where: SQL,
  current: Array<{ id: string; title: string; status: Status; createdAt: string; archivedAt: string | null }>,
): Map<string, { minutes: number; source: ActualSource }> {
  const rows = db
    .select(timeRowColumns)
    .from(activity)
    .innerJoin(tasks, eq(tasks.id, activity.taskId))
    .where(and(where, isNull(activity.subtaskId), inArray(activity.type, TASK_TIME_TYPES)))
    .orderBy(asc(activity.createdAt), asc(sql`${activity}.rowid`))
    .all();
  const effort = db
    .select({ taskId: subtasks.taskId, seconds: sql<number>`sum(json_extract(${subtasks.effort}, '$.seconds'))` })
    .from(subtasks)
    .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
    .where(and(where, liveSubtask, isNotNull(subtasks.effort)))
    .groupBy(subtasks.taskId)
    .all();
  const effortOf = new Map(effort.map((e) => [e.taskId, Number(e.seconds) || 0]));
  const inProgress = inProgressTimes({ rows, tasks: current, subtasks: [], now: Date.now() }).tasks;
  const out = new Map<string, { minutes: number; source: ActualSource }>();
  for (const t of current) {
    const actual = taskActual(inProgress.get(t.id), effortOf.get(t.id) ?? null);
    if (actual) out.set(t.id, actual);
  }
  return out;
}

/**
 * Actual minutes of a task's live subtasks (`TaskDetail.subtaskActualMinutes`): measured effort, else time spent
 * `in_progress` replayed from the subtask's status rows. Subtasks with neither are absent.
 */
export function subtaskActuals(db: Db, taskId: string, subs: readonly Subtask[]): Record<string, number> {
  const out: Record<string, number> = {};
  const unmeasured = subs.filter((s) => !s.effort);
  const rows =
    unmeasured.length === 0
      ? []
      : db
          .select(timeRowColumns)
          .from(activity)
          .where(
            and(
              eq(activity.taskId, taskId),
              inArray(
                activity.subtaskId,
                unmeasured.map((s) => s.id),
              ),
              inArray(activity.type, [
                'subtask.created',
                'subtask.status_changed',
                'subtask.deleted',
                'subtask.restored',
              ]),
            ),
          )
          .orderBy(asc(activity.createdAt), asc(sql`${activity}.rowid`))
          .all();
  const inProgress = inProgressTimes({ rows, tasks: [], subtasks: unmeasured, now: Date.now() }).subtasks;
  for (const s of subs) {
    const minutes = subtaskActualMinutes(s.effort, inProgress.get(s.id));
    if (minutes !== null) out[s.id] = minutes;
  }
  return out;
}

/** Questions matching `where` (a condition on `questions`), newest first, with the asker's name. */
const toUsers = alias(users, 'to_users');
const answeredByUsers = alias(users, 'answered_by_users');

export function queryQuestions(db: Db, where: SQL | undefined, limit?: number): Question[] {
  const q = db
    .select({
      question: questions,
      askedByName: agents.name,
      toUserName: toUsers.name,
      answeredByUserName: answeredByUsers.name,
    })
    .from(questions)
    .leftJoin(agents, eq(agents.id, questions.askedByAgentId))
    .leftJoin(toUsers, eq(toUsers.id, questions.toUserId))
    .leftJoin(answeredByUsers, eq(answeredByUsers.id, questions.answeredByUserId))
    .where(where)
    .orderBy(desc(questions.createdAt), desc(sql`${questions}.rowid`));
  const rows = limit === undefined ? q.all() : q.limit(limit).all();
  return rows.map(({ question, askedByName, toUserName, answeredByUserName }) => ({
    ...question,
    askedByName: askedByName ?? null,
    toUserName: toUserName ?? null,
    answeredByUserName: answeredByUserName ?? null,
  }));
}

/** The task's questions, newest first (TaskDetail.questions). */
export function questionsOf(db: Db, taskId: string, status?: QuestionStatus): Question[] {
  return queryQuestions(db, and(eq(questions.taskId, taskId), status ? eq(questions.status, status) : undefined));
}

const refColumns = { id: tasks.id, key: taskKeySql, title: tasks.title, status: tasks.status };

/**
 * Prerequisites (`blockedByTasks`, insertion order) and dependents (`blocks`) of a task, for TaskDetail. Deleted
 * tasks on the other end are left out.
 */
export function dependencyRefs(db: Db, taskId: string): { blockedByTasks: TaskRef[]; blocks: TaskRef[] } {
  const blockedByTasks = db
    .select(refColumns)
    .from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.dependsOnTaskId))
    .where(and(eq(taskDependencies.taskId, taskId), liveTask))
    .orderBy(...edgeOrder)
    .all();
  const blocks = db
    .select(refColumns)
    .from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.taskId))
    .where(and(eq(taskDependencies.dependsOnTaskId, taskId), liveTask))
    .orderBy(asc(tasks.position), asc(tasks.createdAt), asc(tasks.id))
    .all();
  return { blockedByTasks, blocks };
}

const RELATION_SIDE_ORDER: Record<TaskRelationSide, number> = { relates: 0, duplicates: 1, duplicatedBy: 2 };

/**
 * The task's relations for TaskDetail (CONTRACT "Task relations"), each seen from `taskId`: rows it owns give their
 * kind (`relates` / `duplicates`), rows pointing at it give `relates` or `duplicatedBy`. Relations whose other task is
 * in the trash are left out. Order: relates, then duplicates (the original), then duplicatedBy; within each by
 * createdAt, then insertion order.
 */
export function relationRefs(db: Db, taskId: string): TaskRelationRef[] {
  const columns = {
    ...refColumns,
    kind: taskRelations.kind,
    createdAt: taskRelations.createdAt,
    rowid: sql<number>`${taskRelations}.rowid`,
  };
  const outgoing = db
    .select(columns)
    .from(taskRelations)
    .innerJoin(tasks, eq(tasks.id, taskRelations.relatedTaskId))
    .where(and(eq(taskRelations.taskId, taskId), liveTask))
    .all()
    .map((r) => ({ ...r, relation: r.kind as TaskRelationSide }));
  const incoming = db
    .select(columns)
    .from(taskRelations)
    .innerJoin(tasks, eq(tasks.id, taskRelations.taskId))
    .where(and(eq(taskRelations.relatedTaskId, taskId), liveTask))
    .all()
    .map((r) => ({ ...r, relation: (r.kind === 'duplicates' ? 'duplicatedBy' : 'relates') as TaskRelationSide }));
  return [...outgoing, ...incoming]
    .sort(
      (a, b) =>
        RELATION_SIDE_ORDER[a.relation] - RELATION_SIDE_ORDER[b.relation] ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.rowid - b.rowid,
    )
    .map(({ id, key, title, status, relation, createdAt }) => ({ id, key, title, status, relation, createdAt }));
}

/** Every relation between two live tasks of the project (`GET /api/projects/:id/relations`), oldest first. */
export function projectRelations(db: Db, projectId: string): TaskRelationEdge[] {
  const other = alias(tasks, 'related_task');
  return db
    .select({
      taskId: taskRelations.taskId,
      relatedTaskId: taskRelations.relatedTaskId,
      kind: taskRelations.kind,
      createdAt: taskRelations.createdAt,
    })
    .from(taskRelations)
    .innerJoin(tasks, eq(tasks.id, taskRelations.taskId))
    .innerJoin(other, eq(other.id, taskRelations.relatedTaskId))
    .where(and(eq(tasks.projectId, projectId), liveTask, eq(other.projectId, projectId), isNull(other.deletedAt)))
    .orderBy(asc(taskRelations.createdAt), asc(sql`${taskRelations}.rowid`))
    .all();
}

/**
 * The task's parent chain (CONTRACT "Parent tasks (epics)", `TaskDetail.ancestors`): root first, the last one is the
 * direct parent. Stops at an ancestor in the trash (or missing), and after MAX_TASK_DEPTH ancestors.
 */
export function ancestorsOf(db: Db, taskId: string): TaskRef[] {
  const chain: TaskRef[] = [];
  const seen = new Set([taskId]);
  let parentId =
    db.select({ parentId: tasks.parentId }).from(tasks).where(eq(tasks.id, taskId)).get()?.parentId ?? null;
  while (parentId && !seen.has(parentId) && chain.length < MAX_TASK_DEPTH) {
    seen.add(parentId);
    const row = db
      .select({ ...refColumns, parentId: tasks.parentId, deletedAt: tasks.deletedAt })
      .from(tasks)
      .where(eq(tasks.id, parentId))
      .get();
    if (!row || row.deletedAt) break;
    chain.push({ id: row.id, title: row.title, status: row.status });
    parentId = row.parentId;
  }
  return chain.reverse();
}

/** The task's live direct children (archived ones included), in board order (`TaskDetail.children`). */
export function childrenOf(db: Db, taskId: string): TaskRef[] {
  return db
    .select(refColumns)
    .from(tasks)
    .where(and(eq(tasks.parentId, taskId), liveTask))
    .orderBy(asc(tasks.position), asc(tasks.createdAt), asc(tasks.id))
    .all();
}

/** Live prerequisites of `taskId` that are not `done` (insertion order); deleted ones never block. */
export function unmetDependencies(db: Db, taskId: string): TaskRef[] {
  return db
    .select(refColumns)
    .from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.dependsOnTaskId))
    .where(and(eq(taskDependencies.taskId, taskId), ne(tasks.status, 'done'), liveTask))
    .orderBy(...edgeOrder)
    .all();
}

/** The agent's live, in_progress tasks (archived ones are done, so never counted), in board order (WIP warning). */
export function inProgressOf(db: Db, agentId: string): TaskRef[] {
  return db
    .select(refColumns)
    .from(tasks)
    .where(and(eq(tasks.assignedAgentId, agentId), eq(tasks.status, 'in_progress'), liveTask))
    .orderBy(asc(tasks.position), asc(tasks.createdAt), asc(tasks.id))
    .all();
}

/** Ids of the tasks that wait on `taskId` (reverse lookup for event fan-out). */
export function dependentIds(db: Db, taskId: string): string[] {
  return db
    .select({ id: taskDependencies.taskId })
    .from(taskDependencies)
    .where(eq(taskDependencies.dependsOnTaskId, taskId))
    .all()
    .map((r) => r.id);
}

/**
 * Readiness gate (CONTRACT "Dependencies"): an agent actor may not start a task whose prerequisites
 * are not all done. The UI (no agentId) is never gated. `hint` replaces the default advice at the end of the message.
 */
export function assertReady(db: Db, task: Pick<Task, 'id'>, actor: Actor, hint?: string): void {
  if (!actor?.agentId) return;
  const unmet = unmetDependencies(db, task.id);
  if (unmet.length === 0) return;
  const list = unmet.map((t) => `#${t.id} '${t.title}' (${t.status})`).join(', ');
  throw new ConflictError(
    `Task #${task.id} is waiting on: ${list}; ${hint ?? 'finish those first or pick a task with isReady: true'}`,
  );
}

/** Live tasks of a project (optionally only `statuses`); archived tasks only with `includeArchived`. */
export function tasksInProject(
  db: Db,
  projectId: string,
  statuses?: Status[],
  includeArchived = false,
): TaskWithCounts[] {
  return queryTasks(
    db,
    and(
      eq(tasks.projectId, projectId),
      liveTask,
      statuses ? inArray(tasks.status, statuses) : undefined,
      includeArchived ? undefined : isNull(tasks.archivedAt),
    ),
  );
}

/** Deleted tasks of a project (archived ones included), newest deleted first (the trash). */
export function deletedTasksInProject(db: Db, projectId: string): TaskWithCounts[] {
  return queryTasks(db, and(eq(tasks.projectId, projectId), isNotNull(tasks.deletedAt)), 'deleted');
}

/** Deleted subtasks of the project's live tasks with their task's title, newest deleted first (the trash). */
export function deletedSubtasksInProject(db: Db, projectId: string): DeletedSubtask[] {
  return db
    .select({ sub: subtasks, taskTitle: tasks.title })
    .from(subtasks)
    .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
    .where(and(eq(tasks.projectId, projectId), liveTask, isNotNull(subtasks.deletedAt)))
    .orderBy(desc(subtasks.deletedAt), desc(sql`${subtasks}.rowid`))
    .all()
    .map(({ sub, taskTitle }) => ({ ...sub, taskTitle }));
}

/** Cheap COUNT(*) badges of a project (`GET /:id/counts`); see ProjectCounts. */
export function projectCounts(db: Db, projectId: string): ProjectCounts {
  const byStatus = { todo: 0, in_progress: 0, in_review: 0, done: 0, blocked: 0 };
  const rows = db
    .select({ status: tasks.status, n: count() })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), liveTask, isNull(tasks.archivedAt)))
    .groupBy(tasks.status)
    .all();
  for (const r of rows) byStatus[r.status as keyof typeof byStatus] = r.n;
  const trashTasks =
    db
      .select({ n: count() })
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), isNotNull(tasks.deletedAt)))
      .get()?.n ?? 0;
  const trashSubtasks =
    db
      .select({ n: count() })
      .from(subtasks)
      .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
      .where(and(eq(tasks.projectId, projectId), liveTask, isNotNull(subtasks.deletedAt)))
      .get()?.n ?? 0;
  const archived =
    db
      .select({ n: count() })
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), isNotNull(tasks.archivedAt), liveTask))
      .get()?.n ?? 0;
  return { trash: { tasks: trashTasks, subtasks: trashSubtasks }, archived, byStatus };
}

/** `%term%` for LIKE with `\`, `%` and `_` escaped (use with `ESCAPE '\'`). */
export function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// Aliased so the EXISTS subquery never clashes with queries that already join `subtasks` (subtaskCounts).
const MATCH_SUB = 'match_sub';
const matchSub = alias(subtasks, MATCH_SUB);

/** Case-insensitive (ASCII) literal substring match of `pattern` (from likePattern) on `column`. */
const likeEsc = (column: SQLWrapper, pattern: string): SQL => sql`${column} LIKE ${pattern} ESCAPE '\\'`;

const MATCH_ENTRY = 'match_entry';
const matchEntry = alias(noteEntries, MATCH_ENTRY);
const MATCH_DOC = 'match_doc';
const matchDoc = alias(taskDocuments, MATCH_DOC);
const MATCH_LABEL = 'match_label';
const matchLabel = alias(taskLabels, MATCH_LABEL);
const TRASHED_SUB = 'trashed_sub';
const trashedSub = alias(subtasks, TRASHED_SUB);

/** An entry / document row whose subtask (if any) is not in the trash (a trashed subtask's rows never match). */
const notOnTrashedSubtask = (subtaskId: SQLWrapper): SQL =>
  sql`(${subtaskId} IS NULL OR NOT EXISTS (SELECT 1 FROM ${subtasks} AS ${sql.identifier(TRASHED_SUB)} WHERE ${trashedSub.id} = ${subtaskId} AND ${trashedSub.deletedAt} IS NOT NULL))`;

/**
 * One search term: task title/description/notes, the title/notes of any of its subtasks, the body of any of its
 * note entries, the name/content of any of its documents (rows of trashed subtasks excluded), or a value of one of
 * its live text custom fields.
 */
function termMatch(term: string): SQL {
  const p = likePattern(term);
  return or(
    likeEsc(tasks.title, p),
    likeEsc(tasks.description, p),
    likeEsc(tasks.notes, p),
    sql`EXISTS (SELECT 1 FROM ${subtasks} AS ${sql.identifier(MATCH_SUB)} WHERE ${matchSub.taskId} = ${tasks.id} AND ${matchSub.deletedAt} IS NULL AND (${likeEsc(matchSub.title, p)} OR ${likeEsc(matchSub.notes, p)}))`,
    sql`EXISTS (SELECT 1 FROM ${noteEntries} AS ${sql.identifier(MATCH_ENTRY)} WHERE ${matchEntry.taskId} = ${tasks.id} AND ${notOnTrashedSubtask(matchEntry.subtaskId)} AND ${likeEsc(matchEntry.body, p)})`,
    sql`EXISTS (SELECT 1 FROM ${taskDocuments} AS ${sql.identifier(MATCH_DOC)} WHERE ${matchDoc.taskId} = ${tasks.id} AND ${notOnTrashedSubtask(matchDoc.subtaskId)} AND (${likeEsc(matchDoc.name, p)} OR ${likeEsc(matchDoc.content, p)}))`,
    textFieldTermMatch(p),
  )!;
}

/** Condition on `tasks` for the `label` filter: `none` = no labels; ids = carries any of them. */
function labelMatch(label: 'none' | string[]): SQL {
  const from = sql`${taskLabels} AS ${sql.identifier(MATCH_LABEL)} WHERE ${matchLabel.taskId} = ${tasks.id}`;
  return label === 'none'
    ? sql`NOT EXISTS (SELECT 1 FROM ${from})`
    : sql`EXISTS (SELECT 1 FROM ${from} AND ${inArray(matchLabel.labelId, label)})`;
}

/** Condition on `tasks` for the `appType` filter on the effective type: `none` = none; ids = any of them. */
function appTypeMatch(appType: 'none' | string[]): SQL {
  return appType === 'none' ? sql`${effectiveAppTypeSql} IS NULL` : inArray(effectiveAppTypeSql, appType);
}

/**
 * Condition on `tasks` for the due-date filter (CONTRACT "Due dates"): `none` / `any` = without / with a due date;
 * `overdue` = open (not `done`), not archived and `dueDate < today`; `soon` = open, not archived and
 * `today <= dueDate <= today + DUE_SOON_DAYS`. `today` defaults to the UTC date.
 */
export function dueMatch(due: DueFilter, today: string = utcDay()): SQL {
  if (due === 'none') return isNull(tasks.dueDate);
  if (due === 'any') return isNotNull(tasks.dueDate);
  const open = and(ne(tasks.status, 'done'), isNull(tasks.archivedAt), isNotNull(tasks.dueDate));
  return due === 'overdue'
    ? and(open, lt(tasks.dueDate, today))!
    : and(open, gte(tasks.dueDate, today), lte(tasks.dueDate, addDays(today, DUE_SOON_DAYS)))!;
}

/**
 * Condition on `tasks` for the task list filters (CONTRACT "Task list filters"): project, status list, priority
 * list, label (`none` = no labels, ids = any of them), app type (the effective one: `none` / ids), agent (`none` = unassigned), role (the assignee's role), due date (`dueMatch`), inclusive `updatedAt` bounds and the whitespace-separated `q` terms
 * (ANDed, at most TASK_FILTER_MAX_TERMS). Archived tasks are excluded unless `includeArchived`. Deleted tasks are
 * always excluded, except with `deleted: true`, which matches only deleted tasks (archived ones included).
 * `fields` clauses (ANDed) are checked against `fieldDefs`, the project's custom fields (archived included): an
 * unknown field id matches nothing, an expression the field's type does not take is an InvalidInputError (400).
 * Values are bound parameters.
 */
export function taskFilterWhere(
  projectId: string,
  filter: TaskFilter = {},
  fieldDefs: readonly CustomField[] = [],
): SQL {
  const terms = (filter.q ?? '').split(/\s+/).filter(Boolean).slice(0, TASK_FILTER_MAX_TERMS);
  return and(
    eq(tasks.projectId, projectId),
    filter.status?.length ? inArray(tasks.status, filter.status) : undefined,
    filter.priority?.length ? inArray(tasks.priority, filter.priority) : undefined,
    filter.label === undefined ? undefined : labelMatch(filter.label),
    filter.appType === undefined ? undefined : appTypeMatch(filter.appType),
    filter.role === undefined
      ? undefined
      : sql`EXISTS (SELECT 1 FROM ${agents} WHERE ${agents.id} = ${tasks.assignedAgentId} AND ${agents.role} = ${filter.role})`,
    filter.agent === undefined
      ? undefined
      : filter.agent === 'none'
        ? isNull(tasks.assignedAgentId)
        : eq(tasks.assignedAgentId, filter.agent),
    filter.milestone === undefined
      ? undefined
      : filter.milestone === 'none'
        ? isNull(tasks.milestoneId)
        : eq(tasks.milestoneId, filter.milestone),
    filter.fields?.length ? fieldFilterMatch(filter.fields, fieldDefs) : undefined,
    filter.parent === undefined
      ? undefined
      : filter.parent === 'none'
        ? sql`(${tasks.parentId} IS NULL OR NOT EXISTS (SELECT 1 FROM ${tasks} AS par WHERE par.id = ${tasks.parentId} AND par.deleted_at IS NULL))`
        : eq(tasks.parentId, filter.parent),
    filter.epic
      ? sql`EXISTS (SELECT 1 FROM ${tasks} AS kid WHERE kid.parent_id = ${tasks.id} AND kid.deleted_at IS NULL)`
      : undefined,
    filter.sprint === undefined
      ? undefined
      : filter.sprint === 'none'
        ? isNull(tasks.sprintId)
        : filter.sprint === 'active'
          ? // No active sprint: the subquery is NULL and `=` matches nothing.
            sql`${tasks.sprintId} = (SELECT ${sprints.id} FROM ${sprints} WHERE ${sprints.projectId} = ${projectId} AND ${sprints.state} = 'active')`
          : eq(tasks.sprintId, filter.sprint),
    filter.updatedFrom ? gte(tasks.updatedAt, filter.updatedFrom) : undefined,
    filter.updatedTo ? lte(tasks.updatedAt, filter.updatedTo) : undefined,
    filter.due === undefined ? undefined : dueMatch(filter.due, filter.today),
    filter.deleted ? isNotNull(tasks.deletedAt) : liveTask,
    filter.includeArchived || filter.deleted ? undefined : isNull(tasks.archivedAt),
    ...terms.map(termMatch),
  )!;
}

// ---------------------------------------------------------------------------
// Paged task list and task index (CONTRACT "Pagination")
// ---------------------------------------------------------------------------

/** Condition on `tasks`: `orphaned` (isTaskOrphaned) in SQL: not done / in review and the assignee is marked stale. */
export const orphanedTask: SQL = and(
  notInArray(tasks.status, [...NOT_ORPHANABLE_STATUSES]),
  sql`EXISTS (SELECT 1 FROM ${agents} WHERE ${agents.id} = ${tasks.assignedAgentId} AND ${agents.staleAt} IS NOT NULL)`,
)!;

/** Condition on `tasks`: the task has `open` questions (`openQuestions > 0`, "needs input"). */
export const needsInputTask: SQL = sql`EXISTS (SELECT 1 FROM ${questions} WHERE ${questions.taskId} = ${tasks.id} AND ${questions.status} = 'open')`;

/**
 * Keyset position after the last row of a page: its sort key in `board` order (`position, createdAt, id`), in
 * `priority` order (`priority, position, createdAt, id`), in `due` order (`dueDate` asc with nulls last, then board
 * order; `d` null = the row has no due date), in `field` order (field `f`'s sort key `v` asc with nulls last, then
 * board order; see `fieldSortKey`) or in `deleted` order (`deletedAt` desc, rowid desc).
 * Opaque to clients (base64url JSON).
 */
const TaskCursorSchema = z.discriminatedUnion('k', [
  z.object({ k: z.literal('board'), p: z.number().int(), c: z.string(), i: z.string() }),
  z.object({ k: z.literal('priority'), r: PrioritySchema, p: z.number().int(), c: z.string(), i: z.string() }),
  z.object({ k: z.literal('due'), d: z.string().nullable(), p: z.number().int(), c: z.string(), i: z.string() }),
  z.object({
    k: z.literal('field'),
    f: z.string(),
    v: z.union([z.string(), z.number()]).nullable(),
    p: z.number().int(),
    c: z.string(),
    i: z.string(),
  }),
  z.object({ k: z.literal('deleted'), d: z.string(), r: z.number().int() }),
]);
type TaskCursor = z.infer<typeof TaskCursorSchema>;
export type TaskOrder = TaskCursor['k'];

const encodeTaskCursor = (c: TaskCursor): string => Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

/**
 * The cursor for `order` (`field` = the sort field of `order: 'field'`); InvalidInputError (400) when it is malformed,
 * from another order, or a field cursor of another field (or with a key of the wrong type).
 */
export function decodeTaskCursor(raw: string, order: TaskOrder, field?: SortField): TaskCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    parsed = undefined;
  }
  const cursor = TaskCursorSchema.safeParse(parsed);
  const invalid = () => new InvalidInputError('Invalid cursor: pass the nextCursor of the previous page');
  if (!cursor.success || cursor.data.k !== order) throw invalid();
  if (cursor.data.k === 'field') {
    const { f, v } = cursor.data;
    if (!field || f !== field.id || (v !== null && typeof v !== fieldSortKey(field).cursorValue)) throw invalid();
  }
  return cursor.data;
}

const taskRowid = sql<number>`${tasks}.rowid`;

/** Condition on `tasks`: rows strictly after (`position`, `createdAt`, `id`) in board order. */
const boardAfter = (c: { p: number; c: string; i: string }): SQL =>
  or(
    gt(tasks.position, c.p),
    and(eq(tasks.position, c.p), gt(tasks.createdAt, c.c)),
    and(eq(tasks.position, c.p), eq(tasks.createdAt, c.c), gt(tasks.id, c.i)),
  )!;

/** A field sort key, compared with its collation (NOCASE for text); the same expression in ORDER BY and keyset. */
function fieldSortExpr(field: SortField): SQL {
  const key = fieldSortKey(field);
  return key.collate ? sql`${key.expr} COLLATE NOCASE` : key.expr;
}

/** Condition on `tasks`: rows strictly after `cursor` in its order (`field` = the sort field of a `field` cursor). */
function afterCursor(cursor: TaskCursor, field?: SortField): SQL {
  if (cursor.k === 'deleted') {
    return or(lt(tasks.deletedAt, cursor.d), and(eq(tasks.deletedAt, cursor.d), lt(taskRowid, cursor.r)))!;
  }
  if (cursor.k === 'priority') {
    return or(gt(tasks.priority, cursor.r), and(eq(tasks.priority, cursor.r), boardAfter(cursor)))!;
  }
  if (cursor.k === 'due') {
    // Dated rows first (ascending), then the undated ones; within one date (or among the undated) board order.
    return cursor.d === null
      ? and(isNull(tasks.dueDate), boardAfter(cursor))!
      : or(gt(tasks.dueDate, cursor.d), isNull(tasks.dueDate), and(eq(tasks.dueDate, cursor.d), boardAfter(cursor)))!;
  }
  if (cursor.k === 'field') {
    // Rows with a value first (ascending), then those without; within one key (or among those without) board order.
    const key = fieldSortExpr(field!);
    return cursor.v === null
      ? and(sql`${key} IS NULL`, boardAfter(cursor))!
      : or(sql`${key} > ${cursor.v}`, sql`${key} IS NULL`, and(sql`${key} = ${cursor.v}`, boardAfter(cursor)))!;
  }
  return boardAfter(cursor);
}

const boardOrderBy = [asc(tasks.position), asc(tasks.createdAt), asc(tasks.id)];
const orderByOf = (order: TaskOrder, field?: SortField) => {
  if (order === 'field') {
    const key = fieldSortExpr(field!);
    return [sql`${key} IS NULL`, key, ...boardOrderBy];
  }
  return order === 'deleted'
    ? [desc(tasks.deletedAt), desc(taskRowid)]
    : order === 'priority'
      ? [asc(tasks.priority), ...boardOrderBy]
      : order === 'due'
        ? [sql`${tasks.dueDate} IS NULL`, asc(tasks.dueDate), ...boardOrderBy]
        : boardOrderBy;
};

/**
 * One page of the tasks matching `where` in `order` (`board` = queryTasks order; `priority` = priority first; `due` =
 * due date first, undated last; `field` = `opts.field`'s value first, tasks without one last): a lean keyset query
 * picks the page's ids (`limit` + 1 to know whether more follow), then only those rows get the list enrichment.
 * `total` counts every matching task. `opts.field` is required for (and only read by) the `field` order.
 */
export function queryTaskPage<V extends TaskListView | undefined = undefined>(
  db: Db,
  where: SQL,
  opts: { order: TaskOrder; limit: number; cursor?: TaskCursor; field?: SortField; view?: V },
): TaskPageOf<V> {
  if (opts.order === 'field' && !opts.field) throw new Error('queryTaskPage: the field order needs opts.field');
  const field = opts.order === 'field' ? opts.field : undefined;
  const total = db.select({ n: count() }).from(tasks).where(where).get()?.n ?? 0;
  const keys = db
    .select({
      id: tasks.id,
      priority: tasks.priority,
      dueDate: tasks.dueDate,
      position: tasks.position,
      createdAt: tasks.createdAt,
      deletedAt: tasks.deletedAt,
      rowid: taskRowid,
      fieldKey: field ? sql<string | number | null>`${fieldSortKey(field).expr}` : sql<null>`NULL`,
    })
    .from(tasks)
    .where(and(where, opts.cursor ? afterCursor(opts.cursor, field) : undefined))
    .orderBy(...orderByOf(opts.order, field))
    .limit(opts.limit + 1)
    .all();
  const page = keys.slice(0, opts.limit);
  const last = page.at(-1);
  const nextCursor =
    keys.length > opts.limit && last
      ? encodeTaskCursor(
          opts.order === 'deleted'
            ? { k: 'deleted', d: last.deletedAt!, r: last.rowid }
            : opts.order === 'priority'
              ? { k: 'priority', r: last.priority, p: last.position, c: last.createdAt, i: last.id }
              : opts.order === 'due'
                ? { k: 'due', d: last.dueDate, p: last.position, c: last.createdAt, i: last.id }
                : field
                  ? { k: 'field', f: field.id, v: last.fieldKey, p: last.position, c: last.createdAt, i: last.id }
                  : { k: 'board', p: last.position, c: last.createdAt, i: last.id },
        )
      : null;
  if (page.length === 0) return { items: [], nextCursor, total };
  const rows: Array<TaskListItemOf<V>> = queryTaskList(
    db,
    inArray(
      tasks.id,
      page.map((k) => k.id),
    ),
    'board',
    opts.view,
  );
  const byId = new Map(rows.map((t) => [t.id, t]));
  return { items: page.flatMap((k) => byId.get(k.id) ?? []), nextCursor, total };
}

/**
 * The project's live tasks (archived ones only with `includeArchived`) as id/key/title/status/archivedAt/priority/
 * assignedAgentId/parentId (effective: null while the parent is in the trash)/milestoneId/sprintId (null = backlog)/labelIds (label order of
 * `TaskWithCounts.labels`, one extra query)/fields (values of the live choice and boolean fields, one extra query),
 * with counts.
 */
export function taskIndexOf(db: Db, projectId: string, includeArchived = false): TaskIndex {
  const rows = db
    .select({
      id: tasks.id,
      key: taskKeySql,
      title: tasks.title,
      status: tasks.status,
      archivedAt: tasks.archivedAt,
      priority: tasks.priority,
      assignedAgentId: tasks.assignedAgentId,
      parentId: liveParent.id,
      milestoneId: tasks.milestoneId,
      sprintId: tasks.sprintId,
      orphaned: sql<number>`CASE WHEN ${orphanedTask} THEN 1 ELSE 0 END`,
      needsInput: sql<number>`CASE WHEN ${needsInputTask} THEN 1 ELSE 0 END`,
    })
    .from(tasks)
    .leftJoin(liveParent, liveParentJoin)
    .where(and(eq(tasks.projectId, projectId), liveTask, includeArchived ? undefined : isNull(tasks.archivedAt)))
    .orderBy(asc(tasks.position), asc(tasks.createdAt), asc(tasks.id))
    .all();
  const scope = and(eq(tasks.projectId, projectId), liveTask, includeArchived ? undefined : isNull(tasks.archivedAt))!;
  const labelsOf = labelsByTask(db, scope);
  const fieldsOf = fieldValuesByTask(db, scope, 'group') as Map<string, Record<string, string | boolean>>;
  const counts = {
    all: 0,
    todo: 0,
    in_progress: 0,
    in_review: 0,
    blocked: 0,
    done: 0,
    orphaned: 0,
    needsInput: 0,
    archived: 0,
  };
  for (const r of rows) {
    counts.all += 1;
    counts[r.status] += 1;
    if (r.orphaned) counts.orphaned += 1;
    if (r.needsInput) counts.needsInput += 1;
    if (r.archivedAt) counts.archived += 1;
  }
  return {
    tasks: rows.map(
      ({ id, key, title, status, archivedAt, priority, assignedAgentId, parentId, milestoneId, sprintId }) => ({
        id,
        key,
        title,
        status,
        archivedAt,
        priority,
        assignedAgentId,
        parentId: parentId ?? null,
        milestoneId: milestoneId ?? null,
        sprintId: sprintId ?? null,
        labelIds: (labelsOf.get(id) ?? []).map((l) => l.id),
        fields: fieldsOf.get(id) ?? {},
      }),
    ),
    counts,
  };
}

/** Live subtasks of a task, in board order (whether the task itself is live is up to the caller). */
export function subtasksOf(db: Db, taskId: string): Subtask[] {
  return db
    .select()
    .from(subtasks)
    .where(and(eq(subtasks.taskId, taskId), liveSubtask))
    .orderBy(asc(subtasks.position), asc(subtasks.createdAt), asc(subtasks.id))
    .all();
}

/** `TaskDetail.effort` (CONTRACT "Subtask effort"): sums over the given live subtasks; null when none has effort. */
export function effortTotals(
  subs: readonly Pick<Subtask, 'effort'>[],
  prices: Readonly<ModelPrices> = getModelPrices().prices,
): EffortTotals | null {
  const totals: EffortTotals = {
    seconds: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    measured: 0,
    withTokens: 0,
  };
  let cost = 0;
  let priced = 0;
  for (const { effort } of subs) {
    if (!effort) continue;
    totals.measured++;
    totals.seconds += effort.seconds;
    const hasTokens =
      effort.inputTokens !== undefined || effort.outputTokens !== undefined || effort.cacheReadTokens !== undefined;
    if (!hasTokens) continue;
    totals.withTokens++;
    totals.inputTokens += effort.inputTokens ?? 0;
    totals.outputTokens += effort.outputTokens ?? 0;
    totals.cacheReadTokens += effort.cacheReadTokens ?? 0;
    const p = priceForModel(prices, effort.model);
    if (p) {
      cost += effortCostUsd(effort, p.price);
      priced++;
    }
  }
  totals.costUsd = priced > 0 ? Math.round(cost * 10_000) / 10_000 : null;
  return totals.measured > 0 ? totals : null;
}

// ---------------------------------------------------------------------------
// Handoff summaries
// ---------------------------------------------------------------------------

/** Parses a stored summary (JSON text); null for none or a corrupt value (never throws). */
export function parseSummary(raw: string | null | undefined): TaskSummary | null {
  if (!raw) return null;
  try {
    const parsed = TaskSummarySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The task's stored summary column (raw JSON text or null); undefined for an unknown task. */
export function rawSummaryOf(db: Db, taskId: string): string | null | undefined {
  return db.select({ summary: tasks.summary }).from(tasks).where(eq(tasks.id, taskId)).get()?.summary;
}

/** The task's handoff summary (TaskDetail.summary). */
export function summaryOf(db: Db, taskId: string): TaskSummary | null {
  return parseSummary(rawSummaryOf(db, taskId));
}

const truncate = (text: string, max = HANDOFF_BRIEF_TEXT_MAX) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

const toBrief = (t: { id: string; title: string; status: Status }, s: TaskSummary): HandoffBrief => ({
  taskId: t.id,
  title: t.title,
  status: t.status,
  agentName: s.agentName,
  userName: s.userName,
  createdAt: s.createdAt,
  changed: truncate(s.changed),
  remaining: truncate(s.remaining),
});

const briefColumns = { id: tasks.id, title: tasks.title, status: tasks.status, summary: tasks.summary };

/**
 * Latest handoffs of a project's tasks, newest first (by summary createdAt, then rowid), texts truncated.
 * Invalid stored values are skipped. Lives here (not in the tasks service) so agents.register can use it.
 */
export function recentHandoffs(db: Db, projectId: string, limit: number): HandoffBrief[] {
  const rows = db
    .select(briefColumns)
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), liveTask, isNotNull(tasks.summary), sql`json_valid(${tasks.summary})`))
    .orderBy(desc(sql`json_extract(${tasks.summary}, '$.createdAt')`), desc(sql`${tasks}.rowid`))
    .limit(limit)
    .all();
  return rows.flatMap((r) => {
    const s = parseSummary(r.summary);
    return s ? [toBrief(r, s)] : [];
  });
}

/** Handoffs of the task's prerequisites (blockedBy order) that have one, at most `limit`, texts truncated. */
export function dependencyHandoffs(db: Db, taskId: string, limit: number): HandoffBrief[] {
  const rows = db
    .select(briefColumns)
    .from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.dependsOnTaskId))
    .where(and(eq(taskDependencies.taskId, taskId), liveTask, isNotNull(tasks.summary)))

    .orderBy(...edgeOrder)
    .all();
  return rows
    .flatMap((r) => {
      const s = parseSummary(r.summary);
      return s ? [toBrief(r, s)] : [];
    })
    .slice(0, limit);
}

/** A commit-metadata row to store: `sha` is the stored (lowercase) SHA, missing fields become null. */
export interface CommitMetaRow {
  sha: string;
  subject?: string | null;
  author?: string | null;
  authorLogin?: string | null;
  committedAt?: string | null;
  error?: string | null;
}

const COMMIT_META_RANK: Record<CommitMetaSource, number> = { manual: 1, github: 2, plugin: 3 };

/**
 * Upserts `commit_meta` rows (CONTRACT "Commit metadata"); run inside a write transaction. Precedence plugin > github >
 * manual: a row is written when none exists, or when `source` is not `manual` and ranks at least as high as the stored
 * one (plugin overwrites anything, github overwrites github and manual, manual never overwrites). A row identical to the
 * stored one is left alone. Returns the SHAs whose row was inserted or changed.
 */
export function upsertCommitMeta(
  db: Db,
  projectId: string,
  rows: readonly CommitMetaRow[],
  source: CommitMetaSource,
  now: string,
): string[] {
  const changed: string[] = [];
  for (const r of rows) {
    const sha = r.sha.trim().toLowerCase();
    const next = {
      subject: r.subject ?? null,
      author: r.author ?? null,
      authorLogin: r.authorLogin ?? null,
      committedAt: r.committedAt ? new Date(r.committedAt).toISOString() : null,
      error: r.error ?? null,
    };
    const old = db
      .select()
      .from(commitMeta)
      .where(and(eq(commitMeta.projectId, projectId), eq(commitMeta.sha, sha)))
      .get();
    if (old) {
      if (source === 'manual' || COMMIT_META_RANK[source] < COMMIT_META_RANK[old.source]) continue;
      if (
        old.source === source &&
        old.subject === next.subject &&
        old.author === next.author &&
        old.authorLogin === next.authorLogin &&
        old.committedAt === next.committedAt &&
        old.error === next.error
      ) {
        continue;
      }
      db.update(commitMeta)
        .set({ ...next, source, fetchedAt: now })
        .where(and(eq(commitMeta.projectId, projectId), eq(commitMeta.sha, sha)))
        .run();
    } else {
      db.insert(commitMeta)
        .values({ projectId, sha, ...next, source, fetchedAt: now })
        .run();
    }
    changed.push(sha);
  }
  return changed;
}

/**
 * Stored metadata of the given linked SHAs (TaskDetail.commitMeta): rows of the project whose SHA equals a linked one or
 * is a prefix of it / has it as prefix. One query on the first 7 chars, matched with `shaMatches`; order of `shas`.
 */
export function commitMetaOf(db: Db, projectId: string, shas: readonly string[]): CommitMeta[] {
  if (shas.length === 0) return [];
  const heads = [...new Set(shas.map((s) => s.slice(0, 7).toLowerCase()))];
  const rows = db
    .select()
    .from(commitMeta)
    .where(and(eq(commitMeta.projectId, projectId), inArray(sql<string>`substr(${commitMeta.sha}, 1, 7)`, heads)))
    .all();
  const seen = new Set<string>();
  const out: CommitMeta[] = [];
  for (const linked of shas) {
    for (const r of rows) {
      if (seen.has(r.sha) || !shaMatches(r.sha, linked)) continue;
      seen.add(r.sha);
      out.push({
        sha: r.sha,
        subject: r.subject,
        author: r.author,
        authorLogin: r.authorLogin,
        committedAt: r.committedAt,
        source: r.source,
        fetchedAt: r.fetchedAt,
        error: r.error,
      });
    }
  }
  return out;
}
