/** Pure helpers of the Sprints tab (CONTRACT "Sprints"): dates are plain `YYYY-MM-DD`, counted in the viewer's local day. */
import { formatMinutes, type SprintStats, type SprintWithStats } from '@awm/shared';
import { countLabel } from '@/lib/format';

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The viewer's local calendar day as `YYYY-MM-DD` (the `today` argument of `daysLeft`). */
export function todayLocal(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

function dayNumber(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return Math.round(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1) / DAY_MS);
}

/** Whole days from `today` to the sprint's last day: 0 = ends today, negative = ended that many days ago. */
export function daysLeft(endDate: string, today: string): number {
  return dayNumber(endDate) - dayNumber(today);
}

/** "5 days left", "1 day left", "ends today", "ended 3 days ago". */
export function daysLeftLabel(endDate: string, today: string): string {
  const n = daysLeft(endDate, today);
  if (n > 0) return `${countLabel(n, 'day')} left`;
  if (n === 0) return 'ends today';
  return `ended ${countLabel(-n, 'day')} ago`;
}

/** Progress of a sprint: % of tasks done and % of the estimated minutes done (null while nothing is estimated). */
export function sprintProgress(stats: Pick<SprintStats, 'total' | 'done' | 'estimatedMinutes' | 'doneMinutes'>): {
  countPercent: number;
  minutesPercent: number | null;
} {
  const pct = (part: number, whole: number) => Math.min(100, Math.round((part / whole) * 100));
  return {
    countPercent: stats.total > 0 ? pct(stats.done, stats.total) : 0,
    minutesPercent: stats.estimatedMinutes > 0 ? pct(stats.doneMinutes, stats.estimatedMinutes) : null,
  };
}

/**
 * Whether an active sprint is behind (amber SprintProgressChip): fewer than a third of its tasks are done with one day
 * or less left (an overdue active sprint counts). A completed / planned sprint, or one without tasks, never is.
 */
export function isSprintBehind(sprint: Pick<SprintWithStats, 'state' | 'endDate' | 'stats'>, today: string): boolean {
  const { total, done } = sprint.stats;
  return sprint.state === 'active' && total > 0 && done * 3 < total && daysLeft(sprint.endDate, today) <= 1;
}

function shortDate(date: string, withYear: boolean): string {
  const [y, m, d] = date.split('-');
  const month = MONTHS[Number(m) - 1] ?? m;
  return `${month} ${Number(d)}${withYear ? `, ${y}` : ''}`;
}

/** "Oct 13 - Oct 26, 2026" (both years when they differ). */
export function formatSprintRange(startDate: string, endDate: string): string {
  const same = startDate.slice(0, 4) === endDate.slice(0, 4);
  return `${shortDate(startDate, !same)} - ${shortDate(endDate, true)}`;
}

/** Minutes as hours text: `0h`, `45m`, `2h`, `2h12`. */
export function formatHours(minutes: number): string {
  return minutes <= 0 ? '0h' : formatMinutes(minutes);
}

export const SPRINT_MODES = ['overview', 'planning'] as const;
export type SprintMode = (typeof SPRINT_MODES)[number];
export const DEFAULT_SPRINT_MODE: SprintMode = 'overview';

/** `?mode=` of the Sprints tab: `planning`, anything else = overview. */
export function parseSprintMode(raw: string | null): SprintMode {
  return raw === 'planning' ? 'planning' : DEFAULT_SPRINT_MODE;
}

export interface SprintOption {
  value: string;
  label: string;
  /** Completed sprints are read-only: only offered as the current value, disabled. */
  disabled?: boolean;
}

/**
 * Options for a sprint select: the active sprint, then the planned ones (by start date), then the `current` sprint
 * when it is completed (disabled). Backlog / "All" entries are added by the caller.
 */
export function sprintOptions(sprints: readonly SprintWithStats[], current?: string | null): SprintOption[] {
  const active = sprints.filter((s) => s.state === 'active');
  const planned = sprints.filter((s) => s.state === 'planned').sort((a, b) => a.startDate.localeCompare(b.startDate));
  const out: SprintOption[] = [
    ...active.map((s) => ({ value: s.id, label: `${s.name} (active)` })),
    ...planned.map((s) => ({ value: s.id, label: `${s.name} (planned)` })),
  ];
  const done = current ? sprints.find((s) => s.id === current && s.state === 'completed') : undefined;
  if (done) out.push({ value: done.id, label: `${done.name} (completed)`, disabled: true });
  return out;
}
