import {
  AWM_PROTOCOL_VERSION,
  type CustomField,
  type Estimate,
  EXPORT_FORMAT,
  EXPORT_VERSION,
  type ExportEnvelope,
  type ExportScope,
  type ExportTask,
  type ExportTaskFormat,
  type FieldValue,
  type Priority,
  type Status,
  type SubtaskStatus,
} from '@awm/shared';
import { and, asc, eq, gt, inArray, isNull, ne, or, type SQL, sql } from 'drizzle-orm';
import {
  activity,
  agents,
  appTypes,
  customFields,
  labels,
  milestones,
  noteEntries,
  sprints,
  subtasks,
  taskComments,
  taskCriteria,
  taskDependencies,
  taskDocuments,
  taskFieldValues,
  taskLabels,
  tasks,
} from '../db/schema.js';
import { serverVersion } from '../util.js';
import type { ServiceContext } from './context.js';
import { guardCell, joinList, stringifyCsv } from './csv.js';
import { taskCompletions } from './metrics.js';
import type { ProjectsService } from './projects.js';
import { decodeFieldValue, namedFieldValues } from './task-fields.js';
import { liveSubtask, liveTask, parseSummary, projectRelations, taskKeySql } from './task-queries.js';

/** Tasks read per keyset page. */
export const EXPORT_PAGE_SIZE = 200;

/** Task-level activity the status replay needs for `completedAt` (same rule as the changelog). */
const REPLAY_TYPES = ['task.created', 'task.status_changed', 'task.claimed', 'task.released', 'task.deleted'] as const;

export interface ProjectExportOptions {
  /** Default `all`. */
  scope?: ExportScope;
  /** Default true. */
  includeArchived?: boolean;
  /** Default false: include the latest version of each task-level document. */
  documents?: boolean;
}

/** Everything `buildExportTask` needs for one task (already batch-loaded, no DB access). */
export interface ExportTaskSource {
  id: string;
  /** `AWM-12`; null when the project has no key (or the task no number yet). */
  key: string | null;
  /** Ref of the parent when it is in the export's scope, else null. */
  parentRef: string | null;
  dueDate: string | null;
  title: string;
  description: string | null;
  status: Status;
  priority: Priority;
  estimate: Estimate | null;
  archivedAt: string | null;
  labels: string[];
  milestone: string | null;
  /** Refs of other exported tasks only. */
  blockedBy: string[];
  position: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  assignee: string | null;
  notes: string | null;
  noteEntries: Array<{ body: string; author: string | null; createdAt: string; subtaskIndex?: number }>;
  comments: Array<{ body: string; author: string | null; createdAt: string }>;
  /** Raw handoff JSON text of the `summary` column. */
  summary: string | null;
  files: string[];
  commits: string[];
  prs: string[];
  externalRef: string | null;
  subtasks: Array<{
    title: string;
    status: SubtaskStatus;
    estimate: Estimate | null;
    model: 'opus' | 'sonnet' | 'haiku' | null;
    notes: string | null;
    files: string[];
    commits: string[];
  }>;
  /** Acceptance criteria in position order. */
  criteria?: Array<{ text: string; done: boolean }>;
  /** Custom field values by field name (portable form); set (possibly `{}`) only when the project has fields. */
  fields?: Record<string, FieldValue>;
  /** Name of the task's sprint (null = backlog); set only when the project has sprints. */
  sprint?: string | null;
  /** Name of the task's own app type; written only when set. */
  appType?: string | null;
  /** Present only when documents were requested. */
  documents?: Array<{ name: string; content: string }>;
}

/**
 * The export shape of one task (plan 2.1). Pure; fixed key order so exports diff cleanly. A later ticket adds its
 * field here with one line (and a CSV column in `EXPORT_CSV_COLUMNS` / `exportCsvRow`).
 */
