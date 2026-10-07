import { afterEach, describe, expect, it, vi } from 'vitest';
import { startStaleSweeper } from './stale-sweeper.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('startStaleSweeper', () => {
  it('runs sweepStale every interval, is disabled with 0 and stops on stop()', () => {
    vi.useFakeTimers();
    const sweepStale = vi.fn(() => ({ agentIds: [], taskIds: [] }));
    const sweeper = startStaleSweeper({ sweepStale }, { staleAfterMs: 5 * 60_000, intervalMs: 1000 });
    expect(sweepStale).not.toHaveBeenCalled(); // not at start
    vi.advanceTimersByTime(1000);
    expect(sweepStale).toHaveBeenCalledTimes(1);
    expect(sweepStale).toHaveBeenLastCalledWith(5 * 60_000);
    vi.advanceTimersByTime(2000);
    expect(sweepStale).toHaveBeenCalledTimes(3);
    sweeper.stop();
    vi.advanceTimersByTime(5000);
    expect(sweepStale).toHaveBeenCalledTimes(3);

    const off = vi.fn(() => ({ agentIds: [], taskIds: [] }));
    startStaleSweeper({ sweepStale: off }, { staleAfterMs: 0, intervalMs: 1000 }).stop();
    vi.advanceTimersByTime(5000);
    expect(off).not.toHaveBeenCalled();
  });

  it('logs a failing sweep and keeps running', () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const sweepStale = vi.fn(() => {
      throw new Error('locked');
    });
    const sweeper = startStaleSweeper({ sweepStale }, { staleAfterMs: 60_000, intervalMs: 1000, onError });
    vi.advanceTimersByTime(2000);
    expect(sweepStale).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(2);
    sweeper.stop();
  });
});
