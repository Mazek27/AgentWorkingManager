import { describe, expect, it } from 'vitest';
import { formatCompactDuration, formatDuration } from './duration';

describe('formatDuration', () => {
  it('formats minutes, hours and days', () => {
    expect(formatDuration(0)).toBe('<1m');
    expect(formatDuration(59_999)).toBe('<1m');
    expect(formatDuration(42 * 60_000)).toBe('42m');
    expect(formatDuration(65 * 60_000)).toBe('1h 05m');
    expect(formatDuration((3 * 24 + 4) * 3_600_000)).toBe('3d 04h');
    expect(formatDuration(-5)).toBe('<1m');
  });
});

describe('formatCompactDuration', () => {
  it('formats minutes, hours with two-digit minutes and days', () => {
    expect(formatCompactDuration(0)).toBe('<1m');
    expect(formatCompactDuration(-5)).toBe('<1m');
    expect(formatCompactDuration(45 * 60_000)).toBe('45m');
    expect(formatCompactDuration(60 * 60_000)).toBe('1h00');
    expect(formatCompactDuration(134 * 60_000)).toBe('2h14');
    expect(formatCompactDuration((3 * 24 + 4) * 3_600_000 + 59 * 60_000)).toBe('3d 04h');
  });
});
