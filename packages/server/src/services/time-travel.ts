import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  type ActivityType,
  type CustomField,
  type FieldType,
  type FieldValue,
  isDodStatus,
  type Links,
  type Priority,
  type ProjectRestoredWebhookData,
  RESTORE_AFFECTED_TASKS_MAX,
  type RestoreBoardResult,
  type RestoreKindCounts,
  type RestoreLiveTask,
  type Status,
  type SubtaskStatus,
  type TaskLabelRef,
  TIME_TRAVEL_SUBTASK_FIELDS,
  TIME_TRAVEL_TASK_FIELDS,
  TIME_TRAVEL_UNRECOVERABLE_MAX,
  type TimeTravelBoard,
  type TimeTravelSubtaskField,
  type TimeTravelTaskField,
  type TimeTravelUnrecoverable,
} from '@awm/shared';
import Database from 'better-sqlite3';
import { and, asc, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { backupDb, backupDir, timestampForFile, uniquePath } from '../db/maintenance.js';
import {
  activity,
  agents,
  customFields,
  labels,
  milestones,
  subtasks,
  taskDependencies,
  taskFieldValues,
  taskLabels,
  tasks,
} from '../db/schema.js';
import { ConflictError } from '../errors.js';
import { now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { ServiceContext } from './context.js';
import type { FieldsService } from './fields.js';
import { diffLinks } from './links.js';
import type { MessagesService } from './messages.js';
import { type NoteVersionsService, undoData } from './note-versions.js';
import type { ProjectsService } from './projects.js';
import type { QuestionsService } from './questions.js';
import { REPLAY_MAX_AGE_MS } from './replay.js';
import { emitTaskChanged } from './task-events.js';
import {
  applyFieldChanges,
  decodeFieldValue,
  type FieldChange,
  fieldDiffPayload,
  sameFieldValue,
  storedFieldValues,
} from './task-fields.js';
import { dependentIds } from './task-queries.js';
import { dodOnStatusChange, dodSummary } from './tasks.js';

// Time travel (CONTRACT "Time travel"): the board of a project at a past moment, rebuilt by undoing the activity
// log backwards from the current database, and a restore that writes that state back.

export interface SubtaskState {
  id: string;
  taskId: string;
  createdAt: string;
  title: string;
  status: string;
  notes: string | null;
  position: number;
  deleted: boolean;
  files: string[];
  commits: string[];
  /** Fields whose value cannot be recovered (a legacy row without the replaced value was undone). */
  unknown: Set<TimeTravelSubtaskField>;
}

export interface TaskState {
  id: string;
  createdAt: string;
  title: string;
  description: string | null;
  status: string;
  assignedAgentId: string | null;
  notes: string | null;
  position: number;
  milestoneId: string | null;
  archived: boolean;
  deleted: boolean;
  files: string[];
  commits: string[];
  /** Linked pull request URLs (task-level only). */
  prs: string[];
  /** Every prerequisite edge (edges to deleted tasks included), sorted. */
  blockedBy: string[];
  priority: string;
  /** Label ids, sorted. */
  labels: string[];
  /** Stored custom field values of the project's live (not archived) fields, by field id (keys sorted; unset = absent). */
  fields: Record<string, FieldValue>;
  subtasks: Map<string, SubtaskState>;
  unknown: Set<TimeTravelTaskField>;
}

/** The project's tasks (deleted and archived ones included) with their subtasks, by id. */
export type BoardState = Map<string, TaskState>;

/** One activity row as the undo needs it. */
export interface UndoRow {
  type: ActivityType;
  taskId: string | null;
  subtaskId: string | null;
  agentId: string | null;
  payload: Record<string, unknown>;
}

/** Activity types that change tracked task / subtask state; the undo skips every other type. */
export const UNDO_TYPES = [
  'task.created',
  'task.updated',
  'task.status_changed',
  'task.deleted',
  'task.restored',
  'task.claimed',
  'task.released',
  'task.archived',
  'task.unarchived',
  'task.dependencies_changed',
  'links.changed',
  'subtask.created',
  'subtask.updated',
  'subtask.status_changed',
  'subtask.deleted',
  'subtask.restored',
  'milestone.deleted',
  'label.deleted',
  'field.updated',
] as const satisfies readonly ActivityType[];

/**
 * Fields a `task.updated` / `subtask.updated` row may carry in `before` (`labels` = the label ids, sorted). Not tracked
 * (planning metadata, CONTRACT "Time travel"): `estimate` and `sprintId`; their rows are skipped.
 */
const UPDATED_TASK_FIELDS = [
  'title',
  'description',
  'notes',
  'assignedAgentId',
  'milestoneId',
  'position',
  'priority',
  'labels',
] as const;
const UPDATED_SUBTASK_FIELDS = ['title', 'notes', 'position'] as const;

const sorted = (ids: Iterable<string>) => [...new Set(ids)].sort();
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
/** `values` with its keys sorted: the canonical form of `TaskState.fields` (compared and hashed as JSON). */
const canonFields = (values: Record<string, FieldValue>): Record<string, FieldValue> =>
  Object.fromEntries(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const isFieldValue = (v: unknown): v is FieldValue =>
  typeof v === 'string' ||
  typeof v === 'number' ||
  typeof v === 'boolean' ||
  (Array.isArray(v) && v.every((x) => typeof x === 'string'));

/** Reads the project's current state: the starting point of the undo, and "now" of every diff. */
export function loadBoardState(db: Db, projectId: string): BoardState {
  const state: BoardState = new Map();
  for (const t of db.select().from(tasks).where(eq(tasks.projectId, projectId)).all()) {
    state.set(t.id, {
      id: t.id,
      createdAt: t.createdAt,
      title: t.title,
      description: t.description,
      status: t.status,
      assignedAgentId: t.assignedAgentId,
      notes: t.notes,
      position: t.position,
      milestoneId: t.milestoneId,
      archived: t.archivedAt !== null,
      deleted: t.deletedAt !== null,
      files: [...t.files],
      commits: [...t.commits],
      prs: [...t.prs],
      blockedBy: [],
      priority: t.priority,
      labels: [],
      fields: {},
      subtasks: new Map(),
      unknown: new Set(),
    });
  }
  const subRows = db
    .select({ sub: subtasks })
    .from(subtasks)
    .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
    .where(eq(tasks.projectId, projectId))
    .all();
  for (const { sub } of subRows) {
    state.get(sub.taskId)?.subtasks.set(sub.id, {
      id: sub.id,
      taskId: sub.taskId,
      createdAt: sub.createdAt,
      title: sub.title,
      status: sub.status,
      notes: sub.notes,
      position: sub.position,
      deleted: sub.deletedAt !== null,
      files: [...sub.files],
      commits: [...sub.commits],
      unknown: new Set(),
    });
  }
  const edges = db
    .select({ taskId: taskDependencies.taskId, dependsOn: taskDependencies.dependsOnTaskId })
    .from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.taskId))
    .where(eq(tasks.projectId, projectId))
    .all();
  for (const e of edges) state.get(e.taskId)?.blockedBy.push(e.dependsOn);
  const tagged = db
    .select({ taskId: taskLabels.taskId, labelId: taskLabels.labelId })
    .from(taskLabels)
    .innerJoin(tasks, eq(tasks.id, taskLabels.taskId))
    .where(eq(tasks.projectId, projectId))
    .all();
  for (const l of tagged) state.get(l.taskId)?.labels.push(l.labelId);
  // Values of live (not archived) fields only: archived fields hide their values, deleted ones took them along.
  const values = db
    .select({
      taskId: taskFieldValues.taskId,
      fieldId: taskFieldValues.fieldId,
      type: customFields.type,
      valueText: taskFieldValues.valueText,
      valueNum: taskFieldValues.valueNum,
      valueJson: taskFieldValues.valueJson,
    })
    .from(taskFieldValues)
    .innerJoin(tasks, eq(tasks.id, taskFieldValues.taskId))
    .innerJoin(customFields, eq(customFields.id, taskFieldValues.fieldId))
    .where(and(eq(tasks.projectId, projectId), isNull(customFields.archivedAt)))
    .all();
  for (const v of values) {
    const value = decodeFieldValue(v.type, v);
    const t = state.get(v.taskId);
    if (t && value !== null) t.fields[v.fieldId] = value;
  }
  for (const t of state.values()) {
    t.blockedBy = sorted(t.blockedBy);
    t.labels = sorted(t.labels);
    t.fields = canonFields(t.fields);
  }
  return state;
}

type Unknowing = { unknown: Set<string> };

/** Sets `field` from `before` when it carries it (clearing the unknown mark), else marks the field unknown. */
function undoField(target: Unknowing, field: string, before: Record<string, unknown> | undefined): void {
  if (before && Object.hasOwn(before, field)) {
    (target as unknown as Record<string, unknown>)[field] = before[field] ?? null;
    target.unknown.delete(field);
  } else {
    target.unknown.add(field);
  }
}

/** Undoes a move: `positions` (old position per renumbered row); a legacy move without it makes every position unknown. */
function undoPositions(rows: Map<string, { position: number } & Unknowing>, payload: Record<string, unknown>): void {
  const positions = payload.positions;
  if (!isRecord(positions)) {
    for (const row of rows.values()) row.unknown.add('position');
    return;
  }
  for (const [id, pos] of Object.entries(positions)) {
    const row = rows.get(id);
    if (row && typeof pos === 'number') {
      row.position = pos;
      row.unknown.delete('position');
    }
  }
}

/** Undoes the sibling positions of a move whose moved row is gone (purged); a legacy one makes them unknown. */
function undoOrphanMove(rows: Map<string, { position: number } & Unknowing>, payload: Record<string, unknown>): void {
  // A PATCH of `position` (`before.position`, no `positions`) moved only the purged row itself.
  const patched =
    isRecord(payload.before) && Object.hasOwn(payload.before, 'position') && payload.positions === undefined;
  const isMove =
    payload.positions !== undefined || payload.position !== undefined || strings(payload.changed).includes('position');
  if (isMove && !patched) undoPositions(rows, payload);
}

type LinkKey = 'files' | 'commits' | 'prs';

/**
 * Undoes a `links.changed` row, list by list: `before` when it carries the list (`files` / `commits` always; `prs` only
 * when the row changed the task's PRs), else the set difference of `added` / `removed` (legacy rows; a removal loses
 * the order). Subtasks have no `prs`.
 */
function undoLinks(
  target: { files: string[]; commits: string[]; prs?: string[] } & Unknowing,
  payload: Record<string, unknown>,
): void {
  const before = isRecord(payload.before) ? payload.before : undefined;
  const added = isRecord(payload.added) ? payload.added : {};
  const removed = isRecord(payload.removed) ? payload.removed : {};
  const keys: LinkKey[] = target.prs ? ['files', 'commits', 'prs'] : ['files', 'commits'];
  for (const key of keys) {
    if (before && Object.hasOwn(before, key)) {
      target[key] = strings(before[key]);
      target.unknown.delete(key);
      continue;
    }
    const gone = strings(removed[key]);
    const fresh = strings(added[key]);
    target[key] = [...(target[key] ?? []).filter((x) => !fresh.includes(x)), ...gone];
    if (gone.length > 0) target.unknown.add(key);
  }
}

/** Text of a note version by id (undefined when pruned / purged). */
export type NoteBodyLookup = (versionId: string) => string | undefined;

/** Undoes a `task.updated` / `subtask.updated` row on `target` (`siblings` = its ordering scope). */
function undoUpdated(
  target: Unknowing,
  siblings: Map<string, { position: number } & Unknowing>,
  fields: readonly string[],
  payload: Record<string, unknown>,
  noteBody: NoteBodyLookup,
): void {
  const changed = strings(payload.changed);
  let before = isRecord(payload.before) ? payload.before : undefined;
  // Replaced non-blank notes are referenced by their note version (notes text is never in the activity log).
  if (
    changed.includes('notes') &&
    typeof payload.notesVersionId === 'string' &&
    !(before && Object.hasOwn(before, 'notes'))
  ) {
    const body = noteBody(payload.notesVersionId);
    if (body !== undefined) before = { ...before, notes: body };
  }
  for (const field of fields) {
    if (!changed.includes(field)) continue;
    // A move carries `positions` (siblings included); a PATCH of `position` carries `before.position`.
    if (field === 'position' && !(before && Object.hasOwn(before, 'position'))) undoPositions(siblings, payload);
    else undoField(target, field, before);
  }
}

/** Puts a replaced custom field value back on `task` (null / not a value = unset); fields not in `live` are ignored. */
function undoFieldValue(task: TaskState, fieldId: string, value: unknown, live: ReadonlySet<string> | undefined): void {
  if (live && !live.has(fieldId)) return;
  const next = { ...task.fields };
  if (isFieldValue(value) && !(Array.isArray(value) && value.length === 0)) next[fieldId] = value;
  else delete next[fieldId];
  task.fields = canonFields(next);
}

/**
 * Undoes `rows` (newest first) on `state` in place. Rows about tasks / subtasks missing from the state (purged, or
 * detached by `awm purge`) are skipped. Afterwards edges to tasks outside the state are dropped. `noteBody` resolves
 * the `notesVersionId` of replaced notes (none: such notes become unknown). `liveFieldIds` = the project's live (not
 * archived) custom fields: values of other fields are never put back (undefined: every field counts).
 */
export function undoActivity(
  state: BoardState,
  rows: Iterable<UndoRow>,
  noteBody: NoteBodyLookup = () => undefined,
  liveFieldIds?: ReadonlySet<string>,
): void {
  for (const r of rows) {
    const p = r.payload;
    if (r.type === 'field.updated') {
      // An option removal cleared values without a task row: `before.values` holds the replaced value per task.
      const before = isRecord(p.before) && isRecord(p.before.values) ? p.before.values : undefined;
      if (before && typeof p.fieldId === 'string') {
        for (const [taskId, value] of Object.entries(before)) {
          const t = state.get(taskId);
          if (t) undoFieldValue(t, p.fieldId, value, liveFieldIds);
        }
      } else if (typeof p.fieldId !== 'string' && strings(p.removedOptions).length > 0) {
        // Legacy row (no `fieldId`, no undo data): any task may have lost a value.
        for (const t of state.values()) t.unknown.add('fields');
      }
      continue;
    }
    if (r.type === 'milestone.deleted') {
      if (typeof p.milestoneId === 'string' && Array.isArray(p.taskIds)) {
        for (const id of strings(p.taskIds)) {
          const t = state.get(id);
          if (!t) continue;
          t.milestoneId = p.milestoneId;
          t.unknown.delete('milestoneId');
        }
      } else {
        // Legacy row: any task without a milestone may have lost this one.
        for (const t of state.values()) if (t.milestoneId === null) t.unknown.add('milestoneId');
      }
      continue;
    }
    if (r.type === 'label.deleted') {
      if (typeof p.labelId === 'string' && Array.isArray(p.taskIds)) {
        for (const id of strings(p.taskIds)) {
          const t = state.get(id);
          if (t) t.labels = sorted([...t.labels, p.labelId]);
        }
      } else {
        // Legacy row: any task may have lost this label.
        for (const t of state.values()) t.unknown.add('labels');
      }
      continue;
    }
    const task = r.taskId ? state.get(r.taskId) : undefined;
    if (!task) {
      // A purged task's rows are detached (`taskId` null), but its moves renumbered live siblings too.
      if (r.type === 'task.updated' || r.type === 'task.status_changed') undoOrphanMove(state, p);
      continue;
    }
    const sub = r.subtaskId ? task.subtasks.get(r.subtaskId) : undefined;
    if (!sub && r.type === 'subtask.updated') {
      // Same for a purged subtask (`subtaskId` null): its moves renumbered the task's other subtasks.
      undoOrphanMove(task.subtasks, p);
      continue;
    }
    switch (r.type) {
      case 'task.created':
        state.delete(task.id);
        break;
      case 'task.status_changed':
        if (typeof p.from === 'string') task.status = p.from;
        // A move into another status folds its order change in here.
        if (p.position !== undefined || p.positions !== undefined) undoPositions(state, p);
        break;
      case 'task.updated':
        undoUpdated(task, state, UPDATED_TASK_FIELDS, p, noteBody);
        if (strings(p.changed).includes('fields')) {
          // `before.fields` names only the changed fields, so it never makes an unknown value set known again.
          const before = isRecord(p.before) && isRecord(p.before.fields) ? p.before.fields : undefined;
          if (before)
            for (const [fieldId, value] of Object.entries(before)) undoFieldValue(task, fieldId, value, liveFieldIds);
          else task.unknown.add('fields');
        }
        break;
      case 'task.claimed':
        task.assignedAgentId = typeof p.previousAgentId === 'string' ? p.previousAgentId : null;
        task.unknown.delete('assignedAgentId');
        break;
      case 'task.released':
        // Only the assignee can release a task.
        task.assignedAgentId = r.agentId;
        task.unknown.delete('assignedAgentId');
        break;
      case 'task.deleted':
      case 'task.restored':
        task.deleted = r.type === 'task.restored';
        break;
      case 'task.archived':
      case 'task.unarchived':
        task.archived = r.type === 'task.unarchived';
        break;
      case 'task.dependencies_changed': {
        const added = strings(p.added);
        task.blockedBy = sorted([...task.blockedBy.filter((id) => !added.includes(id)), ...strings(p.removed)]);
        break;
      }
      case 'links.changed': {
        const target = typeof p.subtaskId === 'string' ? task.subtasks.get(p.subtaskId) : task;
        if (target) undoLinks(target, p);
        break;
      }
      case 'subtask.created':
        if (sub) task.subtasks.delete(sub.id);
        break;
      case 'subtask.status_changed':
        if (sub && typeof p.from === 'string') sub.status = p.from;
        break;
      case 'subtask.updated':
        if (sub) undoUpdated(sub, task.subtasks, UPDATED_SUBTASK_FIELDS, p, noteBody);
        break;
      case 'subtask.deleted':
      case 'subtask.restored':
        if (sub) sub.deleted = r.type === 'subtask.restored';
        break;
      default:
        break;
    }
  }
  for (const t of state.values()) t.blockedBy = t.blockedBy.filter((id) => state.has(id));
}

/** Project order: position, then creation, then id. */
const byOrder = (a: { position: number; createdAt: string; id: string }, b: typeof a) =>
  a.position - b.position || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/** Equality of tracked values: arrays element-wise, records (`fields`) key by key with their values compared like that. */
const same = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => x === b[i]);
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && same(a[k], b[k]));
  }
  return a === b;
};

