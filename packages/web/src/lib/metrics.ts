import { METRICS_MAX_WINDOW_MS, STATUSES, type Status, type StatusMs } from '@awm/shared';

/** Duration as `<1m`, `42m`, `1h 05m`, `3d 04h`. */
export function formatDuration(ms: number): string {
  const totalMin = Math.floor(Math.max(0, ms) / 60_000);
  if (totalMin < 1) return '<1m';
  if (totalMin < 60) return `${totalMin}m`;
  const totalH = Math.floor(totalMin / 60);
  if (totalH < 24) return `${totalH}h ${String(totalMin % 60).padStart(2, '0')}m`;
  return `${Math.floor(totalH / 24)}d ${String(totalH % 24).padStart(2, '0')}h`;
}

const HOUR = 60 * 60 * 1000;

/** Window choices of the Metrics tab (URL `?range=`); `30d` is the server default (no `from` sent). */
export const METRICS_RANGES = [
  { id: '7d', label: '7d', ms: 7 * 24 * HOUR },
  { id: '30d', label: '30d', ms: null },
  { id: 'all', label: 'All', ms: METRICS_MAX_WINDOW_MS },
] as const;
export type MetricsRange = (typeof METRICS_RANGES)[number]['id'];
export const DEFAULT_METRICS_RANGE: MetricsRange = '30d';

export function parseMetricsRange(value: string | null | undefined): MetricsRange {
  return METRICS_RANGES.find((r) => r.id === value)?.id ?? DEFAULT_METRICS_RANGE;
}

/** Query string of `GET /api/projects/:id/metrics` for a range ending at `now`. */
export function metricsSearch(range: MetricsRange, includeSubtasks: boolean, now: number = Date.now()): string {
  const params = new URLSearchParams();
  const ms = METRICS_RANGES.find((r) => r.id === range)?.ms ?? null;
  // `to` is sent with `from` so the server measures exactly `ms` ("all" = the 366-day maximum, never over it).
  if (ms !== null) {
    params.set('from', new Date(now - ms).toISOString());
    params.set('to', new Date(now).toISOString());
  }
  if (includeSubtasks) params.set('includeSubtasks', 'true');
  const s = params.toString();
  return s ? `?${s}` : '';
}

/** Order of the stacked status bar. */
export const METRICS_STATUS_ORDER = ['todo', 'in_progress', 'blocked', 'done'] as const satisfies readonly Status[];

/** Percent share of each status (0 when the total is 0); rounded to one decimal. */
export function statusShares(ms: StatusMs): Record<Status, number> {
  const total = STATUSES.reduce((sum, s) => sum + ms[s], 0);
  const out = { todo: 0, in_progress: 0, done: 0, blocked: 0 } as Record<Status, number>;
  if (total > 0) for (const s of STATUSES) out[s] = Math.round((ms[s] / total) * 1000) / 10;
  return out;
}

/** Total time of a task / subtask / the project across the four statuses. */
export function totalMs(ms: StatusMs): number {
  return STATUSES.reduce((sum, s) => sum + Math.max(0, ms[s]), 0);
}

/** Longest total first (stable: ties keep the server's order, most recent activity first); a new array. */
export function sortByTotal<T extends { statusMs: StatusMs }>(items: readonly T[]): T[] {
  return items
    .map((item, i) => ({ item, i, total: totalMs(item.statusMs) }))
    .sort((a, b) => b.total - a.total || a.i - b.i)
    .map((x) => x.item);
}

/** The first `n` items (the "top 5" of a longest-first list). */
export function topN<T>(items: readonly T[], n: number): T[] {
  return items.slice(0, Math.max(0, n));
}

/** How many tasks the Time-in-status card lists before "Show all". */
export const METRICS_TOP_TASKS = 5;

const SHARE_LABELS: Record<Status, string> = { todo: 'todo', in_progress: 'in progress', blocked: 'blocked', done: 'done' };

/**
 * `41% todo · 44% in progress · 15% blocked`: whole-percent shares of the statuses with time, in bar order
 * (statuses without time are left out; `''` when there is no time at all).
 */
export function sharesText(ms: StatusMs): string {
  const total = totalMs(ms);
  if (total <= 0) return '';
  return METRICS_STATUS_ORDER.filter((s) => ms[s] > 0)
    .map((s) => `${Math.round((ms[s] / total) * 100)}% ${SHARE_LABELS[s]}`)
    .join(' · ');
}

/** Width (percent, 0-100) of a per-task bar relative to the longest task; 0 when there is no longest. */
export function proportionPct(ms: number, maxMs: number): number {
  if (!(maxMs > 0) || !(ms > 0)) return 0;
  return Math.min(100, Math.round((ms / maxMs) * 1000) / 10);
}

/**
 * Footer of the task list: `Showing 5 of 24 tasks, longest first.` (`shown` rows of `total` = `totals.taskCount`,
 * which also counts archived, deleted and capped tasks); `All 24 tasks, longest first.` when everything is listed.
 */
export function tasksFooter(shown: number, total: number): string {
  const tasks = (n: number) => `${n} ${n === 1 ? 'task' : 'tasks'}`;
  return shown < total ? `Showing ${shown} of ${tasks(total)}, longest first.` : `All ${tasks(total)}, longest first.`;
}

/** Bar segment colours per status (metrics palette: lighter todo / blocked than the dots; tokens follow the theme). */
export const METRICS_BAR_CLASSES: Record<Status, string> = {
  todo: 'bg-dot-idle',
  in_progress: 'bg-accent',
  blocked: 'bg-amber-bar',
  done: 'bg-green',
};
