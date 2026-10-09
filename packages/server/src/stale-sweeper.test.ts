import { afterEach, describe, expect, it, vi } from 'vitest';
import { startStaleSweeper } from './stale-sweeper.js';

afterEach(() => {
  vi.useRealTimers();
});

const noRemoval = () => vi.fn(() => ({ agentIds: [] }));

describe('startStaleSweeper', () => {
  it('runs sweepStale + sweepRemoved every interval and stops on stop()', () => {
    vi.useFakeTimers();
    const sweepStale = vi.fn(() => ({ agentIds: [], taskIds: [] }));
    const sweepRemoved = noRemoval();
    const sweeper = startStaleSweeper({ sweepStale, sweepRemoved }, { staleAfterMs: 5 * 60_000, intervalMs: 1000 });
    expect(sweepStale).not.toHaveBeenCalled(); // not at start
    vi.advanceTimersByTime(1000);
    expect(sweepStale).toHaveBeenCalledTimes(1);
    expect(sweepStale).toHaveBeenLastCalledWith(5 * 60_000);
    expect(sweepRemoved).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    expect(sweepStale).toHaveBeenCalledTimes(3);
    expect(sweepRemoved).toHaveBeenCalledTimes(3);
    sweeper.stop();
    vi.advanceTimersByTime(5000);
    expect(sweepStale).toHaveBeenCalledTimes(3);
    expect(sweepRemoved).toHaveBeenCalledTimes(3);
  });

  it('with staleAfterMs 0 skips the stale sweep but still runs the cleanup sweep', () => {
    vi.useFakeTimers();
    const off = vi.fn(() => ({ agentIds: [], taskIds: [] }));
    const sweepRemoved = noRemoval();
    const sweeper = startStaleSweeper({ sweepStale: off, sweepRemoved }, { staleAfterMs: 0, intervalMs: 1000 });
    vi.advanceTimersByTime(5000);
    expect(off).not.toHaveBeenCalled();
    expect(sweepRemoved).toHaveBeenCalledTimes(5);
    sweeper.stop();
  });

  it('logs a failing sweep and keeps running (one failing sweep does not skip the other)', () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const sweepStale = vi.fn(() => {
      throw new Error('locked');
    });
    const sweepRemoved = noRemoval();
    const sweeper = startStaleSweeper({ sweepStale, sweepRemoved }, { staleAfterMs: 60_000, intervalMs: 1000, onError });
    vi.advanceTimersByTime(2000);
    expect(sweepStale).toHaveBeenCalledTimes(2);
    expect(sweepRemoved).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(2);
    sweeper.stop();
  });
});
