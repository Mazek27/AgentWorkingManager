import { DUE_SOON_DAYS, daysBetween, type Status } from '@awm/shared';

/** Due state of a task (CONTRACT "Due dates"): `overdue` / `soon` / `later`, or null (no date, or `done`). */
export type DueState = 'overdue' | 'soon' | 'later';

const pad = (n: number) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The viewer's local calendar day (`YYYY-MM-DD`): "today" for the due-date chips and the `due` filter. */
export function localToday(now: Date | number = new Date()): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * `overdue` (dueDate before today), `soon` (today .. today + DUE_SOON_DAYS) or `later`; null without a due date or
 * when the task is `done` (`in_review` counts as open). `dueDate` may be missing on a server from before the column.
 */
export function dueState(task: { dueDate?: string | null; status: Status }, today: string): DueState | null {
  if (!task.dueDate || task.status === 'done') return null;
  const days = daysBetween(today, task.dueDate);
  if (days < 0) return 'overdue';
  return days <= DUE_SOON_DAYS ? 'soon' : 'later';
}

/** `Oct 20` (`Oct 20, 2027` outside today's year). */
export function shortDate(date: string, today: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return `${MONTHS[m - 1]} ${d}${date.slice(0, 4) === today.slice(0, 4) ? '' : `, ${y}`}`;
}

/** Chip text: `3d overdue`, `Due today`, `Due tomorrow`, `Due Oct 20`. */
export function dueLabel(dueDate: string, today: string): string {
  const days = daysBetween(today, dueDate);
  if (days < 0) return `${-days}d overdue`;
  if (days === 0) return 'Due today';
  if (days === 1) return 'Due tomorrow';
  return `Due ${shortDate(dueDate, today)}`;
}

/** Tooltip: `Due 2026-10-20 (3 days overdue)` / `(today)` / `(in 2 days)`. */
export function dueTip(dueDate: string, today: string): string {
  const days = daysBetween(today, dueDate);
  const n = Math.abs(days);
  const unit = n === 1 ? 'day' : 'days';
  const rel = days === 0 ? 'today' : days < 0 ? `${n} ${unit} overdue` : `in ${n} ${unit}`;
  return `Due ${dueDate} (${rel})`;
}