type TaskValues = Pick<TaskState, TimeTravelTaskField>;
type SubtaskValues = Pick<SubtaskState, TimeTravelSubtaskField>;

/** Fields of `target` that differ from `current` and are not in `skip`, with the target values. */
function diffFields<F extends string>(
  target: { [K in F]: unknown },
  current: { [K in F]: unknown },
  fields: readonly F[],
  skip: ReadonlySet<string>,
): Partial<Record<F, unknown>> {
  const out: Partial<Record<F, unknown>> = {};
  for (const f of fields) if (!skip.has(f) && !same(target[f], current[f])) out[f] = target[f];
  return out;
}

/**
 * What a restore can point a task at: the project's milestones and labels, the known agents and whether `in_review`
 * exists (the project's review gate, CONTRACT "Review gate"; absent = off).
 */
export interface RestoreRefs {
  milestoneIds: ReadonlySet<string>;
  agentIds: ReadonlySet<string>;
  labelIds: ReadonlySet<string>;
  reviewRequired?: boolean;
  /**
   * The project's live (not archived) custom fields by id, with their type and current option ids. Absent: every
   * value is written as it is (no option check).
   */
  fields?: ReadonlyMap<string, { type: FieldType; optionIds: ReadonlySet<string> }>;
}

/**
 * The custom field values a restore can write for a task whose values were `target` and are `current`: values of
 * fields that are not live now stay as they are (never written); a value naming an option deleted since cannot come
 * back (`lost`): a multi_choice value keeps its surviving options (none = unset), a choice field keeps its current
 * value.
 */
