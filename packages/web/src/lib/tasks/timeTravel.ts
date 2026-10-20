/**
 * Time travel helpers (CONTRACT "Time travel"): the `?at=` param of the board, the read-only columns of a
 * reconstructed board (statuses are opaque strings: unknown ones get their own column after the known ones), and
 * the wording of changes and restore previews.
 */
import type { Status, TimeTravelBoard, TimeTravelTask } from '@awm/shared';
import { countLabel } from '@/lib/format';
import { boardStatuses, STATUS_ORDER, STATUS_STYLE } from './status';

/** The `?at=` value as a normalised ISO timestamp, or null when absent / not a date. */
export function parseAt(raw: string | null): string | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

const isKnownStatus = (s: string): s is Status => (STATUS_ORDER as readonly string[]).includes(s);

/** Column title of a status: the usual label, or the raw value for a status this UI does not know. */
export function timeTravelStatusLabel(status: string): string {
  return isKnownStatus(status) ? STATUS_STYLE[status].label : status.replace(/_/g, ' ');
}

export interface TimeTravelColumn {
  status: string;
  label: string;
  tasks: TimeTravelTask[];
}

/**
 * Board columns of the tasks live at the moment: the four usual statuses always (in board order; "In review" too
 * when a task was in review then, CONTRACT "Review gate"), then any other status in order of first appearance.
 * Archived tasks are left out unless `includeArchived` or they differ from now (`change` set: the diff summary and
 * the restore count include them, so their cards must be visible); task order is kept.
 */
export function timeTravelColumns(tasks: readonly TimeTravelTask[], includeArchived = false): TimeTravelColumn[] {
  const columns = new Map<string, TimeTravelTask[]>(
    boardStatuses(tasks.some((t) => t.status === 'in_review')).map((s) => [s, []]),
  );
  for (const t of tasks) {
    if (t.archived && !includeArchived && t.change === null) continue;
    columns.set(t.status, [...(columns.get(t.status) ?? []), t]);
  }
  return [...columns].map(([status, list]) => ({ status, label: timeTravelStatusLabel(status), tasks: list }));
}

const FIELD_LABELS: Record<string, string> = {
  assignedAgentId: 'assignee',
  milestoneId: 'milestone',
  blockedBy: 'dependencies',
  files: 'files',
  commits: 'commits',
  prs: 'pull requests',
  deleted: 'trash',
  fields: 'custom fields',
};

/** `assignedAgentId` -> `assignee`, ... (the wire names of changed / unknown fields, for people). */
export function fieldLabel(field: string): string {
  return FIELD_LABELS[field] ?? field;
}

/** `title, status, subtasks` for a changed card. */
export function fieldsText(fields: readonly string[]): string {
  return fields.map(fieldLabel).join(', ');
}

/** `3 tasks and 2 subtasks` (the parts that are not 0), or `nothing`. */
export function restoreScope(r: Pick<TimeTravelBoard['restore'], 'tasks' | 'subtasks'>): string {
  const parts = [
    r.tasks > 0 ? countLabel(r.tasks, 'task') : '',
    r.subtasks > 0 ? countLabel(r.subtasks, 'subtask') : '',
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' and ') : 'nothing';
}

/** One-line difference summary: `2 changed · 1 removed · 3 added since`. */
export function diffSummary(board: Pick<TimeTravelBoard, 'tasks' | 'added'>): string {
  const changed = board.tasks.filter((t) => t.change === 'changed').length;
  const removed = board.tasks.filter((t) => t.change === 'removed').length;
  const parts = [
    changed > 0 ? `${changed} changed` : '',
    removed > 0 ? `${removed} removed since` : '',
    board.added.length > 0 ? `${board.added.length} added since` : '',
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : 'Same as now';
}

/** Slider step of the time-travel scrubber. */
export const TIME_TRAVEL_STEP_MS = 60_000;

/** `ms` clamped into `[fromMs, toMs]` and rounded down to the slider step (the newest end is kept exact). */
export function clampMoment(ms: number, fromMs: number, toMs: number): number {
  if (ms >= toMs) return toMs;
  if (ms <= fromMs) return fromMs;
  return fromMs + Math.floor((ms - fromMs) / TIME_TRAVEL_STEP_MS) * TIME_TRAVEL_STEP_MS;
}
