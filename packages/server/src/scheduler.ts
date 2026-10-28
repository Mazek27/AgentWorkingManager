import { canonicalTimeZone, DEFAULT_SCHEDULE_TIMEZONE, zonedDate } from '@awm/shared';
import { logger } from './log.js';
import type {
  AutoResumeService,
  CommitMetaService,
  DigestService,
  DueNotificationsService,
  PrKeySyncService,
  PrStatusService,
  ReviewService,
  SchedulesService,
  TipsService,
} from './services/index.js';

export const SCHEDULER_INTERVAL_MS = 60_000;

/** One job of the scheduler loop; `run` gets the tick's time and runs synchronously. */
export interface SchedulerJob {
  name: string;
  run(now: Date): void;
  /** Called by the scheduler's `stop()`: abandon work still in flight (async jobs), before the DB closes. */
  stop?(): void;
}

export interface SchedulerOptions {
  /** Time between ticks (default 60 s); `<= 0` disables the loop. The first tick runs at start. */
  intervalMs?: number;
  /** Clock passed to the jobs (default `new Date()`); injectable for tests. */
  now?: () => Date;
  /** Error sink of a failing job (default logger). */
  onError?: (job: string, err: unknown) => void;
}

/**
 * Runs every job at start and then once per interval (CONTRACT "Recurring tasks"), in order. The timer is unref'd, so
 * it never keeps the process alive; a failing job is reported and the next tick tries again, the other jobs still run.
 * `tick()` runs one round now (tests).
 */
export function startScheduler(
  jobs: readonly SchedulerJob[],
  opts: SchedulerOptions = {},
): { stop(): void; tick(): void } {
  const now = opts.now ?? (() => new Date());
  const onError =
    opts.onError ??
    ((job: string, err: unknown) => logger('scheduler').error(`scheduler job ${job} failed`, { job, err }));
  const tick = () => {
    const at = now();
    for (const job of jobs) {
      try {
        job.run(at);
      } catch (err) {
        onError(job.name, err);
      }
    }
  };
  const intervalMs = opts.intervalMs ?? SCHEDULER_INTERVAL_MS;
  if (!(intervalMs > 0)) return { stop: () => jobs.forEach((job) => job.stop?.()), tick };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return {
    stop: () => {
      clearInterval(timer);
      for (const job of jobs) job.stop?.();
    },
    tick,
  };
}

export interface RecurringTasksJobOptions {
  /** Info sink for "created N recurring task(s)" (default logger). */
  log?: (message: string) => void;
  /** Sink of a schedule that failed to run (default logger); it is retried after a backoff or disabled. */
  onError?: (message: string, err: unknown) => void;
}

/** The recurring-tasks job: creates the tasks of every due schedule (`schedules.runDue`). */
export function recurringTasksJob(
  schedules: Pick<SchedulesService, 'runDue'>,
  opts: RecurringTasksJobOptions = {},
): SchedulerJob {
  const log = opts.log ?? ((message: string) => logger('scheduler').info(message));
  const onError = opts.onError ?? ((message: string, err: unknown) => logger('scheduler').error(message, { err }));
  return {
    name: 'recurring-tasks',
    run(now) {
      const { created, failed } = schedules.runDue(now);
      if (created.length > 0) log(`created ${created.length} recurring task(s)`);
      for (const f of failed) {
        const state = f.disabled
          ? `; disabled after ${f.failures} failures in a row`
          : f.failures > 0
            ? ` (failure ${f.failures} in a row; retried after a backoff)`
            : '';
        onError(`schedule "${f.name}" (${f.scheduleId}) failed to run${state}`, f.error);
      }
    },
  };
}

export interface DigestJobOptions {
  /** Info sink for "queued N project digest(s)" (default logger). */
  log?: (message: string) => void;
  /** Sink of a digest that failed (default logger); it is retried after a backoff or switched off. */
  onError?: (message: string, err: unknown) => void;
}

/** The project-digest job: queues the digest of every project whose schedule is due (`digest.runDue`). */
export function projectDigestJob(digest: Pick<DigestService, 'runDue'>, opts: DigestJobOptions = {}): SchedulerJob {
  const log = opts.log ?? ((message: string) => logger('scheduler').info(message));
  const onError = opts.onError ?? ((message: string, err: unknown) => logger('scheduler').error(message, { err }));
  return {
    name: 'project-digest',
    run(now) {
      const { sent, mailed, skipped, failed } = digest.runDue(now);
      if (sent.length > 0) log(`queued ${sent.length} project digest(s)`);
      const mails = mailed.reduce((n, m) => n + m.deliveryIds.length, 0);
      if (mails > 0) log(`queued ${mails} project digest mail(s)`);
      for (const s of skipped) log(`project digest of ${s.projectId} skipped: ${s.reason}`);
      for (const f of failed) {
        const state = f.disabled
          ? `; turned off after ${f.failures} failures in a row`
          : f.failures > 0
            ? ` (failure ${f.failures} in a row; retried after a backoff)`
            : '';
        onError(`project digest of ${f.projectId} failed${state}`, f.error);
      }
    },
  };
}

