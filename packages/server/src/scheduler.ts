import type { CommitMetaService, DigestService, DueNotificationsService, PrKeySyncService, PrStatusService, ReviewService, SchedulesService } from './services/index.js';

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
  /** Error sink of a failing job (default console.error). */
  onError?: (job: string, err: unknown) => void;
}

/**
 * Runs every job at start and then once per interval (CONTRACT "Recurring tasks"), in order. The timer is unref'd, so
 * it never keeps the process alive; a failing job is reported and the next tick tries again, the other jobs still run.
 * `tick()` runs one round now (tests).
 */
export function startScheduler(jobs: readonly SchedulerJob[], opts: SchedulerOptions = {}): { stop(): void; tick(): void } {
  const now = opts.now ?? (() => new Date());
  const onError = opts.onError ?? ((job: string, err: unknown) => console.error(`[awm] scheduler job ${job} failed`, err));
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
  /** Info sink for "created N recurring task(s)" (default console.log). */
  log?: (message: string) => void;
  /** Sink of a schedule that failed to run (default console.error); it is retried after a backoff or disabled. */
  onError?: (message: string, err: unknown) => void;
}

/** The recurring-tasks job: creates the tasks of every due schedule (`schedules.runDue`). */
export function recurringTasksJob(
  schedules: Pick<SchedulesService, 'runDue'>,
  opts: RecurringTasksJobOptions = {},
): SchedulerJob {
  const log = opts.log ?? ((message: string) => console.log(message));
  const onError = opts.onError ?? ((message: string, err: unknown) => console.error(message, err));
  return {
    name: 'recurring-tasks',
    run(now) {
      const { created, failed } = schedules.runDue(now);
      if (created.length > 0) log(`[awm] created ${created.length} recurring task(s)`);
      for (const f of failed) {
        const state = f.disabled ? `; disabled after ${f.failures} failures in a row` : f.failures > 0 ? ` (failure ${f.failures} in a row; retried after a backoff)` : '';
        onError(`[awm] schedule "${f.name}" (${f.scheduleId}) failed to run${state}`, f.error);
      }
    },
  };
}

export interface DigestJobOptions {
  /** Info sink for "queued N project digest(s)" (default console.log). */
  log?: (message: string) => void;
  /** Sink of a digest that failed (default console.error); it is retried after a backoff or switched off. */
  onError?: (message: string, err: unknown) => void;
}

/** The project-digest job: queues the digest of every project whose schedule is due (`digest.runDue`). */
export function projectDigestJob(digest: Pick<DigestService, 'runDue'>, opts: DigestJobOptions = {}): SchedulerJob {
  const log = opts.log ?? ((message: string) => console.log(message));
  const onError = opts.onError ?? ((message: string, err: unknown) => console.error(message, err));
  return {
    name: 'project-digest',
    run(now) {
      const { sent, mailed, skipped, failed } = digest.runDue(now);
      if (sent.length > 0) log(`[awm] queued ${sent.length} project digest(s)`);
      const mails = mailed.reduce((n, m) => n + m.deliveryIds.length, 0);
      if (mails > 0) log(`[awm] queued ${mails} project digest mail(s)`);
      for (const s of skipped) log(`[awm] project digest of ${s.projectId} skipped: ${s.reason}`);
      for (const f of failed) {
        const state = f.disabled ? `; turned off after ${f.failures} failures in a row` : f.failures > 0 ? ` (failure ${f.failures} in a row; retried after a backoff)` : '';
        onError(`[awm] project digest of ${f.projectId} failed${state}`, f.error);
      }
    },
  };
}

/** The board-review job: runs the review of every project whose review schedule is due (`review.runDue`). */
export function projectReviewJob(review: Pick<ReviewService, 'runDue'>, opts: DigestJobOptions = {}): SchedulerJob {
  const log = opts.log ?? ((message: string) => console.log(message));
  const onError = opts.onError ?? ((message: string, err: unknown) => console.error(message, err));
  return {
    name: 'project-review',
    run(now) {
      const { ran, failed } = review.runDue(now);
      if (ran.length > 0) log(`[awm] ran ${ran.length} board review(s)`);
      for (const f of failed) {
        const state = f.disabled ? `; turned off after ${f.failures} failures in a row` : f.failures > 0 ? ` (failure ${f.failures} in a row; retried after a backoff)` : '';
        onError(`[awm] board review of ${f.projectId} failed${state}`, f.error);
      }
    },
  };
}