function restorableFields(
  target: Record<string, FieldValue>,
  current: Record<string, FieldValue>,
  live: RestoreRefs['fields'],
): { values: Record<string, FieldValue>; lost: boolean } {
  if (!live) return { values: target, lost: false };
  const out: Record<string, FieldValue> = {};
  let lost = false;
  for (const [id, value] of Object.entries(current)) if (!live.has(id)) out[id] = value;
  for (const [id, value] of Object.entries(target)) {
    const def = live.get(id);
    if (!def) continue;
    if (def.type === 'choice' && typeof value === 'string' && !def.optionIds.has(value)) {
      lost = true;
      if (current[id] !== undefined) out[id] = current[id];
    } else if (def.type === 'multi_choice' && Array.isArray(value)) {
      const survivors = value.filter((o) => def.optionIds.has(o));
      if (survivors.length < value.length) lost = true;
      if (survivors.length > 0) out[id] = survivors;
    } else {
      out[id] = value;
    }
  }
  return { values: canonFields(out), lost };
}

/** One entity a restore writes: the fields to set, with their target values. */
export type RestoreChange =
  | { kind: 'task'; id: string; fields: Partial<TaskValues> }
  | { kind: 'subtask'; id: string; taskId: string; fields: Partial<SubtaskValues> };

