/**
 * Recurring-task schedule helpers (Settings "Recurring tasks"): the next-runs preview computed in the browser with the
 * shared cron module (the same code the server schedules with), run-time formatting in the schedule's zone, and the
 * form state <-> REST input mapping.
 */
import {
  type CreateScheduleInput,
  cronProblem,
  isValidTimeZone,
  nextCronRuns,
  SCHEDULE_PREVIEW_RUNS,
  type Schedule,
  type UpdateScheduleInput,
} from '@awm/shared';

export interface RunsPreview {
  /** The next runs (empty while the expression is empty or invalid). */
  runs: Date[];
  /** Why there is no preview (bad cron or time zone), else null. */
  error: string | null;
}

/** The next `n` runs of `cron` in `timeZone` after `now`; an empty expression is no error (the form is not filled yet). */
export function previewRuns(cron: string, timeZone: string, now: Date, n: number = SCHEDULE_PREVIEW_RUNS): RunsPreview {
  const expression = cron.trim();
  if (expression === '') return { runs: [], error: null };
  const problem = cronProblem(expression);
  if (problem) return { runs: [], error: problem };
  const zone = timeZone.trim() || 'UTC';
  if (!isValidTimeZone(zone)) return { runs: [], error: `Unknown time zone: ${zone}` };
  return { runs: nextCronRuns(expression, now, n, zone), error: null };
}

/**
 * The stored `nextRunAt` and the runs after it (`n` in all), as the server will run them; empty while paused (or when
 * the expression never fires again).
 */
export function upcomingRuns(
  s: Pick<Schedule, 'cron' | 'timezone' | 'enabled' | 'nextRunAt'>,
  n: number = SCHEDULE_PREVIEW_RUNS,
): Date[] {
  if (!s.enabled || !s.nextRunAt) return [];
  try {
    // Start from the stored run itself: recomputing from it would drop a DST-shifted time (02:30 -> 03:30).
    const first = new Date(s.nextRunAt);
    return n <= 0 ? [] : [first, ...nextCronRuns(s.cron, first, n - 1, s.timezone)];
  } catch {
    return [new Date(s.nextRunAt)];
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** `Mon 2026-10-12 09:00`: the wall-clock time of `at` in the zone (an unknown zone falls back to UTC). */
export function formatRunTime(at: Date | string, timeZone: string): string {
  const zone = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(zone, f);
  }
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(typeof at === 'string' ? new Date(at) : at)) p[part.type] = part.value;
  return `${p.weekday} ${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** The browser's IANA time zone (default of a new schedule), UTC when unknown. */
export function browserTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone && isValidTimeZone(zone) ? zone : 'UTC';
  } catch {
    return 'UTC';
  }
}

const sameNames = (a: string[], b: string[]) => {
  const lower = new Set(b.map((x) => x.toLowerCase()));
  return a.length === b.length && a.every((x) => lower.has(x.toLowerCase()));
};

/** Edit state of the schedule form; `template` / `milestone` are names, `''` = none. */
export interface ScheduleFormState {
  name: string;
  cron: string;
  timezone: string;
  title: string;
  description: string;
  template: string;
  milestone: string;
  /** Label names. */
  labels: string[];
  enabled: boolean;
}

export function emptyScheduleForm(timezone: string): ScheduleFormState {
  return {
    name: '',
    cron: '0 9 * * 1',
    timezone,
    title: '',
    description: '',
    template: '',
    milestone: '',
    labels: [],
    enabled: true,
  };
}

export function scheduleFormFrom(s: Schedule): ScheduleFormState {
  return {
    name: s.name,
    cron: s.cron,
    timezone: s.timezone,
    title: s.title,
    description: s.description ?? '',
    template: s.template ?? '',
    milestone: s.milestone ?? '',
    labels: [...s.labels],
    enabled: s.enabled,
  };
}

/** The form can be submitted: name, cron, title and zone given, and the preview found no problem. */
export function canSubmitSchedule(s: ScheduleFormState, preview: RunsPreview): boolean {
  return (
    s.name.trim() !== '' &&
    s.cron.trim() !== '' &&
    s.title.trim() !== '' &&
    s.timezone.trim() !== '' &&
    preview.error === null
  );
}

export function toCreateScheduleInput(s: ScheduleFormState): CreateScheduleInput {
  const description = s.description.trim();
  return {
    name: s.name.trim(),
    cron: s.cron.trim(),
    timezone: s.timezone.trim(),
    title: s.title.trim(),
    ...(description ? { description } : {}),
    ...(s.template ? { template: s.template } : {}),
    ...(s.milestone ? { milestone: s.milestone } : {}),
    ...(s.labels.length > 0 ? { labels: s.labels } : {}),
    enabled: s.enabled,
  };
}

/**
 * Only the changed fields (an empty patch = nothing to save); cleared description / template / milestone = null;
 * `labels` (the whole set) when it differs as a set (case-insensitively).
 */
export function toScheduleUpdatePatch(s: ScheduleFormState, cur: Schedule): UpdateScheduleInput {
  const patch: UpdateScheduleInput = {};
  const name = s.name.trim();
  const cron = s.cron.trim();
  const timezone = s.timezone.trim();
  const title = s.title.trim();
  const description = s.description.trim() || null;
  const template = s.template || null;
  const milestone = s.milestone || null;
  if (name !== cur.name) patch.name = name;
  if (cron !== cur.cron) patch.cron = cron;
  if (timezone !== cur.timezone) patch.timezone = timezone;
  if (title !== cur.title) patch.title = title;
  if (description !== cur.description) patch.description = description;
  if (template !== cur.template) patch.template = template;
  if (milestone !== cur.milestone) patch.milestone = milestone;
  if (!sameNames(s.labels, cur.labels)) patch.labels = s.labels;
  if (s.enabled !== cur.enabled) patch.enabled = s.enabled;
  return patch;
}

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * A cron expression in plain words for the common shapes (`Daily 08:00`, `Weekdays 09:00`, `Every Monday 08:00`);
 * anything else comes back unchanged.
 */
export function describeCron(expr: string): string {
  const m = /^\s*(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+(\*|[0-7]|1-5)\s*$/.exec(expr);
  if (!m) return expr;
  const minute = Number(m[1]);
  const hour = Number(m[2]);
  if (minute > 59 || hour > 23) return expr;
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const dow = m[3]!;
  if (dow === '*') return `Daily ${time}`;
  if (dow === '1-5') return `Weekdays ${time}`;
  return `Every ${WEEKDAY_NAMES[Number(dow) % 7]} ${time}`;
}
