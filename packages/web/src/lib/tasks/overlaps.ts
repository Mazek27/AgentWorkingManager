import type { Activity } from '@awm/shared';

export interface TaskOverlap {
  otherTaskId: string;
  /** `AWM-123`; the task id when the other task has no key. */
  otherKey: string;
  /** Files seen shared with that task (union over its warnings), sorted. */
  files: string[];
}

/**
 * The file-overlap warnings of a task, from its `task.overlap_warned` activity rows (newest first), one entry per
 * other task. Only the loaded activity pages are looked at.
 */
export function overlapsFromActivity(activity: readonly Activity[]): TaskOverlap[] {
  const byTask = new Map<string, { otherKey: string; files: Set<string> }>();
  for (const a of activity) {
    if (a.type !== 'task.overlap_warned') continue;
    const p = a.payload as Record<string, unknown>;
    const otherTaskId = typeof p.otherTaskId === 'string' ? p.otherTaskId : '';
    if (!otherTaskId) continue;
    const entry = byTask.get(otherTaskId) ?? {
      otherKey: typeof p.otherKey === 'string' && p.otherKey ? p.otherKey : otherTaskId,
      files: new Set<string>(),
    };
    if (Array.isArray(p.files)) for (const f of p.files) if (typeof f === 'string') entry.files.add(f);
    byTask.set(otherTaskId, entry);
  }
  return [...byTask].map(([otherTaskId, e]) => ({ otherTaskId, otherKey: e.otherKey, files: [...e.files].sort() }));
}
