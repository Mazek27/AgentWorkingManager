import type { ChangeMetric, ProjectChanges } from '@awm/shared';

export type ChangeTone = 'good' | 'bad' | 'neutral';
export type ChangeDirection = 'up' | 'down';
export type ChangeKey = 'done' | 'newQuestions' | 'blocked' | 'inReview' | 'orphaned' | 'costUsd';

export interface ChangeRow {
  key: ChangeKey;
  label: string;
  /** The value in the window (shown through a NumberTicker). */
  value: number;
  /** `Intl.NumberFormat` options of `value` (USD for the cost row). */
  format?: Intl.NumberFormatOptions;
  /** `+2 vs 1 before`, `same as before`, `right now`. */
  change: string;
  tone: ChangeTone;
  /** Arrow: the value went up / down against the previous window; null = no arrow (unchanged or no previous window). */
  direction: ChangeDirection | null;
}

const USD: Intl.NumberFormatOptions = { style: 'currency', currency: 'USD' };
const round = (n: number) => Math.round(n * 10_000) / 10_000;

/** Sums the same counter over several projects; `previous` stays null when any project cannot tell it. */
export function sumMetrics(metrics: readonly ChangeMetric[]): ChangeMetric {
  const previous = metrics.every((m) => m.previous !== null)
    ? round(metrics.reduce((n, m) => n + (m.previous as number), 0))
    : null;
  return { current: round(metrics.reduce((n, m) => n + m.current, 0)), previous };
}

/** The windows of several projects as one (all start at the same `since`, `until` is the newest). */
export function mergeChanges(list: readonly ProjectChanges[]): ProjectChanges | null {
  const first = list[0];
  if (!first) return null;
  const sum = (pick: (c: ProjectChanges) => ChangeMetric) => sumMetrics(list.map(pick));
  return {
    projectId: list.length === 1 ? first.projectId : '',
    since: first.since,
    until: list.reduce((u, c) => (c.until > u ? c.until : u), first.until),
    previousSince: first.previousSince,
    done: sum((c) => c.done),
    newQuestions: sum((c) => c.newQuestions),
    blocked: sum((c) => c.blocked),
    inReview: sum((c) => c.inReview),
    orphaned: sum((c) => c.orphaned),
    costUsd: sum((c) => c.costUsd),
  };
}

const signed = (delta: number, usd: boolean): string => {
  const abs = Math.abs(delta);
  return `${delta > 0 ? '+' : '-'}${usd ? `$${abs.toFixed(2)}` : abs}`;
};

/**
 * One row. `good` is the direction that counts as good (null = never judged); `alarmIfAny` marks a board-state
 * counter (no previous window, so no arrow) that is bad while above zero.
 */
function rowFor(
  key: ChangeKey,
  label: string,
  m: ChangeMetric,
  opts: { good: ChangeDirection | null; alarmIfAny?: boolean; usd?: boolean },
): ChangeRow {
  const usd = opts.usd === true;
  const base = { key, label, value: m.current, ...(usd ? { format: USD } : {}) };
  if (m.previous === null) {
    const tone: ChangeTone = opts.alarmIfAny ? (m.current > 0 ? 'bad' : 'good') : 'neutral';
    return { ...base, change: 'right now', tone, direction: null };
  }
  const delta = round(m.current - m.previous);
  if (delta === 0) return { ...base, change: 'same as before', tone: 'neutral', direction: null };
  const direction: ChangeDirection = delta > 0 ? 'up' : 'down';
  const tone: ChangeTone = opts.good === null ? 'neutral' : opts.good === direction ? 'good' : 'bad';
  const before = usd ? `$${m.previous.toFixed(2)}` : String(m.previous);
  return { ...base, change: `${signed(delta, usd)} vs ${before} before`, tone, direction };
}

/** The rows from the two windows of `changes`: done, questions, blocked, in review, orphaned, cost. */
export function changeRows(c: ProjectChanges): ChangeRow[] {
  return [
    rowFor('done', 'Tasks done', c.done, { good: 'up' }),
    rowFor('newQuestions', 'New questions', c.newQuestions, { good: 'down' }),
    rowFor('blocked', 'Blocked', c.blocked, { good: 'down', alarmIfAny: true }),
    rowFor('inReview', 'In review', c.inReview, { good: null }),
    rowFor('orphaned', 'Orphaned agents', c.orphaned, { good: 'down', alarmIfAny: true }),
    rowFor('costUsd', 'Cost', c.costUsd, { good: null, usd: true }),
  ];
}

/** True when every counter is zero in the window and the previous one (nothing to report). */
export function isQuiet(c: ProjectChanges): boolean {
  return [c.done, c.newQuestions, c.blocked, c.inReview, c.orphaned, c.costUsd].every(
    (m) => m.current === 0 && (m.previous ?? 0) === 0,
  );
}
