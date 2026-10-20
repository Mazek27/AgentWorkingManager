import { describe, expect, it } from 'vitest';
import {
  absoluteTime,
  compactAgo,
  formatClock,
  formatDay,
  formatWindowTime,
  localClockTime,
  shortAgo,
  timeAgo,
} from './time';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const MIN = 60_000;
const ago = (msAgo: number) => new Date(NOW - msAgo).toISOString();
// Local times, so the tests do not depend on the machine's time zone.
const local = (h: number, m = 0, day = 15) => new Date(2026, 0, day, h, m).getTime();

describe('timeAgo', () => {
  it('counts seconds, minutes, hours and days, then falls back to the date', () => {
    expect(timeAgo(ago(5_000), NOW)).toBe('just now');
    expect(timeAgo(ago(42_000), NOW)).toBe('42s ago');
    expect(timeAgo(ago(4 * MIN), NOW)).toBe('4m ago');
    expect(timeAgo(ago(3 * 60 * MIN), NOW)).toBe('3h ago');
    expect(timeAgo(ago(2 * 24 * 60 * MIN), NOW)).toBe('2d ago');
    const old = ago(40 * 24 * 60 * MIN);
    expect(timeAgo(old, NOW)).toBe(new Date(old).toLocaleDateString());
  });

  it('clamps future times to "just now" and returns "" for a bad date', () => {
    expect(timeAgo(new Date(NOW + 60_000).toISOString(), NOW)).toBe('just now');
    expect(timeAgo('nope', NOW)).toBe('');
  });
});

describe('compactAgo', () => {
  it('shortens timeAgo for list rows', () => {
    const now = Date.parse('2026-10-08T12:00:00Z');
    expect(compactAgo('2026-10-08T11:59:58Z', now)).toBe('now');
    expect(compactAgo('2026-10-08T11:56:00Z', now)).toBe('4m');
    expect(compactAgo('2026-10-08T09:00:00Z', now)).toBe('3h');
    expect(compactAgo('2026-10-06T12:00:00Z', now)).toBe('2d');
    expect(compactAgo('nope', now)).toBe('');
  });

  it('keeps seconds between 10 and 59 s (unlike shortAgo)', () => {
    expect(compactAgo(ago(42_000), NOW)).toBe('42s');
    expect(shortAgo(ago(42_000), NOW)).toBe('now');
  });
});

describe('shortAgo', () => {
  it('is "now" under a minute, then the compact age without " ago"', () => {
    expect(shortAgo(ago(5_000), NOW)).toBe('now');
    expect(shortAgo(ago(59_000), NOW)).toBe('now');
    expect(shortAgo(ago(4 * MIN), NOW)).toBe('4m');
    expect(shortAgo(ago(38 * MIN), NOW)).toBe('38m');
    expect(shortAgo(ago(3 * 60 * MIN), NOW)).toBe('3h');
    expect(shortAgo(ago(2 * 24 * 60 * MIN), NOW)).toBe('2d');
    expect(shortAgo('garbage', NOW)).toBe('');
  });
});

describe('absoluteTime / localClockTime', () => {
  it('formats with the locale', () => {
    const iso = '2026-10-08T09:07:00Z';
    expect(absoluteTime(iso)).toBe(new Date(iso).toLocaleString());
    expect(localClockTime(iso)).toBe(new Date(iso).toLocaleTimeString());
  });
});

describe('formatClock / formatDay / formatWindowTime', () => {
  it('formats local clock and day', () => {
    expect(formatClock(local(9, 7))).toBe('09:07');
    expect(formatClock(local(23, 59))).toBe('23:59');
    expect(formatDay(local(9, 0, 15))).toBe('Thu 15');
  });

  it('adds the day for windows over a day', () => {
    const short = { fromMs: local(0), toMs: local(12) };
    const long = { fromMs: local(0, 0, 10), toMs: local(0, 0, 15) };
    expect(formatWindowTime(local(9, 7), short)).toBe('09:07');
    expect(formatWindowTime(local(9, 7), long)).toBe('Thu 15 09:07');
  });
});
