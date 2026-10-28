import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  commitMetaJob,
  dueNotificationsJob,
  orphanResumeJob,
  PR_KEY_SYNC_INTERVAL_MS,
  prKeySyncJob,
  projectDigestJob,
  projectReviewJob,
  prStatusJob,
  recurringTasksJob,
  type SchedulerJob,
  startScheduler,
  tipsJob,
} from './scheduler.js';
import type { DigestRunResult, ReviewRunResult, RunDueResult } from './services/index.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('startScheduler', () => {
  it('runs every job at start and every interval with the injected clock, in order; stops on stop()', () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    let n = 0;
    const clock = () => new Date(Date.UTC(2026, 9, 9, 10, n++));
    const job = (name: string): SchedulerJob => ({
      name,
      run: (at) => calls.push(`${name}@${at.toISOString().slice(11, 16)}`),
    });
    const scheduler = startScheduler([job('a'), job('b')], { intervalMs: 1000, now: clock });
    expect(calls).toEqual(['a@10:00', 'b@10:00']); // at start, both jobs see the same tick time
    vi.advanceTimersByTime(2000);
    expect(calls).toEqual(['a@10:00', 'b@10:00', 'a@10:01', 'b@10:01', 'a@10:02', 'b@10:02']);
    scheduler.stop();
    vi.advanceTimersByTime(5000);
    expect(calls).toHaveLength(6);
  });

  it('is fail-open: a throwing job is reported and the others (and later ticks) still run', () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const ok = vi.fn();
    const scheduler = startScheduler(
      [
        {
          name: 'bad',
          run: () => {
            throw new Error('locked');
          },
        },
        { name: 'ok', run: ok },
      ],
      { intervalMs: 1000, onError },
    );
    vi.advanceTimersByTime(1000);
    expect(ok).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError.mock.calls[0]![0]).toBe('bad');
    scheduler.stop();
  });

  it('is disabled with intervalMs 0 (no run at start), but tick() still runs a round', () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const scheduler = startScheduler([{ name: 'j', run }], { intervalMs: 0 });
    vi.advanceTimersByTime(120_000);
    expect(run).not.toHaveBeenCalled();
    scheduler.tick();
    expect(run).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('does not keep the process alive (unref)', () => {
    const unref = vi.fn();
    const spy = vi
      .spyOn(globalThis, 'setInterval')
      .mockReturnValue({ unref } as unknown as ReturnType<typeof setInterval>);
    startScheduler([], { intervalMs: 1000 });
    expect(unref).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('recurringTasksJob', () => {
  it('runs the due schedules at the tick time, logs created counts and reports failures', () => {
    const at = new Date('2026-10-12T07:00:00.000Z');
    const result: RunDueResult = {
      created: [{ schedule: {} as never, taskId: 't1' }],
      failed: [
        { scheduleId: 's2', name: 'Nightly', error: new Error('boom'), failures: 3, disabled: false },
        { scheduleId: 's3', name: 'Weekly', error: new Error('bang'), failures: 10, disabled: true },
      ],
    };
    const runDue = vi.fn(() => result);
    const log = vi.fn();
    const onError = vi.fn();
    const job = recurringTasksJob({ runDue }, { log, onError });
    expect(job.name).toBe('recurring-tasks');
    job.run(at);
    expect(runDue).toHaveBeenCalledWith(at);
    expect(log).toHaveBeenCalledWith('created 1 recurring task(s)');
    expect(onError).toHaveBeenCalledWith(
      'schedule "Nightly" (s2) failed to run (failure 3 in a row; retried after a backoff)',
      result.failed[0]!.error,
    );
    expect(onError).toHaveBeenCalledWith(
      'schedule "Weekly" (s3) failed to run; disabled after 10 failures in a row',
      result.failed[1]!.error,
    );
    runDue.mockReturnValue({ created: [], failed: [] });
    job.run(at);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe('projectDigestJob', () => {
  it('runs the due digests at the tick time, logs sent / skipped counts and reports failures', () => {
    const at = new Date('2026-10-12T07:00:00.000Z');
    const result: DigestRunResult = {
      sent: [{ projectId: 'p1', webhookId: 'w1', deliveryId: 'd1' }],
      mailed: [{ projectId: 'p1', deliveryIds: ['m1', 'm2'] }],
      skipped: [{ projectId: 'p2', reason: 'webhook disabled' }],
      failed: [{ projectId: 'p3', error: new Error('boom') }],
    };
    const runDue = vi.fn(() => result);
    const log = vi.fn();
    const onError = vi.fn();
    const job = projectDigestJob({ runDue }, { log, onError });
    expect(job.name).toBe('project-digest');
    job.run(at);
    expect(runDue).toHaveBeenCalledWith(at);
    expect(log).toHaveBeenCalledWith('queued 1 project digest(s)');
    expect(log).toHaveBeenCalledWith('queued 2 project digest mail(s)');
    expect(log).toHaveBeenCalledWith('project digest of p2 skipped: webhook disabled');
    expect(onError).toHaveBeenCalledWith('project digest of p3 failed', result.failed[0]!.error);
    runDue.mockReturnValue({ sent: [], mailed: [], skipped: [], failed: [] });
    job.run(at);
    expect(log).toHaveBeenCalledTimes(3);
  });
});

describe('projectReviewJob', () => {
  it('runs the due reviews at the tick time, logs the count and reports failures', () => {
    const at = new Date('2026-10-12T07:00:00.000Z');
    const result: ReviewRunResult = {
      ran: [{ projectId: 'p1', total: 3, messageId: 'm1' }],
      failed: [{ projectId: 'p3', error: new Error('boom'), failures: 10, disabled: true }],
    };
    const runDue = vi.fn(() => result);
    const log = vi.fn();
    const onError = vi.fn();
    const job = projectReviewJob({ runDue }, { log, onError });
    expect(job.name).toBe('project-review');
    job.run(at);
    expect(runDue).toHaveBeenCalledWith(at);
    expect(log).toHaveBeenCalledWith('ran 1 board review(s)');
    expect(onError).toHaveBeenCalledWith(
      'board review of p3 failed; turned off after 10 failures in a row',
      result.failed[0]!.error,
    );
    runDue.mockReturnValue({ ran: [], failed: [] });
    job.run(at);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe('dueNotificationsJob', () => {
  it('runs the scanner at the tick time and logs counts only when something was recorded', () => {
    const at = new Date('2026-10-13T07:00:00.000Z');
    const runDue = vi.fn(() => ({ soon: ['t1', 't2'], overdue: ['t3'] }));
    const log = vi.fn();
    const job = dueNotificationsJob({ runDue }, { log });
    expect(job.name).toBe('due-notifications');
    job.run(at);
    expect(runDue).toHaveBeenCalledWith(at);
    expect(log).toHaveBeenCalledWith('due notifications: 2 due soon, 1 overdue');
    runDue.mockReturnValue({ soon: [], overdue: [] });
    job.run(at);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe('orphanResumeJob', () => {
  it('runs auto-resume at the tick time and logs only when it resumed or gave up', () => {
    const at = new Date('2026-10-13T07:00:00.000Z');
    const runDue = vi.fn(() => ({ resumed: ['t1', 't2'], gaveUp: ['t3'], skipped: ['t4'] }));
    const log = vi.fn();
    const job = orphanResumeJob({ runDue }, { log });
    expect(job.name).toBe('orphan-resume');
    job.run(at);
    expect(runDue).toHaveBeenCalledWith(at);
    expect(log.mock.calls).toEqual([
      ['auto-resumed 2 orphaned task(s)'],
      ['auto-resume gave up on 1 orphaned task(s)'],
    ]);
    runDue.mockReturnValue({ resumed: [], gaveUp: [], skipped: ['t4'] });
    job.run(at);
    expect(log).toHaveBeenCalledTimes(2);
  });
});

describe('prKeySyncJob', () => {
  const result = { synced: 1, linked: 2, skipped: 0, failed: [], stopped: null } as const;
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('runs syncAll with the tick time, logs links, does not overlap and waits the interval between runs', async () => {
    const t0 = new Date('2026-10-12T07:00:00.000Z');
    let release!: () => void;
    const syncAll = vi.fn(() => new Promise<typeof result>((r) => (release = () => r(result))));
    const log = vi.fn();
    const job = prKeySyncJob({ syncAll }, { log, onError: vi.fn() });
    expect(job.name).toBe('pr-key-sync');
    job.run(t0);
    expect(syncAll).toHaveBeenCalledWith(t0.getTime(), { signal: expect.any(AbortSignal) });
    job.run(new Date(t0.getTime() + PR_KEY_SYNC_INTERVAL_MS)); // still in flight
    expect(syncAll).toHaveBeenCalledTimes(1);
    release();
    await flush();
    expect(log).toHaveBeenCalledWith('linked 2 pull request(s) to tasks by key');
    job.run(new Date(t0.getTime() + 60_000)); // too early
    expect(syncAll).toHaveBeenCalledTimes(1);
    job.run(new Date(t0.getTime() + PR_KEY_SYNC_INTERVAL_MS));
    expect(syncAll).toHaveBeenCalledTimes(2);
  });

  it('reports a rejected syncAll and a failed project to the logger and runs again later', async () => {
    const t0 = new Date('2026-10-12T07:00:00.000Z');
    const onError = vi.fn();
    const boom = new Error('boom');
    const syncAll = vi
      .fn()
      .mockRejectedValueOnce(boom)
      .mockResolvedValueOnce({ ...result, linked: 0, failed: [{ projectId: 'p1', message: 'bad' }] });
    const job = prKeySyncJob({ syncAll }, { log: vi.fn(), onError });
    job.run(t0);
    await flush();
    expect(onError).toHaveBeenCalledWith('PR key sync failed', boom);
    job.run(new Date(t0.getTime() + PR_KEY_SYNC_INTERVAL_MS));
    await flush();
    expect(onError).toHaveBeenCalledWith('PR key sync of project p1 failed: bad', 'bad');
  });

  it('stop() (scheduler stop) aborts the run in flight', () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const syncAll = vi.fn((_now: number, opts?: { signal?: AbortSignal }) => {
      signals.push(opts!.signal!);
      return new Promise<typeof result>(() => {});
    });
    const scheduler = startScheduler([prKeySyncJob({ syncAll })], { intervalMs: 1000 });
    expect(signals[0]!.aborted).toBe(false);
    scheduler.stop();
    expect(signals[0]!.aborted).toBe(true);
  });
});

describe('prStatusJob', () => {
  it('starts one poll round per tick, skips ticks while one is in flight, logs and reports failures', async () => {
    const at = new Date('2026-10-13T12:00:00.000Z');
    let release: (v: { fetched: number; stopped: null }) => void = () => {};
    const refreshDue = vi.fn(() => new Promise<{ fetched: number; stopped: null }>((r) => (release = r)));
    const log = vi.fn();
    const onError = vi.fn();
    const job = prStatusJob({ refreshDue }, { log, onError });
    expect(job.name).toBe('pr-status');
    job.run(at);
    job.run(at); // in flight: no second round
    expect(refreshDue).toHaveBeenCalledTimes(1);
    expect(refreshDue).toHaveBeenCalledWith(at, { signal: expect.any(AbortSignal) });
    release({ fetched: 2, stopped: null });
    await job.idle();
    expect(log).toHaveBeenCalledWith('refreshed 2 linked PR status(es)');
    const err = new Error('boom');
    refreshDue.mockImplementationOnce(() => Promise.reject(err));
    job.run(at);
    await job.idle();
    expect(refreshDue).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledWith('PR status poll failed', err);
  });

  it('stop() (scheduler stop) aborts the round in flight', () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const refreshDue = vi.fn((_at: Date, opts?: { signal?: AbortSignal }) => {
      signals.push(opts!.signal!);
      return new Promise<{ fetched: number; stopped: null }>(() => {});
    });
    const scheduler = startScheduler([prStatusJob({ refreshDue })], { intervalMs: 1000 });
    expect(signals[0]!.aborted).toBe(false);
    scheduler.stop();
    expect(signals[0]!.aborted).toBe(true);
  });
});

describe('commitMetaJob', () => {
  it('starts one round per tick, skips ticks while one is in flight, logs and reports failures', async () => {
    const at = new Date('2026-10-14T12:00:00.000Z');
    let release: (v: { fetched: number; stopped: null }) => void = () => {};
    const refreshDue = vi.fn(() => new Promise<{ fetched: number; stopped: null }>((r) => (release = r)));
    const log = vi.fn();
    const onError = vi.fn();
    const job = commitMetaJob({ refreshDue }, { log, onError });
    expect(job.name).toBe('commit-meta');
    job.run(at);
    job.run(at);
    expect(refreshDue).toHaveBeenCalledTimes(1);
    expect(refreshDue).toHaveBeenCalledWith(at, { signal: expect.any(AbortSignal) });
    release({ fetched: 3, stopped: null });
    await job.idle();
    expect(log).toHaveBeenCalledWith('fetched metadata of 3 linked commit(s)');
    const err = new Error('boom');
    refreshDue.mockImplementationOnce(() => Promise.reject(err));
    job.run(at);
    await job.idle();
    expect(onError).toHaveBeenCalledWith('commit metadata fetch failed', err);
  });
});
