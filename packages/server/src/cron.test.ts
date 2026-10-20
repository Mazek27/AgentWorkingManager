import {
  CronParseError,
  canonicalTimeZone,
  cronProblem,
  isValidTimeZone,
  nextCronRun,
  nextCronRuns,
  parseCron,
  zonedDate,
} from '@awm/shared';
import { describe, expect, it } from 'vitest';

const at = (iso: string) => new Date(iso);
const isoRuns = (expr: string, from: string, n: number, tz?: string) =>
  nextCronRuns(expr, at(from), n, tz).map((d) => d.toISOString());

describe('parseCron', () => {
  it('expands wildcards, values, ranges, steps and lists', () => {
    const c = parseCron('*/15 9-17 1,15 * 1-5');
    expect(c.minutes).toEqual([0, 15, 30, 45]);
    expect(c.hours).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(c.daysOfMonth).toEqual([1, 15]);
    expect(c.months).toHaveLength(12);
    expect(c.daysOfWeek).toEqual([1, 2, 3, 4, 5]);
  });

  it('supports stepped ranges, a start with a step and mixed lists', () => {
    expect(parseCron('10-30/10 * * * *').minutes).toEqual([10, 20, 30]);
    expect(parseCron('50/5 * * * *').minutes).toEqual([50, 55]);
    expect(parseCron('1,5-7,*/20 * * * *').minutes).toEqual([0, 1, 5, 6, 7, 20, 40]);
    expect(parseCron('0 */6 * * *').hours).toEqual([0, 6, 12, 18]);
  });

  it('accepts month and weekday names, case-insensitively, and 7 as Sunday', () => {
    expect(parseCron('0 0 * jan,Mar-MAY *').months).toEqual([1, 3, 4, 5]);
    expect(parseCron('0 0 * * mon-fri').daysOfWeek).toEqual([1, 2, 3, 4, 5]);
    expect(parseCron('0 0 * * SUN').daysOfWeek).toEqual([0]);
    expect(parseCron('0 0 * * 7').daysOfWeek).toEqual([0]);
    expect(parseCron('0 0 * * 5-7').daysOfWeek).toEqual([0, 5, 6]);
  });

  it('expands the @ macros', () => {
    expect(parseCron('@daily')).toMatchObject({ minutes: [0], hours: [0] });
    expect(parseCron('@midnight')).toMatchObject({ minutes: [0], hours: [0] });
    expect(parseCron('@hourly')).toMatchObject({ minutes: [0] });
    expect(parseCron('@hourly').hours).toHaveLength(24);
    expect(parseCron('@weekly')).toMatchObject({ minutes: [0], hours: [0], daysOfWeek: [0] });
    expect(parseCron('@monthly')).toMatchObject({ daysOfMonth: [1] });
    expect(parseCron('@yearly')).toMatchObject({ daysOfMonth: [1], months: [1] });
    expect(parseCron('@ANNUALLY')).toMatchObject({ daysOfMonth: [1], months: [1] });
  });

  it('tolerates surrounding and repeated whitespace', () => {
    expect(parseCron('  0   9 * *  1 ').hours).toEqual([9]);
  });

  it('records whether day-of-month / day-of-week are restricted (a field starting with * is not)', () => {
    expect(parseCron('0 0 1 * 1')).toMatchObject({ domRestricted: true, dowRestricted: true });
    expect(parseCron('0 0 */2 * *')).toMatchObject({ domRestricted: false, dowRestricted: false });
    expect(parseCron('0 0 * * 1')).toMatchObject({ domRestricted: false, dowRestricted: true });
  });

  it.each([
    ['', 'expected 5 fields'],
    ['* * * *', 'expected 5 fields'],
    ['* * * * * *', 'expected 5 fields'],
    ['60 * * * *', 'minute'],
    ['* 24 * * *', 'hour'],
    ['* * 0 * *', 'day of month'],
    ['* * 32 * *', 'day of month'],
    ['* * * 13 *', 'month'],
    ['* * * * 8', 'day of week'],
    ['5-1 * * * *', 'range'],
    ['*/0 * * * *', 'step'],
    ['*/x * * * *', 'step'],
    ['a * * * *', 'minute'],
    ['1,,2 * * * *', 'minute'],
    ['1/2/3 * * * *', 'minute'],
    ['* * * foo *', 'month'],
    ['@sometimes', 'macro'],
    ['1.5 * * * *', 'minute'],
    ['-1 * * * *', 'minute'],
  ])('rejects %j (%s)', (expr, fragment) => {
    expect(() => parseCron(expr)).toThrow(CronParseError);
    expect(() => parseCron(expr)).toThrow(fragment);
  });
});

