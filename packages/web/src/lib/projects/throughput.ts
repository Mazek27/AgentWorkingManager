/** Pure helpers of the Metrics throughput charts: the weeks choice (URL `?weeks=`), moving average and chart geometry. */
import { METRICS_THROUGHPUT_WEEKS_DEFAULT, type ThroughputDay, type ThroughputWeek } from '@awm/shared';
import { CHART_SIZE, type ChartSize } from '@/lib/projects/forecast';

/** Weeks choices of the Metrics tab; `8` is the server default (no `weeks` sent). */
export const METRICS_WEEKS = [4, 8, 12, 26] as const;
export type MetricsWeeks = (typeof METRICS_WEEKS)[number];
/** URL value type of the control: the number as a string (`?weeks=12`). */
export type MetricsWeeksParam = `${MetricsWeeks}`;
export const DEFAULT_METRICS_WEEKS: MetricsWeeksParam = `${METRICS_THROUGHPUT_WEEKS_DEFAULT}` as MetricsWeeksParam;

/** URL value to the weeks choice (default 8 for anything unknown). */
export function parseMetricsWeeks(value: string | null | undefined): MetricsWeeksParam {
  return METRICS_WEEKS.map((w) => `${w}` as MetricsWeeksParam).find((w) => w === value) ?? DEFAULT_METRICS_WEEKS;
}

