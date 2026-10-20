/** Pure helpers of the sprint velocity chart: series from the completion snapshots, average and bar geometry. */
import type { SprintWithStats } from '@awm/shared';
import { CHART_SIZE, type ChartSize } from '@/lib/projects/forecast';
import { formatHours } from '@/lib/sprints/sprints';

/** Most recent completed sprints shown. */
export const VELOCITY_MAX_SPRINTS = 10;
/** Sprints in the average line. */
export const VELOCITY_AVERAGE_WINDOW = 3;

export interface VelocityPoint {
  id: string;
  name: string;
  plannedHours: number;
  doneHours: number;
  plannedCount: number;
  doneCount: number;
  /** set by `simpleVelocitySeries`: the sprint is still running (live numbers) */
  active?: boolean;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const hours = (minutes: number) => round1(minutes / 60);

/** Completed sprints (with a snapshot), oldest -> newest by completion time, the last 10. */
export function velocitySeries(sprints: readonly SprintWithStats[]): VelocityPoint[] {
  return sprints
    .filter((s) => s.state === 'completed' && s.completedStats !== null)
    .sort((a, b) => (a.completedAt ?? '').localeCompare(b.completedAt ?? ''))
    .slice(-VELOCITY_MAX_SPRINTS)
    .map((s) => {
      const c = s.completedStats!;
      return {
        id: s.id,
        name: s.name,
        plannedHours: hours(c.estimatedMinutes),
        doneHours: hours(c.doneMinutes),
        plannedCount: c.total,
        doneCount: c.done,
      };
    });
}

/** Completed sprints plus the active one (live numbers, last), oldest -> newest, the last 10. */
export function simpleVelocitySeries(sprints: readonly SprintWithStats[]): VelocityPoint[] {
  const done: VelocityPoint[] = velocitySeries(sprints).map((p) => ({ ...p, active: false }));
  const active = sprints.find((s) => s.state === 'active');
  if (active) {
    const c = active.stats;
    done.push({
      id: active.id,
      name: active.name,
      plannedHours: hours(c.estimatedMinutes),
      doneHours: hours(c.doneMinutes),
      plannedCount: c.total,
      doneCount: c.done,
      active: true,
    });
  }
  return done.slice(-VELOCITY_MAX_SPRINTS);
}

/** Mean done hours of the last `window` sprints (null for an empty series). */
export function averageVelocity(series: readonly VelocityPoint[], window = VELOCITY_AVERAGE_WINDOW): number | null {
  const last = series.slice(-window);
  if (last.length === 0) return null;
  return round1(last.reduce((a, p) => a + p.doneHours, 0) / last.length);
}

/** Smallest "nice" tick step (1, 2, 5 x 10^k) giving at most ~4 intervals up to `max`. */
function niceStep(max: number): number {
  const raw = Math.max(max, 1) / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const n = raw / pow;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * pow;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VelocityGeometry {
  size: ChartSize;
  yMax: number;
  yTicks: Array<{ value: number; y: number }>;
  /** y of the dashed average line (null without data) */
  averageY: number | null;
  groups: Array<{ id: string; name: string; label: string; cx: number; planned: Rect; done: Rect }>;
}

const fmt = (n: number) => Math.round(n * 10) / 10;

/** `Sprint 4: 12h done of 15h planned, 5 of 6 tasks`. */
export function sprintLabel(p: VelocityPoint): string {
  return `${p.name}${p.active ? ' (active)' : ''}: ${formatHours(Math.round(p.doneHours * 60))} done of ${formatHours(Math.round(p.plannedHours * 60))} planned, ${p.doneCount} of ${p.plannedCount} tasks`;
}

/** Two bars per sprint (planned outline, done solid) in one band, y in hours. */
export function velocityGeometry(series: readonly VelocityPoint[], size: ChartSize = CHART_SIZE): VelocityGeometry {
  const { width, height, pad } = size;
  const innerW = width - pad.l - pad.r;
  const innerH = height - pad.t - pad.b;
  const max = Math.max(0, ...series.flatMap((p) => [p.plannedHours, p.doneHours]));
  const step = niceStep(max);
  const yMax = Math.max(step, Math.ceil(max / step) * step);
  const y = (v: number) => fmt(pad.t + innerH - (v / yMax) * innerH);
  const bottom = height - pad.b;
  const slot = innerW / Math.max(1, series.length);
  const bw = Math.max(3, Math.min(24, slot * 0.34));
  const gap = 2;
  const avg = averageVelocity(series);
  const bar = (v: number, x: number): Rect => ({ x: fmt(x), y: y(v), width: fmt(bw), height: fmt(bottom - y(v)) });
  return {
    size,
    yMax,
    yTicks: Array.from({ length: Math.round(yMax / step) + 1 }, (_, i) => ({
      value: round1(i * step),
      y: y(i * step),
    })),
    averageY: avg === null ? null : y(avg),
    groups: series.map((p, i) => {
      const cx = pad.l + slot * (i + 0.5);
      return {
        id: p.id,
        name: p.name,
        label: sprintLabel(p),
        cx: fmt(cx),
        planned: bar(p.plannedHours, cx - gap / 2 - bw),
        done: bar(p.doneHours, cx + gap / 2),
      };
    }),
  };
}

/** X label: the name cut to `max` characters. */
export function truncateName(name: string, max = 8): string {
  return name.length > max ? `${name.slice(0, max - 1)}…` : name;
}