export interface RestorePlan {
  changes: RestoreChange[];
  tasks: number;
  subtasks: number;
  token: string;
  unrecoverable: TimeTravelUnrecoverable[];
}

/**
 * What a restore from `current` back to `target` writes. Tasks / subtasks that did not exist at the moment go to the
 * trash (never hard-deleted); the others get every differing recoverable field back. A field is unrecoverable when
 * the log cannot tell its value at the moment (`unknown`) or that value names something gone (`refs`: a milestone or
 * an agent deleted since); it is left as it is and listed in `unrecoverable`. A label set naming a label deleted since
 * is written back without it (the surviving labels) and listed as `labels` in `unrecoverable` too; custom field
 * values naming an option deleted since likewise (`restorableFields`, listed as `fields`). Deterministic, so `token`
 * (a hash of the moment, the writes and the current values they overwrite) changes exactly when the planned writes
 * or the values they replace do: an edit made after the preview to a field the restore reverts invalidates the token
 * too.
 */
export function planRestore(at: string, target: BoardState, current: BoardState, refs: RestoreRefs): RestorePlan {
  const changes: RestoreChange[] = [];
  const unrecoverable: TimeTravelUnrecoverable[] = [];
  for (const cur of [...current.values()].sort(byOrder)) {
    const tgt = target.get(cur.id);
    if (!tgt) {
      if (!cur.deleted) changes.push({ kind: 'task', id: cur.id, fields: { deleted: true } });
      continue;
    }
    const skip = new Set<string>(tgt.unknown);
    const gone = (id: string | null, ids: ReadonlySet<string>) => id !== null && !ids.has(id);
    if (gone(tgt.milestoneId, refs.milestoneIds) && tgt.milestoneId !== cur.milestoneId) skip.add('milestoneId');
    if (gone(tgt.assignedAgentId, refs.agentIds) && tgt.assignedAgentId !== cur.assignedAgentId)
      skip.add('assignedAgentId');
    // A label deleted since cannot come back: the surviving labels of the set are written back, and `labels` is listed
    // as unrecoverable (partly: the deleted ones stay off).
    const survivors = tgt.labels.filter((id) => !gone(id, refs.labelIds));
    const lostLabel = survivors.length < tgt.labels.length;
    // `in_review` without the review gate is a status that is gone: the restore never writes it (the task keeps its
    // current status, listed as unrecoverable).
    if (tgt.status === 'in_review' && !refs.reviewRequired && cur.status !== 'in_review') skip.add('status');
    // Custom field values: an option deleted since cannot come back either (see `restorableFields`).
    const fieldValues = skip.has('fields') ? null : restorableFields(tgt.fields, cur.fields, refs.fields);
    const listed = lostLabel && !skip.has('labels') ? [...skip, 'labels'] : [...skip];
    if (fieldValues?.lost) listed.push('fields');
    if (listed.length > 0)
      unrecoverable.push({ taskId: cur.id, subtaskId: null, title: tgt.title, fields: listed.sort() });
    const writable = { ...tgt, labels: lostLabel ? survivors : tgt.labels, fields: fieldValues?.values ?? tgt.fields };
    const fields = diffFields<TimeTravelTaskField>(writable, cur, TIME_TRAVEL_TASK_FIELDS, skip);
    if (Object.keys(fields).length > 0)
      changes.push({ kind: 'task', id: cur.id, fields: fields as Partial<TaskValues> });
    for (const curSub of [...cur.subtasks.values()].sort(byOrder)) {
      const tgtSub = tgt.subtasks.get(curSub.id);
      if (!tgtSub) {
        if (!curSub.deleted)
          changes.push({ kind: 'subtask', id: curSub.id, taskId: cur.id, fields: { deleted: true } });
        continue;
      }
      if (tgtSub.unknown.size > 0) {
        unrecoverable.push({
          taskId: cur.id,
          subtaskId: curSub.id,
          title: tgtSub.title,
          fields: [...tgtSub.unknown].sort(),
        });
      }
      const subFields = diffFields<TimeTravelSubtaskField>(tgtSub, curSub, TIME_TRAVEL_SUBTASK_FIELDS, tgtSub.unknown);
      if (Object.keys(subFields).length > 0) {
        changes.push({ kind: 'subtask', id: curSub.id, taskId: cur.id, fields: subFields as Partial<SubtaskValues> });
      }
    }
  }
  // The current values each write replaces: what the user saw (and agreed to lose) in the preview.
  const overwritten = changes.map((c) => {
    const cur = (c.kind === 'task'
      ? current.get(c.id)!
      : current.get(c.taskId)!.subtasks.get(c.id)!) as unknown as Record<string, unknown>;
    return Object.keys(c.fields).map((f) => cur[f]);
  });
  const token = createHash('sha256').update(JSON.stringify({ at, changes, overwritten })).digest('hex').slice(0, 32);
  const tasksChanged = changes.filter((c) => c.kind === 'task').length;
  return { changes, tasks: tasksChanged, subtasks: changes.length - tasksChanged, token, unrecoverable };
}

/**
 * The summary of `plan` that a `project.restored` row carries next to `backupPath` (and its webhook `data` alone):
 * counts per kind (trashed / restored from the trash / fields written back) and the written tasks (a task change or
 * a subtask change of it), plan order, titles as the restore leaves them, at most RESTORE_AFFECTED_TASKS_MAX.
 */