/** Trailing moving average: element i is the mean of the last `window` values up to i (fewer at the start). */
export function movingAverage(values: readonly number[], window = 4): number[] {
  return values.map((_, i) => {
    const slice = values.slice(Math.max(0, i - window + 1), i + 1);
    return slice.reduce((a, b) => a + b, 0) / slice.length;
  });
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `2026-10-05` -> `5 Oct` (the date is a UTC day, no timezone shift). */
export function weekLabel(weekStart: string): string {
  const [, m, d] = weekStart.split('-');
  return `${Number(d)} ${MONTHS[Number(m) - 1] ?? ''}`;
}

/** True when every bucket has neither created nor completed tasks (or there are none). */
export const throughputIsEmpty = (buckets: readonly ThroughputWeek[]): boolean =>
  buckets.every((b) => b.created === 0 && b.completed === 0);

export interface ChartOptions {
  /** Smaller chart: shorter height, fewer tick labels. */
  compact?: boolean;
  size?: ChartSize;
}

const COMPACT_HEIGHT = 120;
const fmt = (n: number) => Math.round(n * 10) / 10;

function frame(buckets: readonly ThroughputWeek[], maxValue: number, opts: ChartOptions) {
  const base = opts.size ?? CHART_SIZE;
  const size: ChartSize = opts.compact ? { ...base, height: COMPACT_HEIGHT } : base;
  const { width, height, pad } = size;
  const innerW = width - pad.l - pad.r;
  const innerH = height - pad.t - pad.b;
  const yMax = Math.max(1, Math.ceil(maxValue));
  const y = (v: number) => fmt(pad.t + innerH - (v / yMax) * innerH);
  const slot = innerW / Math.max(1, buckets.length);
  const ticks = yMax <= 4 ? Array.from({ length: yMax + 1 }, (_, i) => i) : [0, Math.round(yMax / 2), yMax];
  // x labels: every k-th bucket so at most `maxLabels` are drawn (the last bucket is always labelled).
  const maxLabels = opts.compact ? 3 : 7;
  const step = Math.max(1, Math.ceil(buckets.length / maxLabels));
  const labelIdx = (i: number) => (buckets.length - 1 - i) % step === 0;
  return { size, pad, yMax, y, slot, ticks, labelIdx };
}

export interface BarGeometry {
  size: ChartSize;
  bars: Array<{
    x: number;
    y: number;
    width: number;
    height: number;
    weekStart: string;
    value: number;
    partial: boolean;
  }>;
  /** `x,y` pairs of the moving-average line (bar centres) */
  average: string;
  yMax: number;
  yTicks: Array<{ value: number; y: number }>;
  xLabels: Array<{ x: number; text: string }>;
}

/** Completed-per-week bars plus the 4-week moving average line. */
export function barGeometry(buckets: readonly ThroughputWeek[], opts: ChartOptions = {}): BarGeometry {
  const values = buckets.map((b) => b.completed);
  const avg = movingAverage(values, 4);
  const f = frame(buckets, Math.max(0, ...values, ...avg), opts);
  const bw = Math.max(2, f.slot * 0.62);
  const bottom = f.size.height - f.pad.b;
  const centre = (i: number) => f.pad.l + f.slot * (i + 0.5);
  return {
    size: f.size,
    bars: buckets.map((b, i) => {
      const top = f.y(b.completed);
      return {
        x: fmt(centre(i) - bw / 2),
        y: top,
        width: fmt(bw),
        height: fmt(bottom - top),
        weekStart: b.weekStart,
        value: b.completed,
        partial: b.partial,
      };
    }),
    average: avg.map((v, i) => `${fmt(centre(i))},${f.y(v)}`).join(' '),
    yMax: f.yMax,
    yTicks: f.ticks.map((value) => ({ value, y: f.y(value) })),
    xLabels: buckets.flatMap((b, i) => (f.labelIdx(i) ? [{ x: fmt(centre(i)), text: weekLabel(b.weekStart) }] : [])),
  };
}

export interface LineGeometry {
  size: ChartSize;
  created: string;
  completed: string;
  /** last point of each line (the "now" dots) */
  lastCreated: { x: number; y: number } | null;
  lastCompleted: { x: number; y: number } | null;
  yMax: number;
  yTicks: Array<{ value: number; y: number }>;
  xLabels: Array<{ x: number; text: string }>;
}

/** Created (solid) and completed (dashed) lines over the same weeks and one y scale. */
export function lineGeometry(buckets: readonly ThroughputWeek[], opts: ChartOptions = {}): LineGeometry {
  const f = frame(buckets, Math.max(0, ...buckets.map((b) => Math.max(b.created, b.completed))), opts);
  const x = (i: number) => fmt(f.pad.l + f.slot * (i + 0.5));
  const pts = (pick: (b: ThroughputWeek) => number) => buckets.map((b, i) => ({ x: x(i), y: f.y(pick(b)) }));
  const created = pts((b) => b.created);
  const completed = pts((b) => b.completed);
  const str = (p: Array<{ x: number; y: number }>) => p.map((q) => `${q.x},${q.y}`).join(' ');
  return {
    size: f.size,
    created: str(created),
    completed: str(completed),
    lastCreated: created[created.length - 1] ?? null,
    lastCompleted: completed[completed.length - 1] ?? null,
    yMax: f.yMax,
    yTicks: f.ticks.map((value) => ({ value, y: f.y(value) })),
    xLabels: buckets.flatMap((b, i) => (f.labelIdx(i) ? [{ x: x(i), text: weekLabel(b.weekStart) }] : [])),
  };
}

/** `aria-label` numbers: `5 Oct 3, 12 Oct 5 (partial)`. */
export const seriesText = (buckets: readonly ThroughputWeek[], pick: (b: ThroughputWeek) => number): string =>
  buckets.map((b) => `${weekLabel(b.weekStart)} ${pick(b)}${b.partial ? ' (partial)' : ''}`).join(', ');

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** `2026-10-12` -> `Mon` (the date is a UTC day, so the weekday is read in UTC, never local time). */
export function dayLabel(date: string): string {
  const t = Date.parse(`${date}T00:00:00Z`);
  return Number.isNaN(t) ? date : (WEEKDAYS[new Date(t).getUTCDay()] ?? date);
}

/** Sum of the daily completed counts (the "done in the last 7 days" number: a rolling 7-day total, not the calendar week). */
export const dailyDoneTotal = (days: readonly ThroughputDay[]): number => days.reduce((sum, d) => sum + d.completed, 0);