/** The board-review job: runs the review of every project whose review schedule is due (`review.runDue`). */
export function projectReviewJob(review: Pick<ReviewService, 'runDue'>, opts: DigestJobOptions = {}): SchedulerJob {
  const log = opts.log ?? ((message: string) => logger('scheduler').info(message));
  const onError = opts.onError ?? ((message: string, err: unknown) => logger('scheduler').error(message, { err }));
  return {
    name: 'project-review',
    run(now) {
      const { ran, failed } = review.runDue(now);
      if (ran.length > 0) log(`ran ${ran.length} board review(s)`);
      for (const f of failed) {
        const state = f.disabled
          ? `; turned off after ${f.failures} failures in a row`
          : f.failures > 0
            ? ` (failure ${f.failures} in a row; retried after a backoff)`
            : '';
        onError(`board review of ${f.projectId} failed${state}`, f.error);
      }
    },
  };
}

export interface DueNotificationsJobOptions {
  /** Info sink (default logger). */
  log?: (message: string) => void;
}

/** The due-notifications job: records `task.due_soon` / `task.overdue` for tasks that newly entered either window. */
export function dueNotificationsJob(
  dueNotifications: Pick<DueNotificationsService, 'runDue'>,
  opts: DueNotificationsJobOptions = {},
): SchedulerJob {
  const log = opts.log ?? ((message: string) => logger('scheduler').info(message));
  return {
    name: 'due-notifications',
    run(now) {
      const { soon, overdue } = dueNotifications.runDue(now);
      if (soon.length + overdue.length > 0)
        log(`due notifications: ${soon.length} due soon, ${overdue.length} overdue`);
    },
  };
}

/** Poll interval of the PR key sync (CONTRACT "GitHub integration"). */
export const PR_KEY_SYNC_INTERVAL_MS = 5 * 60_000;

export interface PrKeySyncJobOptions {
  /** Info sink (default logger). */
  log?: (message: string) => void;
  /** Sink of an error (default logger). */
  onError?: (message: string, err: unknown) => void;
  /** Minimum time between two runs (default 5 min); the scheduler ticks every minute. */
  intervalMs?: number;
}

/**
 * The PR key sync poller (leader only): links PRs by task key for every project with `prKeyMatch` on
 * (`prKeySync.syncAll`). Runs at most every `intervalMs`, never overlaps itself (in-flight guard), and logs failures.
 */
export function prKeySyncJob(
  prKeySync: Pick<PrKeySyncService, 'syncAll'>,
  opts: PrKeySyncJobOptions = {},
): SchedulerJob {
  const log = opts.log ?? ((message: string) => logger('scheduler').info(message));
  const onError = opts.onError ?? ((message: string, err: unknown) => logger('scheduler').error(message, { err }));
  const intervalMs = opts.intervalMs ?? PR_KEY_SYNC_INTERVAL_MS;
  let inFlight = false;
  let lastStart = Number.NEGATIVE_INFINITY;
  let abort = new AbortController();
  return {
    name: 'pr-key-sync',
    run(now) {
      if (inFlight || now.getTime() - lastStart < intervalMs) return;
      if (abort.signal.aborted) abort = new AbortController();
      inFlight = true;
      lastStart = now.getTime();
      prKeySync
        .syncAll(now.getTime(), { signal: abort.signal })
        .then((r) => {
          if (r.linked > 0) log(`linked ${r.linked} pull request(s) to tasks by key`);
          for (const f of r.failed) onError(`PR key sync of project ${f.projectId} failed: ${f.message}`, f.message);
        })
        .catch((err: unknown) => onError('PR key sync failed', err))
        .finally(() => {
          inFlight = false;
        });
    },
    /** The run in flight stops before its next DB access (the server closes the DB right after). */
    stop() {
      abort.abort();
    },
  };
}

export interface PrStatusJobOptions {
  /** Info sink (default logger). */
  log?: (message: string) => void;
  /** Sink of a failed poll round (default logger); the next tick tries again. */
  onError?: (message: string, err: unknown) => void;
}

/**
 * The linked-PR status job (CONTRACT "PR status"): starts one `prStatus.refreshDue` round per tick in the background
 * (GitHub calls are async, jobs are not); a tick while the previous round is still running does nothing.
 */
export function prStatusJob(
  prStatus: Pick<PrStatusService, 'refreshDue'>,
  opts: PrStatusJobOptions = {},
): SchedulerJob & { idle(): Promise<void> } {
  const log = opts.log ?? ((message: string) => logger('scheduler').info(message));
  const onError = opts.onError ?? ((message: string, err: unknown) => logger('scheduler').error(message, { err }));
  let running: Promise<void> | null = null;
  let abort = new AbortController();
  return {
    name: 'pr-status',
    run(now) {
      if (running) return;
      if (abort.signal.aborted) abort = new AbortController();
      running = prStatus
        .refreshDue(now, { signal: abort.signal })
        .then((r) => {
          if (r.fetched > 0) log(`refreshed ${r.fetched} linked PR status(es)`);
        })
        .catch((err: unknown) => onError('PR status poll failed', err))
        .finally(() => {
          running = null;
        });
    },
    /** The round in flight stops before its next DB access (the server closes the DB right after). */
    stop() {
      abort.abort();
    },
    /** Resolves once the round in flight (if any) has finished (tests, shutdown). */
    async idle() {
      await running;
    },
  };
}