describe('cronProblem', () => {
  it('is null for a valid expression', () => {
    expect(cronProblem('0 9 * * 1-5')).toBeNull();
    expect(cronProblem('0 0 29 2 *')).toBeNull();
  });

  it('describes a syntax error', () => {
    expect(cronProblem('0 25 * * *')).toMatch(/hour/);
  });

  it('flags an expression that never fires', () => {
    expect(cronProblem('0 0 30 2 *')).toMatch(/never/);
    expect(cronProblem('0 0 31 4,6,9,11 *')).toMatch(/never/);
  });
});

describe('nextCronRuns in UTC', () => {
  it('returns the next n runs strictly after `from`', () => {
    expect(isoRuns('0 9 * * *', '2026-10-09T08:59:59Z', 3)).toEqual([
      '2026-10-09T09:00:00.000Z',
      '2026-10-10T09:00:00.000Z',
      '2026-10-11T09:00:00.000Z',
    ]);
    // Exactly on a run: that run is not repeated.
    expect(isoRuns('0 9 * * *', '2026-10-09T09:00:00Z', 1)).toEqual(['2026-10-10T09:00:00.000Z']);
    // Seconds are dropped: the next whole minute.
    expect(isoRuns('* * * * *', '2026-10-09T09:00:30.500Z', 2)).toEqual([
      '2026-10-09T09:01:00.000Z',
      '2026-10-09T09:02:00.000Z',
    ]);
  });

  it('defaults to UTC', () => {
    expect(nextCronRun('30 12 * * *', at('2026-01-01T00:00:00Z'))?.toISOString()).toBe('2026-01-01T12:30:00.000Z');
  });

  it('accepts a parsed spec as well as a string', () => {
    expect(nextCronRuns(parseCron('0 0 1 * *'), at('2026-10-09T00:00:00Z'), 1)[0]?.toISOString()).toBe(
      '2026-11-01T00:00:00.000Z',
    );
  });

  it('rolls over hours, days, months and years', () => {
    expect(isoRuns('59 23 31 12 *', '2026-06-01T00:00:00Z', 2)).toEqual([
      '2026-12-31T23:59:00.000Z',
      '2027-12-31T23:59:00.000Z',
    ]);
    expect(isoRuns('0 0 1 */3 *', '2026-10-09T00:00:00Z', 3)).toEqual([
      '2027-01-01T00:00:00.000Z',
      '2027-04-01T00:00:00.000Z',
      '2027-07-01T00:00:00.000Z',
    ]);
  });

  it('skips months without the day and finds leap days', () => {
    expect(isoRuns('0 0 31 * *', '2026-01-31T00:00:00Z', 3)).toEqual([
      '2026-03-31T00:00:00.000Z',
      '2026-05-31T00:00:00.000Z',
      '2026-07-31T00:00:00.000Z',
    ]);
    expect(isoRuns('0 0 29 2 *', '2026-10-09T00:00:00Z', 2)).toEqual([
      '2028-02-29T00:00:00.000Z',
      '2032-02-29T00:00:00.000Z',
    ]);
  });

  it('matches weekdays (2026-10-09 is a Friday)', () => {
    expect(isoRuns('0 9 * * 1-5', '2026-10-09T10:00:00Z', 3)).toEqual([
      '2026-10-12T09:00:00.000Z',
      '2026-10-13T09:00:00.000Z',
      '2026-10-14T09:00:00.000Z',
    ]);
    expect(isoRuns('0 0 * * 0', '2026-10-09T00:00:00Z', 1)).toEqual(['2026-10-11T00:00:00.000Z']);
  });

  it('ORs day-of-month and day-of-week when both are restricted', () => {
    // The 13th, or any Monday.
    expect(isoRuns('0 0 13 * 1', '2026-10-09T00:00:00Z', 3)).toEqual([
      '2026-10-12T00:00:00.000Z',
      '2026-10-13T00:00:00.000Z',
      '2026-10-19T00:00:00.000Z',
    ]);
  });

  it('ANDs them when one field starts with *', () => {
    // Odd days of the month (*/2 from 1) that are also Mondays.
    expect(isoRuns('0 0 */2 * 1', '2026-10-01T00:00:00Z', 2)).toEqual([
      '2026-10-05T00:00:00.000Z',
      '2026-10-19T00:00:00.000Z',
    ]);
  });

  it('returns fewer runs (none) when the expression never fires', () => {
    expect(nextCronRuns('0 0 30 2 *', at('2026-01-01T00:00:00Z'), 3)).toEqual([]);
    expect(nextCronRun('0 0 30 2 *', at('2026-01-01T00:00:00Z'))).toBeNull();
  });

  it('returns [] for n <= 0', () => {
    expect(nextCronRuns('* * * * *', at('2026-01-01T00:00:00Z'), 0)).toEqual([]);
  });
});

