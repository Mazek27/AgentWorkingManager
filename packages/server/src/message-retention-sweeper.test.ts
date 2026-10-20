import { afterEach, describe, expect, it, vi } from 'vitest';
import { messageRetentionDays, startMessageRetentionSweeper } from './message-retention-sweeper.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('messageRetentionDays', () => {
  it.each([
    [undefined, 14],
    ['', 14],
    ['off', 0],
    ['OFF', 0],
    ['0', 0],
    ['30', 30],
    ['0.5', 0.5],
    ['abc', 14],
    ['-3', 14],
  ])('%j -> %j', (value, expected) => {
    expect(messageRetentionDays(value)).toBe(expected);
  });
});

describe('startMessageRetentionSweeper', () => {
  it('runs at start and every interval, logs only when something was deleted, stops on stop()', () => {
    vi.useFakeTimers();
    const pruneAgentBroadcasts = vi.fn().mockReturnValueOnce({ deleted: 4 }).mockReturnValue({ deleted: 0 });
    const log = vi.fn();
    const sweeper = startMessageRetentionSweeper({ pruneAgentBroadcasts }, { days: 30, intervalMs: 1000, log });
    expect(pruneAgentBroadcasts).toHaveBeenCalledTimes(1);
    expect(pruneAgentBroadcasts).toHaveBeenLastCalledWith(30);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toBe('deleted 4 agent broadcast message(s) older than 30 day(s)');
    vi.advanceTimersByTime(2000);
    expect(pruneAgentBroadcasts).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledTimes(1);
    sweeper.stop();
    vi.advanceTimersByTime(5000);
    expect(pruneAgentBroadcasts).toHaveBeenCalledTimes(3);
  });

  it('is disabled with days 0', () => {
    vi.useFakeTimers();
    const pruneAgentBroadcasts = vi.fn(() => ({ deleted: 0 }));
    startMessageRetentionSweeper({ pruneAgentBroadcasts }, { days: 0, intervalMs: 1000 }).stop();
    vi.advanceTimersByTime(5000);
    expect(pruneAgentBroadcasts).not.toHaveBeenCalled();
  });

  it('logs a failing sweep and keeps running', () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const pruneAgentBroadcasts = vi.fn(() => {
      throw new Error('locked');
    });
    const sweeper = startMessageRetentionSweeper({ pruneAgentBroadcasts }, { days: 1, intervalMs: 1000, onError });
    vi.advanceTimersByTime(1000);
    expect(pruneAgentBroadcasts).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(2);
    sweeper.stop();
  });
});
