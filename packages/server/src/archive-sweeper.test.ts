import { afterEach, describe, expect, it, vi } from 'vitest';
import { startArchiveSweeper } from './archive-sweeper.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('startArchiveSweeper', () => {
  it('runs at start and every interval, logs archived counts, stops on stop()', () => {
    vi.useFakeTimers();
    const archiveDone = vi.fn().mockReturnValueOnce({ archived: 3 }).mockReturnValue({ archived: 0 });
    const log = vi.fn();
    const sweeper = startArchiveSweeper({ archiveDone }, { afterDays: 14, intervalMs: 1000, log });
    expect(archiveDone).toHaveBeenCalledTimes(1); // at start
    expect(archiveDone).toHaveBeenLastCalledWith({ olderThanDays: 14, auto: true });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain('auto-archived 3 task(s)');
    vi.advanceTimersByTime(2000);
    expect(archiveDone).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledTimes(1); // nothing archived -> no log line
    sweeper.stop();
    vi.advanceTimersByTime(5000);
    expect(archiveDone).toHaveBeenCalledTimes(3);
  });

  it('is disabled with afterDays 0', () => {
    vi.useFakeTimers();
    const archiveDone = vi.fn(() => ({ archived: 0 }));
    startArchiveSweeper({ archiveDone }, { afterDays: 0, intervalMs: 1000 }).stop();
    vi.advanceTimersByTime(5000);
    expect(archiveDone).not.toHaveBeenCalled();
  });

  it('logs a failing sweep and keeps running', () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const archiveDone = vi.fn(() => {
      throw new Error('locked');
    });
    const sweeper = startArchiveSweeper({ archiveDone }, { afterDays: 1, intervalMs: 1000, onError });
    vi.advanceTimersByTime(1000);
    expect(archiveDone).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(2);
    sweeper.stop();
  });
});
