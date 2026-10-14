import type { ThroughputDay, ThroughputWeek } from '@awm/shared';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Start (ms, Monday 00:00 UTC) of the ISO week containing `ms`. */
export function weekStartOf(ms: number): number {
  const dayStart = Math.floor(ms / DAY_MS) * DAY_MS;
  const dow = (new Date(dayStart).getUTCDay() + 6) % 7; // Monday = 0
  return dayStart - dow * DAY_MS;
}

/** Start (ms) of the oldest of `weeks` buckets ending with the week of `nowMs`. */
export function throughputSpanStart(weeks: number, nowMs: number): number {
  return weekStartOf(nowMs) - (weeks - 1) * WEEK_MS;
}

/**
 * Weekly created/completed counts: exactly `weeks` ISO-week buckets (Monday 00:00 UTC), oldest first, zero-filled;
 * the last holds `nowMs` and is `partial`. Timestamps before the first bucket, after `nowMs` or invalid are ignored.
 */
export function computeThroughput(
  createdAts: string[],
  completedAts: string[],
  weeks: number,
  nowMs: number,
): ThroughputWeek[] {
  const start = throughputSpanStart(weeks, nowMs);
  const buckets: ThroughputWeek[] = Array.from({ length: weeks }, (_, i) => ({
    weekStart: new Date(start + i * WEEK_MS).toISOString().slice(0, 10),
    created: 0,
    completed: 0,
    partial: i === weeks - 1,
  }));
  const add = (list: string[], key: 'created' | 'completed') => {
    for (const iso of list) {
      const ms = Date.parse(iso);
      if (Number.isNaN(ms) || ms < start || ms > nowMs) continue;
      buckets[Math.floor((ms - start) / WEEK_MS)]![key]++;
    }
  };
  add(createdAts, 'created');
  add(completedAts, 'completed');
  return buckets;
}

/**
 * Completed counts per UTC day: exactly `days` buckets, oldest first, zero-filled; the last is today (`nowMs`) and
 * `partial`. Timestamps before the first day, after `nowMs` or invalid are ignored.
 */
export function computeDailyThroughput(completedAts: string[], days: number, nowMs: number): ThroughputDay[] {
  const start = Math.floor(nowMs / DAY_MS) * DAY_MS - (days - 1) * DAY_MS;
  const buckets: ThroughputDay[] = Array.from({ length: days }, (_, i) => ({
    date: new Date(start + i * DAY_MS).toISOString().slice(0, 10),
    completed: 0,
    partial: i === days - 1,
  }));
  for (const iso of completedAts) {
    const ms = Date.parse(iso);
    if (Number.isNaN(ms) || ms < start || ms > nowMs) continue;
    buckets[Math.floor((ms - start) / DAY_MS)]!.completed++;
  }
  return buckets;
}