export function buildExportTask(src: ExportTaskSource): ExportTask {
  const handoff = parseSummary(src.summary);
  return {
    ref: src.id,
    key: src.key,
    title: src.title,
    description: src.description,
    status: src.status,
    priority: src.priority,
    estimate: src.estimate,
    archived: src.archivedAt !== null,
    labels: src.labels,
    milestone: src.milestone,
    blockedBy: src.blockedBy,
    parentRef: src.parentRef,
    dueDate: src.dueDate,
    position: src.position,
    createdAt: src.createdAt,
    updatedAt: src.updatedAt,
    completedAt: src.completedAt,
    assignee: src.assignee,
    notes: src.notes,
    noteEntries: src.noteEntries.map((e) => ({
      body: e.body,
      author: e.author,
      createdAt: e.createdAt,
      ...(e.subtaskIndex !== undefined ? { subtaskIndex: e.subtaskIndex } : {}),
    })),
    comments: src.comments.map((c) => ({ body: c.body, author: c.author, createdAt: c.createdAt })),
    summary: handoff ? { changed: handoff.changed, remaining: handoff.remaining } : null,
    links: { files: src.files, commits: src.commits, prs: src.prs },
    externalRef: src.externalRef,
    subtasks: src.subtasks.map((s) => ({
      title: s.title,
      status: s.status,
      estimate: s.estimate,
      model: s.model,
      notes: s.notes,
      files: s.files,
      commits: s.commits,
    })),
    criteria: (src.criteria ?? []).map((c) => ({ text: c.text, done: c.done })),
    ...(src.fields ? { fields: src.fields } : {}),
    ...(src.sprint !== undefined ? { sprint: src.sprint } : {}),
    ...(src.appType ? { appType: src.appType } : {}),
    ...(src.documents ? { documents: src.documents } : {}),
  };
}

/** Base CSV columns, stable order (plan 2.3); later columns are appended after these. */
export const EXPORT_CSV_COLUMNS = [
  'ref',
  'title',
  'description',
  'status',
  'priority',
  'estimate',
  'labels',
  'milestone',
  'blocked_by',
  'archived',
  'assignee',
  'created_at',
  'updated_at',
  'completed_at',
  'subtasks',
  'notes',
  'summary_changed',
  'summary_remaining',
  'files',
  'commits',
  'prs',
  'external_ref',
  // Appended by later tickets (never reordered): task keys, parent tasks, due dates.
  'key',
  'parent',
  'due_date',
  // Acceptance criteria: `[x] text; [ ] text` (joinList escaping), appended after the base columns.
  'criteria',
] as const;

/** Extra CSV columns a ticket appends after the base ones (`exportCsvHeader` / `exportCsvRow`). */
export interface ExportCsvExtras {
  /** One `sprint` column right after the base ones (before the `field:` columns). */
  sprint?: boolean;
  /** Names of the custom fields (definition order): one `field:<name>` column each. */
  fieldNames?: readonly string[];
}

const SUBTASK_MARK: Record<string, string> = { todo: ' ', in_progress: '~', done: 'x', blocked: '!' };

/** One CSV row (cells in `EXPORT_CSV_COLUMNS` order) of an export task; text cells are spreadsheet-guarded. */
export function exportCsvRow(t: ExportTask, extras: ExportCsvExtras = {}): string[] {
  const g = guardCell;
  const list = (items: readonly string[] | undefined) => g(joinList(items ?? []));
  return [
    g(t.ref),
    g(t.title),
    g(t.description ?? ''),
    t.status,
    t.priority ?? '',
    t.estimate === null || t.estimate === undefined ? '' : String(t.estimate),
    list(t.labels),
    g(t.milestone ?? ''),
    list(t.blockedBy),
    t.archived ? 'true' : 'false',
    g(t.assignee ?? ''),
    t.createdAt ?? '',
    t.updatedAt ?? '',
    t.completedAt ?? '',
    g((t.subtasks ?? []).map((s) => `[${SUBTASK_MARK[s.status ?? 'todo'] ?? ' '}] ${s.title}`).join('\n')),
    g(t.notes ?? ''),
    g(t.summary?.changed ?? ''),
    g(t.summary?.remaining ?? ''),
    list(t.links?.files),
    list(t.links?.commits),
    list(t.links?.prs),
    g(t.externalRef ?? ''),
    g(t.key ?? ''),
    g(t.parentRef ?? ''),
    t.dueDate ?? '',
    list((t.criteria ?? []).map((c) => `[${c.done ? 'x' : ' '}] ${c.text}`)),
    // Appended columns, same order as `exportCsvHeader`: sprint, then custom fields.
    ...(extras.sprint ? [g(t.sprint ?? '')] : []),
    ...(extras.fieldNames ?? []).map((name) => fieldCell(t.fields?.[name])),
  ];
}

