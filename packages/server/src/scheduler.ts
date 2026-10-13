import type { DigestService, PrKeySyncService, SchedulesService } from './services/index.js';

export const SCHEDULER_INTERVAL_MS = 60_000;

/** One job of the scheduler loop; `run` gets the tick's time and runs synchronously. */
export interface SchedulerJob {
  name: string;
  run(now: Date): void;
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
  if (!(intervalMs > 0)) return { stop() {}, tick };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer), tick };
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
      const { sent, skipped, failed } = digest.runDue(now);
      if (sent.length > 0) log(`[awm] queued ${sent.length} project digest(s)`);
      for (const s of skipped) log(`[awm] project digest of ${s.projectId} skipped: ${s.reason}`);
      for (const f of failed) {
        const state = f.disabled ? `; turned off after ${f.failures} failures in a row` : f.failures > 0 ? ` (failure ${f.failures} in a row; retried after a backoff)` : '';
        onError(`[awm] project digest of ${f.projectId} failed${state}`, f.error);
      }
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
  return {
    name: 'pr-key-sync',
    run(now) {
      if (inFlight || now.getTime() - lastStart < intervalMs) return;
      inFlight = true;
      lastStart = now.getTime();
      prKeySync
        .syncAll(now.getTime())
        .then((r) => {
          if (r.linked > 0) log(`[awm] linked ${r.linked} pull request(s) to tasks by key`);
          for (const f of r.failed) onError(`[awm] PR key sync of project ${f.projectId} failed: ${f.message}`, f.message);
        })
        .catch((err: unknown) => onError('[awm] PR key sync failed', err))
        .finally(() => {
          inFlight = false;
        });
    },
  };
}
