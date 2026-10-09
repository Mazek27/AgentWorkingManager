import { nextCronRun } from '@awm/shared';

/** Bound for the catch-up walk (a per-minute schedule after a long downtime); beyond it the last reached run dates the run. */
export const CATCH_UP_STEPS = 20_000;

/** The next occurrence of `cron` after `from` as ISO, or null when the expression never fires again. */
export const nextCronRunIso = (cron: string, from: Date, timezone: string): string | null =>
  nextCronRun(cron, from, timezone)?.toISOString() ?? null;

/**
 * The most recent occurrence at or before `at`, starting from the stored `nextRunAt` (which is itself due). Shared by
 * the due-row runners (recurring tasks, project digest): they claim a due row inside an IMMEDIATE transaction, do one
 * catch-up run dated by this value, advance `nextRunAt` past `at` in the same transaction and publish after commit.
 */
export function latestRunUpTo(s: { cron: string; timezone: string; nextRunAt: string | null }, at: Date): Date {
  let latest = new Date(s.nextRunAt!);
  for (let i = 0; i < CATCH_UP_STEPS; i++) {
    const next = nextCronRun(s.cron, latest, s.timezone);
    if (!next || next.getTime() > at.getTime()) break;
    latest = next;
  }
  return latest;
}
