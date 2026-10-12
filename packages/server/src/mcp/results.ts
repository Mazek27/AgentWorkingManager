// Result shaping shared by the MCP tools and resources, so `get_task` and `awm://task/{taskId}` return the
// same JSON.
import type { Activity, DodItem, Subtask, TaskDetail } from '@awm/shared';
import { withoutUndoData } from '../services/activity.js';

/** get_task / awm://task/{taskId} return at most this many activity entries (newest first). */
export const MCP_TASK_ACTIVITY_LIMIT = 20;
/** get_task returns at most this many questions (newest first, cancelled ones omitted). */
export const MCP_TASK_QUESTIONS_LIMIT = 10;
/** Task results (get_task, add_note, update_task, …) embed at most this many note entries, the newest; noteEntriesTotal counts all. */
export const MCP_TASK_NOTE_ENTRIES_LIMIT = 20;

/** Fields dropped from MCP results while null (REST always includes them). */
const NULLABLE_LEAN = ['deletedAt', 'effort', 'estimate', 'actualMinutes', 'actualSource'] as const;

/**
 * Drops `deletedAt` while it is null (token economy: agents only ever see live rows, except in list_tasks
 * `deleted: true` and restore_task), and `effort`, `estimate`, `actualMinutes` and `actualSource` while null (no
 * measurement, estimate or actual time). REST always includes them.
 */
export function lean<T extends { deletedAt: string | null }>(row: T): T {
  const drop = NULLABLE_LEAN.filter((k) => k in row && (row as Record<string, unknown>)[k] === null);
  if (drop.length === 0) return row;
  const rest: Record<string, unknown> = { ...row };
  for (const k of drop) delete rest[k];
  return rest as T;
}

const leanSubtasks = (subtasks: Subtask[]): Subtask[] => subtasks.map(lean);

/** The activity row without the time-travel undo data (`withoutUndoData`). */
function leanActivity(row: Activity): Activity {
  const payload = withoutUndoData(row.payload);
  return payload === row.payload ? row : { ...row, payload };
}

// structuredContent must be a JSON object, so TaskDetail is returned as-is (it is one) with activity and
// questions trimmed (cancelled questions are noise for agents) and null `deletedAt` dropped.
export const trim = (detail: TaskDetail): TaskDetail => ({
  ...lean(detail),
  subtasks: leanSubtasks(detail.subtasks),
  activity: detail.activity.slice(0, MCP_TASK_ACTIVITY_LIMIT).map(leanActivity),
  questions: detail.questions.filter((q) => q.status !== 'cancelled').slice(0, MCP_TASK_QUESTIONS_LIMIT),
  noteEntries: detail.noteEntries.slice(-MCP_TASK_NOTE_ENTRIES_LIMIT),
});


/** The `get_task` result: the trimmed detail plus the project's current Definition of Done. */
export const taskResult = (detail: TaskDetail, definitionOfDone: DodItem[]): TaskDetail & { definitionOfDone: DodItem[] } => ({
  ...trim(detail),
  definitionOfDone,
});
