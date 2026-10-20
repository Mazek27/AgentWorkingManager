import {
  ESTIMATE_RATIO_BUCKETS,
  type EstimateErrorGroup,
  METRICS_MAX_WINDOW_MS,
  METRICS_THROUGHPUT_WEEKS_DEFAULT,
  STATUSES,
  type Status,
  type StatusMs,
  type ThroughputWeek,
} from '@awm/shared';
import { countLabel, formatDuration } from '@/lib/format';
import { STATUS_ORDER, statusLabel } from '@/lib/tasks/status';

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
export function metricsSearch(
  range: MetricsRange,
  includeSubtasks: boolean,
  now: number = Date.now(),
  weeks: number = METRICS_THROUGHPUT_WEEKS_DEFAULT,
): string {
  const params = new URLSearchParams();
  const ms = METRICS_RANGES.find((r) => r.id === range)?.ms ?? null;
  // `to` is sent with `from` so the server measures exactly `ms` ("all" = the 366-day maximum, never over it).
  if (ms !== null) {
    params.set('from', new Date(now - ms).toISOString());
    params.set('to', new Date(now).toISOString());
  }
  if (includeSubtasks) params.set('includeSubtasks', 'true');
  if (weeks !== METRICS_THROUGHPUT_WEEKS_DEFAULT) params.set('weeks', String(weeks));
  const s = params.toString();
  return s ? `?${s}` : '';
}

/** Milliseconds per status; `in_review` may be missing (subtasks and older payloads never have time in it). */
export type StatusMsLike = Omit<StatusMs, 'in_review'> & Partial<Pick<StatusMs, 'in_review'>>;

/** Time in `s` (0 when missing). */
export const msIn = (ms: StatusMsLike, s: Status): number => Math.max(0, ms[s] ?? 0);

/** Total time of a task / subtask / the project across the statuses. */
export function totalMs(ms: StatusMsLike): number {
  return STATUSES.reduce((sum, s) => sum + msIn(ms, s), 0);
}

/** Longest total first (stable: ties keep the server's order, most recent activity first); a new array. */
export function sortByTotal<T extends { statusMs: StatusMsLike }>(items: readonly T[]): T[] {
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

const SHARE_LABELS: Record<Status, string> = {
  todo: 'todo',
  in_progress: 'in progress',
  in_review: 'in review',
  blocked: 'blocked',
  done: 'done',
};

/**
 * `41% todo · 44% in progress · 15% blocked`: whole-percent shares of the statuses with time, in bar order
 * (statuses without time are left out; `''` when there is no time at all).
 */
export function sharesText(ms: StatusMsLike): string {
  const total = totalMs(ms);
  if (total <= 0) return '';
  return STATUS_ORDER.filter((s) => msIn(ms, s) > 0)
    .map((s) => `${Math.round((msIn(ms, s) / total) * 100)}% ${SHARE_LABELS[s]}`)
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
  const tasks = countLabel(total, 'task');
  return shown < total ? `Showing ${shown} of ${tasks}, longest first.` : `All ${tasks}, longest first.`;
}

/** Tooltip / accessible name of a stacked status bar: `To do: 1h 05m · In progress: 3h 20m` (empty when no time). */
export function barTitle(ms: StatusMsLike): string {
  return STATUS_ORDER.filter((s) => msIn(ms, s) > 0)
    .map((s) => `${statusLabel(s)}: ${formatDuration(msIn(ms, s))}`)
    .join(' · ');
}

/** Mean tasks completed per full week (the partial, current week is left out), one decimal; null without a full week. */
export function donePerWeek(buckets: readonly Pick<ThroughputWeek, 'completed' | 'partial'>[]): number | null {
  const full = buckets.filter((b) => !b.partial);
  if (full.length === 0) return null;
  const mean = full.reduce((sum, b) => sum + b.completed, 0) / full.length;
  return Math.round(mean * 10) / 10;
}

const ON_TARGET_BUCKET = ESTIMATE_RATIO_BUCKETS.findIndex((b) => b.key === '0.8-1.25');

/** Whole percent of estimated tasks whose actual time was within 0.8-1.25x of the estimate; null without any. */
export function estimateAccuracyPct(total: Pick<EstimateErrorGroup, 'count' | 'buckets'>): number | null {
  if (!(total.count > 0)) return null;
  return Math.round(((total.buckets[ON_TARGET_BUCKET] ?? 0) / total.count) * 100);
}

/**
 * A median duration for the KPI tiles: `2.1d` (one decimal of days) from a day up, `5.4h` from an hour, else whole
 * minutes (`25m`, agent tasks often close within the hour, where `0.0d` read as "no data"); an en dash for null.
 */
export function formatDays(ms: number | null | undefined): string {
  if (ms == null) return '–';
  const v = Math.max(0, ms);
  if (v >= 24 * HOUR) return `${(v / (24 * HOUR)).toFixed(1)}d`;
  if (v >= HOUR) return `${(v / HOUR).toFixed(1)}h`;
  return `${Math.round(v / 60_000)}m`;
}
