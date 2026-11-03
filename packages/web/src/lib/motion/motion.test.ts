import { describe, expect, it } from 'vitest';
import { formatDuration } from './duration';
import { earliestStartedAt, INITIAL_STOPWATCH, pauseStopwatch, startStopwatch, stopwatchElapsed } from './stopwatch';

describe('formatDuration', () => {
  it('covers ms, s, m, h and d', () => {
    expect(formatDuration(450)).toBe('450ms');
    expect(formatDuration(1234)).toBe('1.2s');
    expect(formatDuration(59_999)).toBe('59.9s');
    expect(formatDuration(65_000)).toBe('1m 05s');
    expect(formatDuration(2 * 3_600_000 + 5 * 60_000)).toBe('2h 05m');
    expect(formatDuration(3 * 86_400_000 + 4 * 3_600_000)).toBe('3d 4h');
  });
  it('clamps negative and non-finite input', () => {
    expect(formatDuration(-5)).toBe('0ms');
    expect(formatDuration(Number.NaN)).toBe('0ms');
  });
});

describe('stopwatch state', () => {
  it('accumulates across pauses', () => {
    let s = startStopwatch(INITIAL_STOPWATCH, 1000);
    expect(stopwatchElapsed(s, 1500)).toBe(500);
    s = pauseStopwatch(s, 2000);
    expect(stopwatchElapsed(s, 9000)).toBe(1000);
    s = startStopwatch(s, 10_000);
    expect(stopwatchElapsed(s, 10_250)).toBe(1250);
  });
  it('start and pause are idempotent; a clock going backwards never goes negative', () => {
    const s = startStopwatch(INITIAL_STOPWATCH, 100);
    expect(startStopwatch(s, 200)).toBe(s);
    expect(pauseStopwatch(INITIAL_STOPWATCH, 5)).toBe(INITIAL_STOPWATCH);
    expect(stopwatchElapsed(s, 50)).toBe(0);
  });
  it('picks the earliest valid startedAt', () => {
    expect(earliestStartedAt(['2026-01-02T00:00:00Z', null, 'junk', new Date('2026-01-01T00:00:00Z'), undefined])).toBe(
      Date.parse('2026-01-01T00:00:00Z'),
    );
    expect(earliestStartedAt([])).toBeNull();
  });
});