/**
 * The commit-metadata fallback job (CONTRACT "Commit metadata"): starts one `commitMeta.refreshDue` round per tick in the
 * background; a tick while the previous round is still running does nothing.
 */
export function commitMetaJob(
  commitMeta: Pick<CommitMetaService, 'refreshDue'>,
  opts: PrStatusJobOptions = {},
): SchedulerJob & { idle(): Promise<void> } {
  const log = opts.log ?? ((message: string) => logger('scheduler').info(message));
  const onError = opts.onError ?? ((message: string, err: unknown) => logger('scheduler').error(message, { err }));
  let running: Promise<void> | null = null;
  let abort = new AbortController();
  return {
    name: 'commit-meta',
    run(now) {
      if (running) return;
      if (abort.signal.aborted) abort = new AbortController();
      running = commitMeta
        .refreshDue(now, { signal: abort.signal })
        .then((r) => {
          if (r.fetched > 0) log(`fetched metadata of ${r.fetched} linked commit(s)`);
        })
        .catch((err: unknown) => onError('commit metadata fetch failed', err))
        .finally(() => {
          running = null;
        });
    },
    stop() {
      abort.abort();
    },
    async idle() {
      await running;
    },
  };
}

export interface OrphanResumeJobOptions {
  /** Info sink (default logger). */
  log?: (message: string) => void;
}

/**
 * The orphan auto-resume job (leader only): hands due orphaned tasks of projects with `autoResume.enabled` to their
 * workers, or gives up after `maxAttempts` (`autoResume.runDue`). Runs every tick; the service is idempotent per tick.
 */
export function orphanResumeJob(
  autoResume: Pick<AutoResumeService, 'runDue'>,
  opts: OrphanResumeJobOptions = {},
): SchedulerJob {
  const log = opts.log ?? ((message: string) => logger('scheduler').info(message));
  return {
    name: 'orphan-resume',
    run(now) {
      const r = autoResume.runDue(now);
      if (r.resumed.length > 0) log(`auto-resumed ${r.resumed.length} orphaned task(s)`);
      if (r.gaveUp.length > 0) log(`auto-resume gave up on ${r.gaveUp.length} orphaned task(s)`);
    },
  };
}

/** Local hour (in the report's time zone) from which the daily tips report of that day is produced. */
export const TIPS_DAILY_HOUR = 6;

export interface TipsJobOptions extends DigestJobOptions {
  /** Time zone of a project's day (default: `DEFAULT_SCHEDULE_TIMEZONE`); the global report always uses the default. */
  timezoneOf?: (projectId: string) => string | null | undefined;
}

/** Hour of day (0-23) of `at` in the zone. */
function zonedHour(at: Date, timeZone: string): number {
  const h = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(at);
  return Number(h) % 24;
}

/**
 * The daily Features-tips job: once per local day (from `TIPS_DAILY_HOUR` on), every project with activity in the last
 * 24 h gets its report, plus the one global report (in `DEFAULT_SCHEDULE_TIMEZONE`) when any project was active. A
 * report that already exists for the local day is not touched, so ticks and restarts are idempotent. A failing project
 * is reported and the others still run.
 */
export function tipsJob(
  tips: Pick<TipsService, 'activeProjectIds' | 'latest' | 'generate'>,
  opts: TipsJobOptions = {},
): SchedulerJob {
  const log = opts.log ?? ((message: string) => logger('scheduler').info(message));
  const onError = opts.onError ?? ((message: string, err: unknown) => logger('scheduler').error(message, { err }));
  const zoneOf = (projectId: string): string => {
    try {
      return canonicalTimeZone(opts.timezoneOf?.(projectId) ?? DEFAULT_SCHEDULE_TIMEZONE);
    } catch {
      return DEFAULT_SCHEDULE_TIMEZONE;
    }
  };
  return {
    name: 'tips',
    run(now) {
      const since = new Date(now.getTime() - 86_400_000).toISOString();
      const active = tips.activeProjectIds(since, now.toISOString());
      if (active.length === 0) return;
      let made = 0;
      const targets: Array<{ id: string | null; zone: string }> = [
        ...active.map((id) => ({ id, zone: zoneOf(id) })),
        { id: null, zone: DEFAULT_SCHEDULE_TIMEZONE },
      ];
      for (const { id, zone } of targets) {
        try {
          if (zonedHour(now, zone) < TIPS_DAILY_HOUR) continue;
          const day = zonedDate(now, zone);
          if (tips.latest(id)?.day === day) continue;
          tips.generate(id, day, now);
          made++;
        } catch (err) {
          onError(`tips report of ${id ?? 'all projects'} failed`, err);
        }
      }
      if (made > 0) log(`generated ${made} tips report(s)`);
    },
  };
}