export function restoreSummary(plan: RestorePlan, current: BoardState): Omit<ProjectRestoredWebhookData, 'at'> {
  const zero = (): RestoreKindCounts => ({ trashed: 0, restored: 0, updated: 0 });
  const counts = { tasks: zero(), subtasks: zero() };
  const titles = new Map<string, string>();
  for (const c of plan.changes) {
    const kind = c.fields.deleted === true ? 'trashed' : c.fields.deleted === false ? 'restored' : 'updated';
    counts[c.kind === 'task' ? 'tasks' : 'subtasks'][kind]++;
    const taskId = c.kind === 'task' ? c.id : c.taskId;
    const title =
      c.kind === 'task' && typeof c.fields.title === 'string'
        ? c.fields.title
        : (titles.get(taskId) ?? current.get(taskId)!.title);
    titles.set(taskId, title);
  }
  const affected = [...titles].map(([id, title]) => ({ id, title }));
  return {
    changes: plan.changes.length,
    tasks: plan.tasks,
    subtasks: plan.subtasks,
    counts,
    affectedTasks: affected.slice(0, RESTORE_AFFECTED_TASKS_MAX),
    affectedTasksTotal: affected.length,
  };
}

/** The preview item's base fields; `labels` (in name order) = the task's labels that still exist, the rest counted. */
const pick = (t: TaskState, projectLabels: readonly TaskLabelRef[]) => {
  const ids = new Set(t.labels);
  const live = projectLabels.filter((l) => ids.has(l.id));
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    position: t.position,
    assignedAgentId: t.assignedAgentId,
    milestoneId: t.milestoneId,
    archived: t.archived,
    priority: t.priority as Priority,
    labels: live,
    deletedLabels: ids.size - live.length,
  };
};

/** True when a subtask differs between `target` and `current` (added, removed or a known field changed). */
function subtasksDiffer(target: TaskState, current: TaskState): boolean {
  for (const s of target.subtasks.values()) {
    const c = current.subtasks.get(s.id);
    if (!c) {
      if (!s.deleted) return true;
    } else if (TIME_TRAVEL_SUBTASK_FIELDS.some((f) => !s.unknown.has(f) && !same(s[f], c[f]))) {
      return true;
    }
  }
  return [...current.subtasks.values()].some((c) => !c.deleted && !target.subtasks.has(c.id));
}

/**
 * The board of `target` (live tasks, project order) against `current`, and the tasks added since. `projectLabels` =
 * the project's labels now, sorted by name (labels deleted since are counted in `deletedLabels`).
 */
export function boardView(
  target: BoardState,
  current: BoardState,
  projectLabels: readonly TaskLabelRef[] = [],
): Pick<TimeTravelBoard, 'tasks' | 'added'> {
  const tasksAt = [...target.values()]
    .filter((t) => !t.deleted)
    .sort(byOrder)
    .map((t): TimeTravelBoard['tasks'][number] => {
      const subtaskCounts: Record<string, number> = {};
      for (const s of t.subtasks.values()) if (!s.deleted) subtaskCounts[s.status] = (subtaskCounts[s.status] ?? 0) + 1;
      const unknown: string[] = [...t.unknown].sort();
      if ([...t.subtasks.values()].some((s) => s.unknown.size > 0)) unknown.push('subtasks');
      const cur = current.get(t.id);
      const base = pick(t, projectLabels);
      if (!cur || cur.deleted) return { ...base, subtaskCounts, change: 'removed', changedFields: [], unknown };
      const changedFields: string[] = TIME_TRAVEL_TASK_FIELDS.filter((f) => !t.unknown.has(f) && !same(t[f], cur[f]));
      if (subtasksDiffer(t, cur)) changedFields.push('subtasks');
      return { ...base, subtaskCounts, change: changedFields.length > 0 ? 'changed' : null, changedFields, unknown };
    });
  const added = [...current.values()]
    .filter((c) => !c.deleted && (target.get(c.id)?.deleted ?? true))
    .sort(byOrder)
    .map((c) => ({ id: c.id, title: c.title, status: c.status }));
  return { tasks: tasksAt, added };
}

export interface RestoreOptions {
  /** Directory of the pre-restore copy (default `backupDir(dbPath)`: `AWM_BACKUP_DIR` or `<db dir>/backups`). */
  backupDir?: string;
}

export type TimeTravelService = ReturnType<typeof createTimeTravelService>;

