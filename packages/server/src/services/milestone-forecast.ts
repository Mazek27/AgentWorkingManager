import {
  type ActivityType,
  FORECAST_INTRADAY_MAX_HOURS,
  FORECAST_INTRADAY_STEP_MINUTES,
  FORECAST_MIN_DATA_DAYS,
  FORECAST_VELOCITY_DAYS,
  type MilestoneForecast,
  type MilestoneForecastPoint,
  type MilestoneRisk,
} from '@awm/shared';

const DAY_MS = 86_400_000;
/** Longest burn-down returned (days); older days are dropped. */
const MAX_POINTS = 366;
/** A projected finish that uses more than this share of the remaining time to the due date is `at_risk`. */
const AT_RISK_SHARE = 0.8;

/** One activity row of a milestone task, ordered by `createdAt`, then insertion. */
export interface ForecastRow {
  type: ActivityType;
  taskId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ForecastInput {
  milestone: { id: string; name: string; dueDate: string | null; createdAt: string };
  /** Live tasks that are or were in the milestone (the latter found through `task.updated` `milestoneId {from, to}` rows). */
  tasks: Array<{ id: string; status: string; createdAt: string; milestoneId?: string | null }>;
  rows: ForecastRow[];
  /** ms since epoch */
  now: number;
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const endOfDay = (date: string) => Date.parse(`${date}T23:59:59.999Z`);
const addDays = (date: string, n: number) => dayOf(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS);
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

interface Track {
  /** ms the task counts as part of the milestone */
  addedAt: number;
  /** ms it left the milestone (it counts until then); undefined while it is in */
  removedAt: number | undefined;
  /** done/not-done transitions, ascending */
  changes: Array<{ at: number; done: boolean }>;
  initialDone: boolean;
}

const isDoneAt = (t: Track, at: number): boolean => {
  let done = t.initialDone;
  for (const c of t.changes) {
    if (c.at > at) break;
    done = c.done;
  }
  return done;
};

/**
 * Pure milestone forecast (CONTRACT "Milestone forecast"): replays `task.created` / `task.status_changed` /
 * `task.updated {changed: ['milestoneId']}` of the tasks that are or were in the milestone into daily open / done counts (UTC
 * days), the velocity of the last 7 days, a linear `etaDate` and a `risk` against the due date. Any status other
 * than `done` counts as open.
 */
export function computeMilestoneForecast({ milestone, tasks, rows, now }: ForecastInput): MilestoneForecast {
  const startMs = Date.parse(milestone.createdAt);
  const today = dayOf(now);

  const byTask = new Map<string, ForecastRow[]>();
  for (const r of rows) {
    if (!r.taskId) continue;
    const list = byTask.get(r.taskId);
    if (list) list.push(r);
    else byTask.set(r.taskId, [r]);
  }

  const tracks: Track[] = tasks.map((task) => {
    const own = byTask.get(task.id) ?? [];
    let addedAt = Date.parse(task.createdAt);
    let removedAt: number | undefined;
    const changes: Track['changes'] = [];
    let initial: string | undefined;
    let firstFrom: string | undefined;
    for (const r of own) {
      const at = Date.parse(r.createdAt);
      if (r.type === 'task.created' && typeof r.payload.status === 'string') initial ??= r.payload.status;
      else if (r.type === 'task.status_changed' && typeof r.payload.to === 'string') {
        if (firstFrom === undefined && typeof r.payload.from === 'string') firstFrom = r.payload.from;
        changes.push({ at, done: r.payload.to === 'done' });
      } else if (
        r.type === 'task.updated' &&
        Array.isArray(r.payload.changed) &&
        r.payload.changed.includes('milestoneId')
      ) {
        const move = r.payload.milestoneId;
        if (move !== null && typeof move === 'object') {
          // `{from, to}` (milestone ids or null): joining starts the count, leaving ends it. A first row that
          // leaves this milestone means the task was in it since creation.
          const { from, to } = move as { from?: unknown; to?: unknown };
          if (to === milestone.id) {
            addedAt = at;
            removedAt = undefined;
          } else if (from === milestone.id) removedAt = at;
        } else {
          // Legacy row (no old / new value): the last move counts as the join.
          addedAt = Math.max(addedAt, at);
        }
      }
    }
    // A task currently in this milestone never counts as removed (an old server's legacy row can follow a leave row).
    if (task.milestoneId === milestone.id) removedAt = undefined;
    // Rows can be missing (restored board): fall back to the first recorded `from`, else the current status.
    const initialStatus = initial ?? firstFrom ?? task.status;
    return { addedAt: Math.max(addedAt, startMs), removedAt, changes, initialDone: initialStatus === 'done' };
  });

  const countAt = (at: number) => {
    let total = 0;
    let done = 0;
    for (const t of tracks) {
      if (t.addedAt > at || (t.removedAt !== undefined && t.removedAt <= at)) continue;
      total++;
      if (isDoneAt(t, at)) done++;
    }
    return { total, done, open: total - done };
  };

  const firstDay = dayOf(startMs) > today ? today : dayOf(startMs);
  const spanDays = Math.min(daysBetween(firstDay, today), MAX_POINTS - 1);
  const points: MilestoneForecastPoint[] = [];
  for (let i = spanDays; i >= 0; i--) {
    const date = addDays(today, -i);
    const { total, open, done } = countAt(Math.min(endOfDay(date), now));
    points.push({ date, total, open, done });
  }

  // Short milestones also get 30-minute buckets (additive `intraday`, the daily `points` stay as they are).
  const stepMs = FORECAST_INTRADAY_STEP_MINUTES * 60_000;
  const rangeStart = Math.floor(Math.min(startMs, now) / stepMs) * stepMs;
  const lastBucket = Math.ceil(now / stepMs) * stepMs;
  const dueEnd = milestone.dueDate ? Date.parse(`${milestone.dueDate}T00:00:00Z`) + DAY_MS : 0;
  const rangeEnd = Math.max(lastBucket, dueEnd);
  let intraday: MilestoneForecast['intraday'] = null;
  if (rangeEnd - rangeStart <= FORECAST_INTRADAY_MAX_HOURS * 3_600_000) {
    const iso = (ms: number) => new Date(ms).toISOString();
    const pts: NonNullable<MilestoneForecast['intraday']>['points'] = [];
    for (let t = rangeStart; t <= lastBucket; t += stepMs) {
      const { total, open, done } = countAt(Math.min(t, now));
      pts.push({ at: iso(t), total, open, done });
    }
    intraday = {
      stepMinutes: FORECAST_INTRADAY_STEP_MINUTES,
      points: pts,
      ideal:
        milestone.dueDate && dueEnd > rangeStart
          ? [
              { at: pts[0]!.at, open: pts[0]!.open },
              { at: iso(dueEnd), open: 0 },
            ]
          : null,
      to: iso(rangeEnd),
    };
  }

  const nowCounts = countAt(now);
  const window = Math.max(1, Math.min(FORECAST_VELOCITY_DAYS, points.length - 1));
  const windowStart = now - window * DAY_MS;
  // Only tasks that became done while in the milestone count: one that joined already done is not throughput.
  let closed = 0;
  for (const t of tracks) {
    if (t.addedAt > now) continue;
    const end = t.removedAt === undefined ? now : Math.min(t.removedAt, now);
    if (end <= windowStart) continue;
    if (isDoneAt(t, end) && !isDoneAt(t, Math.max(windowStart, t.addedAt))) closed++;
  }
  const velocityPerDay = closed / window;

  const open = nowCounts.open;
  const etaDate =
    open === 0
      ? nowCounts.total > 0
        ? today
        : null
      : velocityPerDay > 0
        ? addDays(today, Math.ceil(open / velocityPerDay))
        : null;

  const due = milestone.dueDate;
  let risk: MilestoneRisk = 'ok';
  if (open > 0 && due) {
    if (today > due) risk = 'late';
    else if (etaDate === null) risk = 'at_risk';
    else if (etaDate > due) risk = 'late';
    else {
      const needed = daysBetween(today, etaDate);
      const remaining = daysBetween(today, due);
      if (needed > remaining * AT_RISK_SHARE) risk = 'at_risk';
    }
  }

  const first = points[0]!;
  const ideal =
    due && due >= first.date
      ? [
          { date: first.date, open: first.open },
          { date: due, open: 0 },
        ]
      : null;

  return {
    milestoneId: milestone.id,
    name: milestone.name,
    dueDate: due,
    points,
    ideal,
    intraday,
    velocityPerDay,
    open,
    etaDate,
    risk,
    uncertain: points.length < FORECAST_MIN_DATA_DAYS,
    generatedAt: new Date(now).toISOString(),
  };
}