describe('nextCronRuns in a time zone', () => {
  it('interprets the fields as wall-clock time in the zone', () => {
    // Warsaw is UTC+2 in October (CEST).
    expect(isoRuns('0 9 * * *', '2026-10-09T00:00:00Z', 2, 'Europe/Warsaw')).toEqual([
      '2026-10-09T07:00:00.000Z',
      '2026-10-10T07:00:00.000Z',
    ]);
    // New York is UTC-4 in October (EDT): 2026-10-09T00:00Z is still 20:00 on the 8th there.
    expect(isoRuns('30 23 * * *', '2026-10-09T00:00:00Z', 1, 'America/New_York')).toEqual(['2026-10-09T03:30:00.000Z']);
    // Half-hour offset (India, UTC+5:30, no DST).
    expect(isoRuns('0 9 * * *', '2026-10-09T00:00:00Z', 1, 'Asia/Kolkata')).toEqual(['2026-10-09T03:30:00.000Z']);
  });

  it('follows the offset change across a DST transition', () => {
    // Europe/Warsaw leaves CEST on 2026-10-25 (03:00 CEST -> 02:00 CET).
    expect(isoRuns('0 9 * * *', '2026-10-24T00:00:00Z', 2, 'Europe/Warsaw')).toEqual([
      '2026-10-24T07:00:00.000Z',
      '2026-10-25T08:00:00.000Z',
    ]);
  });

  it('runs a wall time skipped by spring-forward once, shifted by the gap', () => {
    // Europe/Warsaw 2026-03-29: 02:00 CET jumps to 03:00 CEST; 02:30 does not exist -> 03:30 CEST (01:30Z).
    expect(isoRuns('30 2 * * *', '2026-03-28T12:00:00Z', 2, 'Europe/Warsaw')).toEqual([
      '2026-03-29T01:30:00.000Z',
      '2026-03-30T00:30:00.000Z',
    ]);
    // Every 15 minutes: the skipped hour collapses into the first run after the jump, nothing runs twice.
    expect(isoRuns('*/15 * * * *', '2026-03-29T00:30:00Z', 4, 'Europe/Warsaw')).toEqual([
      '2026-03-29T00:45:00.000Z',
      '2026-03-29T01:00:00.000Z',
      '2026-03-29T01:15:00.000Z',
      '2026-03-29T01:30:00.000Z',
    ]);
  });

  it('runs a wall time repeated by fall-back once (on its first occurrence)', () => {
    // Europe/Warsaw 2026-10-25: 02:00-02:59 happens twice (CEST 00:00Z-00:59Z, then CET 01:00Z-01:59Z).
    expect(isoRuns('30 2 * * *', '2026-10-24T12:00:00Z', 2, 'Europe/Warsaw')).toEqual([
      '2026-10-25T00:30:00.000Z',
      '2026-10-26T01:30:00.000Z',
    ]);
    // Starting inside the second pass: the repeated 02:30 is not run again.
    expect(isoRuns('30 2 * * *', '2026-10-25T01:10:00Z', 1, 'Europe/Warsaw')).toEqual(['2026-10-26T01:30:00.000Z']);
  });

  it('runs an every-hour expression in both passes of a repeated hour (elapsed time, like Vixie cron)', () => {
    // Europe/Warsaw 2026-10-25: 02:00 CEST = 00:00Z, then 02:00 CET = 01:00Z.
    expect(isoRuns('0 * * * *', '2026-10-24T23:30:00Z', 4, 'Europe/Warsaw')).toEqual([
      '2026-10-25T00:00:00.000Z',
      '2026-10-25T01:00:00.000Z',
      '2026-10-25T02:00:00.000Z',
      '2026-10-25T03:00:00.000Z',
    ]);
    // Every 15 minutes: the second pass of 02:00-02:59 runs too, no gap and nothing doubled.
    expect(isoRuns('*/15 * * * *', '2026-10-25T00:30:00Z', 6, 'Europe/Warsaw')).toEqual([
      '2026-10-25T00:45:00.000Z',
      '2026-10-25T01:00:00.000Z',
      '2026-10-25T01:15:00.000Z',
      '2026-10-25T01:30:00.000Z',
      '2026-10-25T01:45:00.000Z',
      '2026-10-25T02:00:00.000Z',
    ]);
    // Starting inside the second pass continues there.
    expect(isoRuns('*/30 * * * *', '2026-10-25T01:10:00Z', 2, 'Europe/Warsaw')).toEqual([
      '2026-10-25T01:30:00.000Z',
      '2026-10-25T02:00:00.000Z',
    ]);
    // Day / month / weekday restrictions still read the wall-clock date.
    expect(isoRuns('*/30 * 26 * *', '2026-10-25T01:10:00Z', 1, 'Europe/Warsaw')).toEqual(['2026-10-25T23:00:00.000Z']);
    expect(isoRuns('15 * * 11 1', '2026-10-25T01:10:00Z', 1, 'America/New_York')).toEqual(['2026-11-02T05:15:00.000Z']);
  });

  it('throws on an unknown time zone', () => {
    expect(() => nextCronRuns('* * * * *', at('2026-01-01T00:00:00Z'), 1, 'Mars/Olympus')).toThrow(/time zone/i);
  });
});

describe('isValidTimeZone / zonedDate', () => {
  it('validates IANA names', () => {
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Europe/Warsaw')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
  });

  it('canonicalises time zone names', () => {
    expect(canonicalTimeZone('europe/warsaw')).toBe('Europe/Warsaw');
    expect(canonicalTimeZone(' america/new_york ')).toBe('America/New_York');
    expect(canonicalTimeZone('utc')).toBe('UTC');
    expect(canonicalTimeZone('Mars/Olympus')).toBe('Mars/Olympus');
  });

  it('formats the calendar date in the zone', () => {
    expect(zonedDate(at('2026-10-09T23:30:00Z'), 'UTC')).toBe('2026-10-09');
    expect(zonedDate(at('2026-10-09T23:30:00Z'), 'Europe/Warsaw')).toBe('2026-10-10');
    expect(zonedDate(at('2026-10-10T02:00:00Z'), 'America/New_York')).toBe('2026-10-09');
  });
});