export function createTimeTravelService(
  ctx: ServiceContext,
  deps: {
    activity: ActivityService;
    agents: AgentsService;
    fields: FieldsService;
    messages: MessagesService;
    projects: ProjectsService;
    noteVersions: NoteVersionsService;
    questions: QuestionsService;
  },
) {
  const { db } = ctx;

  /**
   * The project's activity rows written after `at` that change tracked state, newest first by insertion. A row
   * replayed from the hook outbox is dated at its original time but carries `recordedAt` (when it was written, at
   * most REPLAY_MAX_AGE_MS later): its undo data describes that moment, so it counts and is undone by insertion order
   * (CONTRACT "Original timestamp (hook outbox)").
   */
  const rowsAfter = (projectId: string, at: string): UndoRow[] => {
    const earliest = new Date(Date.parse(at) - REPLAY_MAX_AGE_MS).toISOString();
    return db
      .select({
        type: activity.type,
        taskId: activity.taskId,
        subtaskId: activity.subtaskId,
        agentId: activity.agentId,
        payload: activity.payload,
      })
      .from(activity)
      .where(
        and(
          eq(activity.projectId, projectId),
          gt(activity.createdAt, earliest),
          gt(sql`coalesce(json_extract(${activity.payload}, '$.recordedAt'), ${activity.createdAt})`, at),
          inArray(activity.type, [...UNDO_TYPES]),
        ),
      )
      .orderBy(desc(sql`${activity}.rowid`))
      .all();
  };

  /** The project's state at `at` (target) and now (current), and what a restore can point at, read in one transaction. */
  function states(projectId: string, at: string): { target: BoardState; current: BoardState; refs: RestoreRefs } {
    return db.$client.transaction(() => {
      const liveFields = deps.fields.liveOf(projectId);
      const current = loadBoardState(db, projectId);
      const target = loadBoardState(db, projectId);
      undoActivity(target, rowsAfter(projectId, at), deps.noteVersions.body, new Set(liveFields.map((f) => f.id)));
      const refs: RestoreRefs = {
        milestoneIds: new Set(
          db
            .select({ id: milestones.id })
            .from(milestones)
            .where(eq(milestones.projectId, projectId))
            .all()
            .map((m) => m.id),
        ),
        agentIds: new Set(
          db
            .select({ id: agents.id })
            .from(agents)
            .all()
            .map((a) => a.id),
        ),
        labelIds: new Set(
          db
            .select({ id: labels.id })
            .from(labels)
            .where(eq(labels.projectId, projectId))
            .all()
            .map((l) => l.id),
        ),
        reviewRequired: deps.projects.mustGet(projectId).reviewRequired,
        fields: new Map(
          liveFields.map((f) => [f.id, { type: f.type, optionIds: new Set(f.options.map((o) => o.id)) }]),
        ),
      };
      return { target, current, refs };
    })();
  }

  /**
   * Tasks `plan` writes (a task change, or a subtask change of it) whose current assignee is a live agent: not
   * removed, not stale (`agents.isStale`). In plan order, one entry per task.
   */
  function liveAgentTasks(plan: RestorePlan, current: BoardState): RestoreLiveTask[] {
    const taskIds = [...new Set(plan.changes.map((c) => (c.kind === 'task' ? c.id : c.taskId)))];
    const holderIds = [
      ...new Set(taskIds.map((id) => current.get(id)?.assignedAgentId).filter((id): id is string => !!id)),
    ];
    if (holderIds.length === 0) return [];
    const live = new Map(
      db
        .select()
        .from(agents)
        .where(inArray(agents.id, holderIds))
        .all()
        .filter((a) => a.removedAt === null && !deps.agents.isStale(a))
        .map((a) => [a.id, a]),
    );
    return taskIds.flatMap((id) => {
      const t = current.get(id)!;
      const agent = t.assignedAgentId ? live.get(t.assignedAgentId) : undefined;
      return agent ? [{ taskId: id, title: t.title, agentId: agent.id, agentName: agent.name }] : [];
    });
  }

  /** Tasks listed in one restore message; the rest are counted. */
  const MESSAGE_TASKS_MAX = 10;

  /**
   * One direct message per live agent of `held` (from the human, inside the restore's transaction): which of its
   * tasks the restore changed, and to re-read them. Returns the notified agent ids.
   */
  function notifyHolders(projectId: string, at: string, held: RestoreLiveTask[]): string[] {
    const byAgent = new Map<string, RestoreLiveTask[]>();
    for (const h of held) byAgent.set(h.agentId, [...(byAgent.get(h.agentId) ?? []), h]);
    for (const [agentId, list] of byAgent) {
      const shown = list.slice(0, MESSAGE_TASKS_MAX).map((h) => `"${h.title}" (${h.taskId})`);
      const more = list.length - shown.length;
      const text =
        `The board was restored to ${at} (time travel). The restore changed ${list.length === 1 ? 'a task you hold' : 'tasks you hold'}: ` +
        `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}. ` +
        'Re-read them with get_task before you continue (status, assignment, subtasks or notes may differ).';
      deps.messages.post({ projectId, toAgentId: agentId, text });
    }
    return [...byAgent.keys()];
  }

  /** The link lists a change writes and its `links.changed` payload (with `before`); null when it writes no links. */
  const linksWrite = (cur: Links, f: Partial<Links>): { set: Links; payload: Record<string, unknown> } | null => {
    if (f.files === undefined && f.commits === undefined) return null;
    const prev = { files: cur.files, commits: cur.commits };
    const next = { files: f.files ?? cur.files, commits: f.commits ?? cur.commits };
    return { set: next, payload: { ...diffLinks(prev, next), before: prev } };
  };

  /** A task's PR list a change writes and its `links.changed` payload (task-level, with `before.prs`); null when unchanged. */
  const prsWrite = (
    cur: { prs: string[] },
    prs: string[] | undefined,
  ): { prs: string[]; payload: Record<string, unknown> } | null => {
    if (prs === undefined) return null;
    const added = prs.filter((u) => !cur.prs.includes(u));
    const removed = cur.prs.filter((u) => !prs.includes(u));
    return {
      prs,
      payload: {
        added: { files: [], commits: [], ...(added.length > 0 ? { prs: added } : {}) },
        removed: { files: [], commits: [], ...(removed.length > 0 ? { prs: removed } : {}) },
        before: { prs: cur.prs },
      },
    };
  };

  /**
   * Replaces the task's label set with `ids` (inside `ctx.mutate`), like `tasks.update` does. Returns the added /
   * removed label names (the `task.updated` payload's `labels`) and the replaced ids, sorted (its `before.labels`).
   */
  function writeLabels(
    taskId: string,
    ids: readonly string[],
    ts: string,
  ): { added: string[]; removed: string[]; before: string[] } {
    const present = db
      .select({ id: taskLabels.labelId, name: labels.name })
      .from(taskLabels)
      .innerJoin(labels, eq(labels.id, taskLabels.labelId))
      .where(eq(taskLabels.taskId, taskId))
      .all();
    const removed = present.filter((l) => !ids.includes(l.id));
    const addedIds = ids.filter((id) => !present.some((l) => l.id === id));
    if (removed.length > 0) {
      db.delete(taskLabels)
        .where(
          and(
            eq(taskLabels.taskId, taskId),
            inArray(
              taskLabels.labelId,
              removed.map((l) => l.id),
            ),
          ),
        )
        .run();
    }
    for (const labelId of addedIds) db.insert(taskLabels).values({ taskId, labelId, createdAt: ts }).run();
    const names = new Map(
      addedIds.length > 0
        ? db
            .select({ id: labels.id, name: labels.name })
            .from(labels)
            .where(inArray(labels.id, addedIds))
            .all()
            .map((l) => [l.id, l.name])
        : [],
    );
    return {
      added: addedIds.map((id) => names.get(id) ?? id),
      removed: removed.map((l) => l.name),
      before: sorted(present.map((l) => l.id)),
    };
  }

  /**
   * The custom field value changes that make the task's values of the live fields `live` equal `target` (stored
   * form; a field missing from `target` is unset), written inside `ctx.mutate`. Values of other fields are untouched.
   */
  function writeFieldValues(
    taskId: string,
    target: Record<string, FieldValue>,
    live: readonly CustomField[],
    ts: string,
  ): FieldChange[] {
    const stored = storedFieldValues(
      db,
      taskId,
      live.map((f) => f.id),
    );
    const changes: FieldChange[] = [];
    for (const field of live) {
      const row = stored.get(field.id);
      const from = row ? decodeFieldValue(field.type, row) : null;
      const to = target[field.id] ?? null;
      if (!sameFieldValue(from, to)) changes.push({ field, from, to });
    }
    applyFieldChanges(db, taskId, changes, ts);
    return changes;
  }

  /**
   * Writes one task change (inside `ctx.mutate`); see `restore`. Queues the events of the regular services:
   * `task.changed` for the task, `question.changed` for its open questions when it goes to / comes back from the
   * trash, and `task.changed` for the tasks waiting on it when it enters / leaves the trash or crosses `done`.
   */
  function applyTask(
    projectId: string,
    change: Extract<RestoreChange, { kind: 'task' }>,
    liveFields: readonly CustomField[],
    ts: string,
  ): void {
    const f = change.fields;
    const cur = db.select().from(tasks).where(eq(tasks.id, change.id)).get()!;
    const rec = (type: ActivityType, payload: Record<string, unknown>) =>
      deps.activity.record(
        { projectId, taskId: cur.id, type, payload: { ...payload, via: 'restore' } },
        { emit: false },
      );
    const set: Partial<typeof tasks.$inferInsert> = { updatedAt: ts };
    if (f.deleted === false) {
      set.deletedAt = null;
      rec('task.restored', { title: cur.title });
    }
    if (f.status !== undefined) {
      const to = f.status as Status;
      set.status = to;
      // Like a status change: leaving a DoD status (done, in_review) clears the DoD check, becoming one snapshots it
      // unconfirmed (planRestore never targets in_review without the review gate).
      const dod = isDodStatus(to) ? deps.projects.mustGet(projectId).definitionOfDone : [];
      const dodCheck = dodOnStatusChange(cur, to, dod, [], ts);
      if (dodCheck !== undefined) set.dodCheck = dodCheck;
      rec('task.status_changed', { from: cur.status, to: f.status, ...dodSummary(dodCheck) });
    }
    const updated = UPDATED_TASK_FIELDS.filter((k) => f[k] !== undefined);
    // Custom field values, like a PATCH of `fieldValues`: in the same `task.updated` row (`'fields'`, display diff,
    // `before.fields`). No required-field check: a restore may clear a required value (like readiness, not checked).
    const fieldChanges = f.fields !== undefined ? writeFieldValues(cur.id, f.fields, liveFields, ts) : [];
    if (updated.length > 0 || fieldChanges.length > 0) {
      // Columns of the task row; the label set lives in task_labels (`writeLabels`).
      const columns = updated.filter((k) => k !== 'labels');
      for (const k of columns) Object.assign(set, { [k]: f[k] });
      const notesVersionId = columns.includes('notes')
        ? deps.noteVersions.snapshot({ taskId: cur.id }, cur.notes, undefined)
        : null;
      const undo = undoData(cur, columns, notesVersionId);
      let labelsPayload = {};
      if (f.labels !== undefined) {
        const written = writeLabels(cur.id, f.labels, ts);
        labelsPayload = { labels: { added: written.added, removed: written.removed } };
        undo.before = { ...(undo.before as Record<string, unknown> | undefined), labels: written.before };
      }
      let fieldsPayload = {};
      if (fieldChanges.length > 0) {
        fieldsPayload = { fields: fieldDiffPayload(fieldChanges) };
        undo.before = {
          ...(undo.before as Record<string, unknown> | undefined),
          fields: Object.fromEntries(fieldChanges.map((c) => [c.field.id, c.from])),
        };
      }
      const milestonePayload =
        f.milestoneId !== undefined ? { milestoneId: { from: cur.milestoneId, to: f.milestoneId } } : {};
      const changed: string[] = fieldChanges.length > 0 ? [...updated, 'fields'] : [...updated];
      rec('task.updated', { changed, ...labelsPayload, ...fieldsPayload, ...milestonePayload, ...undo });
    }
    const links = linksWrite(cur, f);
    if (links) {
      Object.assign(set, links.set);
      rec('links.changed', { subtaskId: null, ...links.payload });
    }
    const prs = prsWrite(cur, f.prs);
    if (prs) {
      set.prs = prs.prs;
      rec('links.changed', { subtaskId: null, ...prs.payload });
    }
    if (f.archived !== undefined) {
      set.archivedAt = f.archived ? ts : null;
      if (f.archived) rec('task.archived', { auto: false });
      else rec('task.unarchived', { reason: 'restore' });
    }
    const blockedBy = f.blockedBy;
    if (blockedBy !== undefined) {
      const present = db
        .select({ id: taskDependencies.dependsOnTaskId })
        .from(taskDependencies)
        .where(eq(taskDependencies.taskId, cur.id))
        .all()
        .map((r) => r.id);
      const added = blockedBy.filter((id) => !present.includes(id));
      const removed = present.filter((id) => !blockedBy.includes(id));
      if (removed.length > 0) {
        db.delete(taskDependencies)
          .where(and(eq(taskDependencies.taskId, cur.id), inArray(taskDependencies.dependsOnTaskId, removed)))
          .run();
      }
      for (const id of added)
        db.insert(taskDependencies).values({ taskId: cur.id, dependsOnTaskId: id, createdAt: ts }).run();
      rec('task.dependencies_changed', { added, removed });
    }
    if (f.deleted === true) {
      set.deletedAt = ts;
      rec('task.deleted', { title: f.title ?? cur.title });
    }
    db.update(tasks).set(set).where(eq(tasks.id, cur.id)).run();
    // Agent cleanup (CONTRACT "Agent cleanup"): a removed assignee that gets an open task back (assigned, reopened from
    // done / in_review, or back from the trash) is restored, like the regular services do. A task in review is finished
    // work waiting for the human, not work for the agent. A restore never removes an agent.
    const assignee = f.assignedAgentId !== undefined ? f.assignedAgentId : cur.assignedAgentId;
    const gaveWork =
      f.assignedAgentId !== undefined || (f.status !== undefined && isDodStatus(cur.status)) || f.deleted === false;
    const open =
      !isDodStatus((f.status ?? cur.status) as Status) &&
      (f.deleted !== undefined ? !f.deleted : cur.deletedAt === null);
    if (assignee && gaveWork && open) deps.agents.restoreIfWorking(assignee);

    emitTaskChanged(ctx, projectId, cur.id, (f.status ?? cur.status) as Status, cur.status);
    const trashMoved = f.deleted !== undefined;
    if (trashMoved) deps.questions.emitOpenForTask(cur);
    if (trashMoved || (f.status !== undefined && (cur.status === 'done' || f.status === 'done'))) {
      for (const id of dependentIds(db, cur.id)) emitTaskChanged(ctx, projectId, id);
    }
  }

  /**
   * Writes one subtask change (inside `ctx.mutate`); see `restore`. Never promotes the parent. Queues
   * `subtask.changed` + `task.changed` for its task.
   */
  function applySubtask(projectId: string, change: Extract<RestoreChange, { kind: 'subtask' }>, ts: string): void {
    const f = change.fields;
    const cur = db.select().from(subtasks).where(eq(subtasks.id, change.id)).get()!;
    const rec = (type: ActivityType, payload: Record<string, unknown>) =>
      deps.activity.record(
        { projectId, taskId: change.taskId, subtaskId: cur.id, type, payload: { ...payload, via: 'restore' } },
        { emit: false },
      );
    const set: Partial<typeof subtasks.$inferInsert> = { updatedAt: ts };
    if (f.deleted === false) {
      set.deletedAt = null;
      rec('subtask.restored', { title: cur.title });
    }
    if (f.status !== undefined) {
      set.status = f.status as SubtaskStatus;
      rec('subtask.status_changed', { from: cur.status, to: f.status });
    }
    const updated = UPDATED_SUBTASK_FIELDS.filter((k) => f[k] !== undefined);
    if (updated.length > 0) {
      for (const k of updated) Object.assign(set, { [k]: f[k] });
      const notesVersionId = updated.includes('notes')
        ? deps.noteVersions.snapshot({ taskId: change.taskId, subtaskId: cur.id }, cur.notes, undefined)
        : null;
      rec('subtask.updated', { changed: updated, ...undoData(cur, updated, notesVersionId) });
    }
    const links = linksWrite(cur, f);
    if (links) {
      Object.assign(set, links.set);
      rec('links.changed', { subtaskId: cur.id, ...links.payload });
    }
    if (f.deleted === true) {
      set.deletedAt = ts;
      rec('subtask.deleted', { title: f.title ?? cur.title });
    }
    db.update(subtasks).set(set).where(eq(subtasks.id, cur.id)).run();
    db.update(tasks).set({ updatedAt: ts }).where(eq(tasks.id, change.taskId)).run();
    ctx.emit({ type: 'subtask.changed', projectId, taskId: change.taskId, subtaskId: cur.id });
    emitTaskChanged(ctx, projectId, change.taskId);
  }

  return {
    /** The board at `at` with its difference to now and the restore preview. NotFoundError for an unknown project. */
    board(projectId: string, at: string): TimeTravelBoard {
      deps.projects.mustGet(projectId);
      const { target, current, refs } = states(projectId, at);
      const plan = planRestore(at, target, current, refs);
      const projectLabels = db
        .select({ id: labels.id, name: labels.name, color: labels.color })
        .from(labels)
        .where(eq(labels.projectId, projectId))
        .orderBy(asc(labels.name), asc(labels.id))
        .all();
      return {
        projectId,
        at,
        now: now(),
        ...boardView(target, current, projectLabels),
        restore: {
          changes: plan.changes.length,
          tasks: plan.tasks,
          subtasks: plan.subtasks,
          token: plan.token,
          unrecoverable: plan.unrecoverable.slice(0, TIME_TRAVEL_UNRECOVERABLE_MAX),
          unrecoverableTotal: plan.unrecoverable.length,
          liveAgentTasks: liveAgentTasks(plan, current),
        },
      };
    },

    /** The project's reconstructed state at `at`. NotFoundError for an unknown project. */
    reconstruct(projectId: string, at: string): BoardState {
      deps.projects.mustGet(projectId);
      return states(projectId, at).target;
    },

    /**
     * Restores the project's tasks and subtasks to `at` (CONTRACT "Time travel"). Nothing to restore, or a `token` that
     * is not the current preview's -> ConflictError, nothing written. Then writes a copy of the database
     * (`awm-pre-restore-<ts>.db` in the backup directory; a failure is a ConflictError, nothing written) and re-plans
     * and writes in one IMMEDIATE transaction (a token that changed meanwhile rolls back): the planned writes with the
     * regular services' activity rows (carrying the replaced values, plus `via: 'restore'`, emitting nothing), then
     * `project.restored {at, backupPath, changes, tasks, subtasks, counts, affectedTasks, affectedTasksTotal}`, then the
     * direct messages to live agents holding written tasks. Events after commit, like the regular services:
     * `task.changed {taskId}` per written task (and per task of a written subtask, with `subtask.changed`), the
     * waiters' `question.changed` and the dependents' `task.changed` (see `applyTask`), and one `activity.added`.
     */
    async restore(
      projectId: string,
      at: string,
      token: string,
      opts: RestoreOptions = {},
    ): Promise<RestoreBoardResult> {
      deps.projects.mustGet(projectId);
      const check = (plan: RestorePlan) => {
        if (plan.changes.length === 0)
          throw new ConflictError('Nothing to restore: the board already matches that moment');
        if (plan.token !== token)
          throw new ConflictError('The board changed since the preview; review the changes again before restoring');
      };
      const first = states(projectId, at);
      check(planRestore(at, first.target, first.current, first.refs));

      const sqlite = db.$client;
      if (sqlite.memory) throw new ConflictError('Cannot back up an in-memory database; nothing was changed');
      const backupPath = uniquePath(
        join(opts.backupDir ?? backupDir(sqlite.name), `awm-pre-restore-${timestampForFile()}.db`),
      );
      // Its own read-only connection, like `awm backup`: the copy reads through the WAL while the server keeps writing.
      // Opening it is inside the try too, so every backup failure is the same 409 "nothing was changed".
      let reader: Database.Database | undefined;
      try {
        reader = new Database(sqlite.name, { readonly: true, fileMustExist: true });
        reader.pragma('busy_timeout = 5000');
        await backupDb(reader, backupPath);
      } catch (err) {
        throw new ConflictError(
          `Cannot write the backup ${backupPath}: ${err instanceof Error ? err.message : String(err)}; nothing was changed`,
        );
      } finally {
        reader?.close();
      }

      return ctx.mutate(() => {
        const { target, current, refs } = states(projectId, at);
        const plan = planRestore(at, target, current, refs);
        check(plan);
        const held = liveAgentTasks(plan, current);
        const ts = now();
        const liveFields = deps.fields.liveOf(projectId);
        for (const change of plan.changes) {
          if (change.kind === 'task') applyTask(projectId, change, liveFields, ts);
          else applySubtask(projectId, change, ts);
        }
        const result: RestoreBoardResult = {
          projectId,
          at,
          backupPath,
          changes: plan.changes.length,
          tasks: plan.tasks,
          subtasks: plan.subtasks,
          notifiedAgentIds: [],
        };
        // `backupPath` stays in the log (UI, REST); webhooks get the summary only (`restoredWebhookData`).
        const payload = { at, backupPath, ...restoreSummary(plan, current) };
        deps.activity.record({ projectId, type: 'project.restored', payload }, { emit: false });
        // After the restore's own row, so the log reads restore -> messages.
        result.notifiedAgentIds = notifyHolders(projectId, at, held);
        // The per-entity task.changed / subtask.changed were queued by applyTask / applySubtask (merged per task).
        ctx.emit({ type: 'activity.added', projectId });
        return result;
      });
    },
  };
}