export interface DueNotificationsJobOptions {
  /** Info sink (default console.log). */
  log?: (message: string) => void;
}

/** The due-notifications job: records `task.due_soon` / `task.overdue` for tasks that newly entered either window. */
export function dueNotificationsJob(
  dueNotifications: Pick<DueNotificationsService, 'runDue'>,
  opts: DueNotificationsJobOptions = {},
): SchedulerJob {
  const log = opts.log ?? ((message: string) => console.log(message));
  return {
    name: 'due-notifications',
    run(now) {
      const { soon, overdue } = dueNotifications.runDue(now);
      if (soon.length + overdue.length > 0) log(`[awm] due notifications: ${soon.length} due soon, ${overdue.length} overdue`);
    },
  };
}

/** Poll interval of the PR key sync (CONTRACT "GitHub integration"). */
export const PR_KEY_SYNC_INTERVAL_MS = 5 * 60_000;

export interface PrKeySyncJobOptions {
  /** Info sink (default console.log). */
  log?: (message: string) => void;
  /** Sink of an error (default console.error). */
  onError?: (message: string, err: unknown) => void;
  /** Minimum time between two runs (default 5 min); the scheduler ticks every minute. */
  intervalMs?: number;
}

/**
 * The PR key sync poller (leader only): links PRs by task key for every project with `prKeyMatch` on
 * (`prKeySync.syncAll`). Runs at most every `intervalMs`, never overlaps itself (in-flight guard), and logs failures.
 */
export function prKeySyncJob(prKeySync: Pick<PrKeySyncService, 'syncAll'>, opts: PrKeySyncJobOptions = {}): SchedulerJob {
  const log = opts.log ?? ((message: string) => console.log(message));
  const onError = opts.onError ?? ((message: string, err: unknown) => console.error(message, err));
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
          if (r.linked > 0) log(`[awm] linked ${r.linked} pull request(s) to tasks by key`);
          for (const f of r.failed) onError(`[awm] PR key sync of project ${f.projectId} failed: ${f.message}`, f.message);
        })
        .catch((err: unknown) => onError('[awm] PR key sync failed', err))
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
  /** Info sink (default console.log). */
  log?: (message: string) => void;
  /** Sink of a failed poll round (default console.error); the next tick tries again. */
  onError?: (message: string, err: unknown) => void;
}

/**
 * The linked-PR status job (CONTRACT "PR status"): starts one `prStatus.refreshDue` round per tick in the background
 * (GitHub calls are async, jobs are not); a tick while the previous round is still running does nothing.
 */
export function prStatusJob(prStatus: Pick<PrStatusService, 'refreshDue'>, opts: PrStatusJobOptions = {}): SchedulerJob & { idle(): Promise<void> } {
  const log = opts.log ?? ((message: string) => console.log(message));
  const onError = opts.onError ?? ((message: string, err: unknown) => console.error(message, err));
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
          if (r.fetched > 0) log(`[awm] refreshed ${r.fetched} linked PR status(es)`);
        })
        .catch((err: unknown) => onError('[awm] PR status poll failed', err))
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
export function commitMetaJob(commitMeta: Pick<CommitMetaService, 'refreshDue'>, opts: PrStatusJobOptions = {}): SchedulerJob & { idle(): Promise<void> } {
  const log = opts.log ?? ((message: string) => console.log(message));
  const onError = opts.onError ?? ((message: string, err: unknown) => console.error(message, err));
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
          if (r.fetched > 0) log(`[awm] fetched metadata of ${r.fetched} linked commit(s)`);
        })
        .catch((err: unknown) => onError('[awm] commit metadata fetch failed', err))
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
