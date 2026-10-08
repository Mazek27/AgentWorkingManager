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

/** Window choices of the metrics panel; `30d` is the server default (no `from` sent). */
export const METRICS_RANGES = [
  { id: '24h', label: '24 h', ms: 24 * HOUR },
  { id: '7d', label: '7 d', ms: 7 * 24 * HOUR },
  { id: '30d', label: '30 d', ms: null },
  { id: 'all', label: 'All', ms: METRICS_MAX_WINDOW_MS },
] as const;
export type MetricsRange = (typeof METRICS_RANGES)[number]['id'];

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

/** Bar segment colours per status (theme-aware via the `.dark` class). */
export const METRICS_BAR_CLASSES: Record<Status, string> = {
  todo: 'bg-slate-400 dark:bg-zinc-500',
  in_progress: 'bg-blue-500 dark:bg-blue-400',
  blocked: 'bg-amber-500 dark:bg-amber-400',
  done: 'bg-emerald-500 dark:bg-emerald-400',
};