/** One `field:<name>` cell: lists joined like the other list cells, booleans `true` / `false`, text guarded. */
function fieldCell(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return guardCell(joinList(v.map(String)));
  if (typeof v === 'string') return guardCell(v);
  return String(v);
}

/** CSV header row text. */
export function exportCsvHeader(extras: ExportCsvExtras = {}): string {
  return stringifyCsv([
    [
      ...EXPORT_CSV_COLUMNS,
      ...(extras.sprint ? ['sprint'] : []),
      ...(extras.fieldNames ?? []).map((n) => `field:${n}`),
    ],
  ]);
}

/** The custom field definitions of a project (archived included), in position order. */
export type ExportFieldDefs = CustomField[];

/** Sprint names by id when the project has sprints (any state), else null (no `sprint` keys / column). */
type SprintNames = ReadonlyMap<string, string> | null;

type SprintRow = typeof sprints.$inferSelect;

export interface ExportRefs {
  project: { id: string; name: string; key: string | null };
  /** Ids (refs) of the tasks in scope, in export order. */
  ids: string[];
  counts: { tasks: number; subtasks: number };
}

export type ProjectExportService = ReturnType<typeof createProjectExportService>;

/** Read-only full task export (CONTRACT "Export and import"): no activity rows, no events. */
export function createProjectExportService(ctx: ServiceContext, deps: { projects: ProjectsService }) {
  const { db } = ctx;

  function scopeWhere(projectId: string, opts: ProjectExportOptions): SQL | undefined {
    const scope = opts.scope ?? 'all';
    return and(
      eq(tasks.projectId, projectId),
      liveTask,
      scope === 'open' ? ne(tasks.status, 'done') : scope === 'done' ? eq(tasks.status, 'done') : undefined,
      (opts.includeArchived ?? true) ? undefined : isNull(tasks.archivedAt),
    );
  }

  /** The refs in scope (one query) and the counts; NotFoundError for an unknown project (before any streaming). */
  function refs(projectId: string, opts: ProjectExportOptions = {}): ExportRefs {
    const project = deps.projects.mustGet(projectId);
    const where = scopeWhere(projectId, opts);
    const ids = db
      .select({ id: tasks.id })
      .from(tasks)
      .where(where)
      .orderBy(asc(tasks.position), asc(tasks.id))
      .all()
      .map((r) => r.id);
    const subtaskCount =
      db
        .select({ n: sql<number>`count(*)` })
        .from(subtasks)
        .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
        .where(and(where, liveSubtask))
        .get()?.n ?? 0;
    return {
      project: { id: project.id, name: project.name, key: project.key ?? null },
      ids,
      counts: { tasks: ids.length, subtasks: subtaskCount },
    };
  }

  /** Reads one keyset page `(position, id) > cursor` and builds its export tasks with per-page batch maps. */
  function readPage(
    projectId: string,
    opts: ProjectExportOptions,
    inScope: ReadonlySet<string>,
    defs: ExportFieldDefs,
    sprintNames: SprintNames,
    cursor: { position: number; id: string } | null,
  ): ExportTask[] {
    const where = and(
      scopeWhere(projectId, opts),
      cursor
        ? or(gt(tasks.position, cursor.position), and(eq(tasks.position, cursor.position), gt(tasks.id, cursor.id)))
        : undefined,
    );
    const rows = db
      .select({
        id: tasks.id,
        title: tasks.title,
        description: tasks.description,
        status: tasks.status,
        priority: tasks.priority,
        estimate: tasks.estimate,
        archivedAt: tasks.archivedAt,
        position: tasks.position,
        createdAt: tasks.createdAt,
        updatedAt: tasks.updatedAt,
        notes: tasks.notes,
        summary: tasks.summary,
        files: tasks.files,
        commits: tasks.commits,
        prs: tasks.prs,
        externalRef: tasks.externalRef,
        parentId: tasks.parentId,
        dueDate: tasks.dueDate,
        key: taskKeySql,
        milestone: milestones.name,
        sprintId: tasks.sprintId,
        assignee: agents.name,
        appType: appTypes.name,
      })
      .from(tasks)
      .leftJoin(milestones, eq(milestones.id, tasks.milestoneId))
      .leftJoin(appTypes, eq(appTypes.id, tasks.appTypeId))
      .leftJoin(agents, eq(agents.id, tasks.assignedAgentId))
      .where(where)
      .orderBy(asc(tasks.position), asc(tasks.id))
      .limit(EXPORT_PAGE_SIZE)
      .all();
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);

    const labelMap = new Map<string, string[]>();
    for (const r of db
      .select({ taskId: taskLabels.taskId, name: labels.name })
      .from(taskLabels)
      .innerJoin(labels, eq(labels.id, taskLabels.labelId))
      .where(inArray(taskLabels.taskId, ids))
      .orderBy(asc(labels.name), asc(labels.id))
      .all()) {
      const l = labelMap.get(r.taskId);
      if (l) l.push(r.name);
      else labelMap.set(r.taskId, [r.name]);
    }

    const depMap = new Map<string, string[]>();
    for (const r of db
      .select({ taskId: taskDependencies.taskId, dep: taskDependencies.dependsOnTaskId })
      .from(taskDependencies)
      .where(inArray(taskDependencies.taskId, ids))
      .orderBy(asc(taskDependencies.createdAt), asc(sql`${taskDependencies}.rowid`))
      .all()) {
      if (!inScope.has(r.dep)) continue;
      const l = depMap.get(r.taskId);
      if (l) l.push(r.dep);
      else depMap.set(r.taskId, [r.dep]);
    }

    const subRows = db
      .select({
        id: subtasks.id,
        taskId: subtasks.taskId,
        title: subtasks.title,
        status: subtasks.status,
        estimate: subtasks.estimate,
        model: subtasks.model,
        notes: subtasks.notes,
        files: subtasks.files,
        commits: subtasks.commits,
      })
      .from(subtasks)
      .where(and(inArray(subtasks.taskId, ids), liveSubtask))
      .orderBy(asc(subtasks.position), asc(subtasks.createdAt), asc(subtasks.id))
      .all();
    const subMap = new Map<string, typeof subRows>();
    const subIndex = new Map<string, number>();
    for (const s of subRows) {
      let l = subMap.get(s.taskId);
      if (!l) subMap.set(s.taskId, (l = []));
      subIndex.set(s.id, l.length);
      l.push(s);
    }

    const commentMap = new Map<string, ExportTaskSource['comments']>();
    for (const c of db
      .select({
        taskId: taskComments.taskId,
        body: taskComments.body,
        agentName: taskComments.agentName,
        userName: taskComments.userName,
        createdAt: taskComments.createdAt,
      })
      .from(taskComments)
      .where(and(inArray(taskComments.taskId, ids), isNull(taskComments.deletedAt)))
      .orderBy(asc(taskComments.createdAt), asc(sql`${taskComments}.rowid`))
      .all()) {
      const l = commentMap.get(c.taskId) ?? [];
      l.push({ body: c.body, author: c.agentName ?? c.userName ?? null, createdAt: c.createdAt });
      commentMap.set(c.taskId, l);
    }

    const criteriaMap = new Map<string, Array<{ text: string; done: boolean }>>();
    for (const c of db
      .select({ taskId: taskCriteria.taskId, text: taskCriteria.text, done: taskCriteria.done })
      .from(taskCriteria)
      .where(inArray(taskCriteria.taskId, ids))
      .orderBy(asc(taskCriteria.position), asc(taskCriteria.createdAt), asc(taskCriteria.id))
      .all()) {
      const l = criteriaMap.get(c.taskId);
      if (l) l.push({ text: c.text, done: c.done });
      else criteriaMap.set(c.taskId, [{ text: c.text, done: c.done }]);
    }

    const entryMap = new Map<string, ExportTaskSource['noteEntries']>();
    for (const e of db
      .select({
        taskId: noteEntries.taskId,
        subtaskId: noteEntries.subtaskId,
        body: noteEntries.body,
        agentName: noteEntries.agentName,
        userName: noteEntries.userName,
        createdAt: noteEntries.createdAt,
      })
      .from(noteEntries)
      .where(inArray(noteEntries.taskId, ids))
      .orderBy(asc(noteEntries.createdAt), asc(sql`${noteEntries}.rowid`))
      .all()) {
      let subtaskIndex: number | undefined;
      if (e.subtaskId !== null) {
        subtaskIndex = subIndex.get(e.subtaskId);
        if (subtaskIndex === undefined) continue; // subtask in the trash
      }
      const entry = {
        body: e.body,
        author: e.agentName ?? e.userName,
        createdAt: e.createdAt,
        ...(subtaskIndex !== undefined ? { subtaskIndex } : {}),
      };
      const l = entryMap.get(e.taskId);
      if (l) l.push(entry);
      else entryMap.set(e.taskId, [entry]);
    }

    const docMap = new Map<string, Array<{ name: string; content: string }>>();
    if (opts.documents) {
      for (const d of db
        .select({ taskId: taskDocuments.taskId, name: taskDocuments.name, content: taskDocuments.content })
        .from(taskDocuments)
        .where(and(inArray(taskDocuments.taskId, ids), isNull(taskDocuments.subtaskId)))
        .orderBy(asc(taskDocuments.name), asc(taskDocuments.id))
        .all()) {
        const l = docMap.get(d.taskId);
        if (l) l.push({ name: d.name, content: d.content });
        else docMap.set(d.taskId, [{ name: d.name, content: d.content }]);
      }
    }

    // Custom field values of the page (archived fields' too), by task then field id; only when the project has fields.
    const valueMap = new Map<string, Record<string, FieldValue>>();
    if (defs.length > 0) {
      const types = new Map(defs.map((f) => [f.id, f.type]));
      for (const r of db
        .select({
          taskId: taskFieldValues.taskId,
          fieldId: taskFieldValues.fieldId,
          valueText: taskFieldValues.valueText,
          valueNum: taskFieldValues.valueNum,
          valueJson: taskFieldValues.valueJson,
        })
        .from(taskFieldValues)
        .where(inArray(taskFieldValues.taskId, ids))
        .all()) {
        const type = types.get(r.fieldId);
        if (!type) continue;
        const v = decodeFieldValue(type, r);
        if (v === null) continue;
        const rec = valueMap.get(r.taskId) ?? {};
        rec[r.fieldId] = v;
        valueMap.set(r.taskId, rec);
      }
    }

    // completedAt: the latest transition to done of tasks that are done now (the metrics completion rule); legacy
    // rows without activity fall back to createdAt like the changelog.
    const doneRows = rows.filter((r) => r.status === 'done');
    const completions =
      doneRows.length === 0
        ? new Map<string, { at: string }>()
        : taskCompletions({
            rows: db
              .select({
                type: activity.type,
                taskId: activity.taskId,
                subtaskId: activity.subtaskId,
                agentId: activity.agentId,
                agentName: activity.agentName,
                payload: activity.payload,
                createdAt: activity.createdAt,
              })
              .from(activity)
              .where(
                and(
                  inArray(
                    activity.taskId,
                    doneRows.map((r) => r.id),
                  ),
                  isNull(activity.subtaskId),
                  inArray(activity.type, [...REPLAY_TYPES]),
                ),
              )
              .orderBy(asc(activity.createdAt), asc(sql`rowid`))
              .all(),
            tasks: doneRows.map((r) => ({
              id: r.id,
              title: r.title,
              status: r.status,
              createdAt: r.createdAt,
              archivedAt: r.archivedAt,
            })),
          });

    return rows.map((r) =>
      buildExportTask({
        ...r,
        parentRef: r.parentId !== null && inScope.has(r.parentId) ? r.parentId : null,
        labels: labelMap.get(r.id) ?? [],
        blockedBy: depMap.get(r.id) ?? [],
        completedAt: r.status === 'done' ? (completions.get(r.id)?.at ?? r.createdAt) : null,
        noteEntries: entryMap.get(r.id) ?? [],
        comments: commentMap.get(r.id) ?? [],
        subtasks: subMap.get(r.id) ?? [],
        criteria: criteriaMap.get(r.id) ?? [],
        ...(defs.length > 0 ? { fields: namedFieldValues(defs, valueMap.get(r.id)) } : {}),
        ...(sprintNames ? { sprint: (r.sprintId && sprintNames.get(r.sprintId)) || null } : {}),
        ...(opts.documents ? { documents: docMap.get(r.id) ?? [] } : {}),
      }),
    );
  }

  /** Lazily reads the tasks page by page (keyset on `(position, id)`); not a snapshot across pages. */
  function* tasksIn(
    projectId: string,
    opts: ProjectExportOptions,
    inScope: ReadonlySet<string>,
    defs: ExportFieldDefs,
    sprintNames: SprintNames,
  ): Generator<ExportTask> {
    let cursor: { position: number; id: string } | null = null;
    for (;;) {
      const page = readPage(projectId, opts, inScope, defs, sprintNames, cursor);
      yield* page;
      if (page.length < EXPORT_PAGE_SIZE) return;
      const last = page[page.length - 1]!;
      cursor = { position: last.position ?? 0, id: last.ref };
    }
  }

  /** The project's field definitions, read once per export. */
  function readFieldDefs(projectId: string): ExportFieldDefs {
    return db
      .select()
      .from(customFields)
      .where(eq(customFields.projectId, projectId))
      .orderBy(asc(customFields.position), asc(customFields.id))
      .all()
      .map((row) => ({ ...row, options: row.options ?? [] }) as CustomField);
  }

  /** The project's sprints (all states), ordered by start date then name; read once per export. */
  function readSprints(projectId: string): SprintRow[] {
    return db
      .select()
      .from(sprints)
      .where(eq(sprints.projectId, projectId))
      .orderBy(asc(sprints.startDate), asc(sprints.name), asc(sprints.id))
      .all();
  }

  /** Envelope without `tasks` (key order fixed). */
  function head(
    projectId: string,
    opts: ProjectExportOptions,
    r: ExportRefs,
    nowMs: number,
    defs: ExportFieldDefs,
    sprintRows: SprintRow[],
  ): Omit<ExportEnvelope, 'tasks'> {
    const inScope = new Set(r.ids);
    const projectLabels = db
      .select({ name: labels.name, color: labels.color })
      .from(labels)
      .where(eq(labels.projectId, projectId))
      .orderBy(asc(labels.name), asc(labels.id))
      .all();
    const projectMilestones = db
      .select({
        name: milestones.name,
        description: milestones.description,
        dueDate: milestones.dueDate,
        appType: appTypes.name,
      })
      .from(milestones)
      .leftJoin(appTypes, eq(appTypes.id, milestones.appTypeId))
      .where(eq(milestones.projectId, projectId))
      .orderBy(asc(milestones.name), asc(milestones.id))
      .all()
      // `appType` only when set, so exports of projects without app types stay as before.
      .map(({ appType, ...m }) => (appType ? { ...m, appType } : m));
    const projectAppTypes = db
      .select({ name: appTypes.name, color: appTypes.color })
      .from(appTypes)
      .where(eq(appTypes.projectId, projectId))
      .orderBy(asc(appTypes.name), asc(appTypes.id))
      .all();
    return {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exportedAt: new Date(nowMs).toISOString(),
      generator: { name: 'awm', version: serverVersion(), protocolVersion: AWM_PROTOCOL_VERSION },
      project: r.project,
      scope: opts.scope ?? 'all',
      includeArchived: opts.includeArchived ?? true,
      counts: r.counts,
      labels: projectLabels,
      milestones: projectMilestones,
      relations: projectRelations(db, projectId)
        .filter((e) => inScope.has(e.taskId) && inScope.has(e.relatedTaskId))
        .map((e) => ({ from: e.taskId, to: e.relatedTaskId, kind: e.kind })),
      // New top-level keys are appended here, right before `tasks`; omitted when empty (old exports stay identical).
      ...(defs.length > 0
        ? {
            customFields: defs.map((f) => ({
              name: f.name,
              type: f.type,
              options: f.options.map((o) => ({ name: o.name, color: o.color })),
              required: f.required,
              onCard: f.onCard,
              inList: f.inList,
              filterable: f.filterable,
              archived: f.archivedAt !== null,
            })),
          }
        : {}),
      ...(sprintRows.length > 0
        ? {
            sprints: sprintRows.map((x) => ({
              name: x.name,
              goal: x.goal,
              startDate: x.startDate,
              endDate: x.endDate,
              state: x.state,
            })),
          }
        : {}),
      ...(projectAppTypes.length > 0 ? { appTypes: projectAppTypes } : {}),
    };
  }

  /**
   * The export as text pieces: JSON (envelope head with counts, `tasks` array last, 2-space indent) or CSV (header +
   * one row per task). Pass the `refs` result so the caller can fail with 404 before streaming.
   */
  function* chunks(
    projectId: string,
    format: ExportTaskFormat,
    opts: ProjectExportOptions = {},
    resolved: ExportRefs = refs(projectId, opts),
    nowMs: number = Date.now(),
  ): Generator<string> {
    const inScope = new Set(resolved.ids);
    const defs = readFieldDefs(projectId);
    const sprintRows = readSprints(projectId);
    const sprintNames: SprintNames = sprintRows.length > 0 ? new Map(sprintRows.map((x) => [x.id, x.name])) : null;
    if (format === 'csv') {
      const csvExtras: ExportCsvExtras = {
        ...(sprintNames ? { sprint: true } : {}),
        fieldNames: defs.map((f) => f.name),
      };
      yield exportCsvHeader(csvExtras);
      for (const t of tasksIn(projectId, opts, inScope, defs, sprintNames))
        yield stringifyCsv([exportCsvRow(t, csvExtras)]);
      return;
    }
    const text = JSON.stringify(head(projectId, opts, resolved, nowMs, defs, sprintRows), null, 2);
    yield `${text.slice(0, -2)},\n  "tasks": [`;
    let first = true;
    for (const t of tasksIn(projectId, opts, inScope, defs, sprintNames)) {
      const body = JSON.stringify(t, null, 2).replace(/^/gm, '    ');
      yield `${first ? '\n' : ',\n'}${body}`;
      first = false;
    }
    yield first ? ']\n}\n' : '\n  ]\n}\n';
  }

  /** Whole export as one string (CLI, tests). */
  function render(
    projectId: string,
    format: ExportTaskFormat,
    opts: ProjectExportOptions = {},
    nowMs?: number,
  ): string {
    return [...chunks(projectId, format, opts, undefined, nowMs)].join('');
  }

  return { refs, chunks, render };
}
