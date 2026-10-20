import { describe, expect, it } from 'vitest';
import {
  mapPriority,
  mapStatus,
  normaliseValue,
  parseBool,
  parseDateOnly,
  parseEstimate,
  parseTimestamp,
} from './value-maps.js';

describe('normaliseValue', () => {
  it('lower-cases, trims and collapses _ - and spaces', () => {
    expect(normaliseValue('  In_Progress ')).toBe('in progress');
    expect(normaliseValue('on--hold')).toBe('on hold');
  });
});

describe('mapStatus', () => {
  it('reads AWM status names and synonyms', () => {
    expect(mapStatus('todo')).toBe('todo');
    expect(mapStatus('IN_PROGRESS')).toBe('in_progress');
    expect(mapStatus('in-review')).toBe('in_review');
    for (const v of ['To Do', 'open', 'Backlog', 'new']) expect(mapStatus(v)).toBe('todo');
    for (const v of ['In Progress', 'doing', 'WIP', 'started']) expect(mapStatus(v)).toBe('in_progress');
    for (const v of ['Review', 'QA', 'In Review']) expect(mapStatus(v)).toBe('in_review');
    for (const v of ['On hold', 'waiting', 'Blocked']) expect(mapStatus(v)).toBe('blocked');
    for (const v of ['Done', 'closed', 'Complete', 'completed', 'Resolved', 'shipped'])
      expect(mapStatus(v)).toBe('done');
  });

  it('returns null for blank or unknown values', () => {
    expect(mapStatus('')).toBeNull();
    expect(mapStatus('  ')).toBeNull();
    expect(mapStatus('Icebox')).toBeNull();
  });

  it('lets the user map win, case-insensitively', () => {
    expect(mapStatus('Icebox', { icebox: 'blocked' })).toBe('blocked');
    expect(mapStatus('Done', { DONE: 'in_review' })).toBe('in_review');
    expect(mapStatus('Ready for QA', { ready_for_qa: 'in_review' })).toBe('in_review');
  });
});

describe('mapPriority', () => {
  it('reads p0-p3 and the Jira / common synonyms', () => {
    expect(mapPriority('P1')).toBe('p1');
    expect(mapPriority('Highest')).toBe('p0');
    expect(mapPriority('urgent')).toBe('p0');
    expect(mapPriority('critical')).toBe('p0');
    expect(mapPriority('High')).toBe('p1');
    expect(mapPriority('Medium')).toBe('p2');
    expect(mapPriority('Low')).toBe('p3');
    expect(mapPriority('Lowest')).toBe('p3');
  });

  it('returns null for blank or unknown values; the user map wins', () => {
    expect(mapPriority('')).toBeNull();
    expect(mapPriority('whenever')).toBeNull();
    expect(mapPriority('whenever', { Whenever: 'p3' })).toBe('p3');
    expect(mapPriority('High', { high: 'p0' })).toBe('p0');
  });
});

describe('parseEstimate', () => {
  it('reads sizes, minutes and durations', () => {
    expect(parseEstimate('S')).toBe('S');
    expect(parseEstimate('xl')).toBe('XL');
    expect(parseEstimate('45')).toBe(45);
    expect(parseEstimate('30m')).toBe(30);
    expect(parseEstimate('2h')).toBe(120);
    expect(parseEstimate('1.5h')).toBe(90);
    expect(parseEstimate('1d')).toBe(1440);
    expect(parseEstimate('1h 30m')).toBe(90);
    expect(parseEstimate('2 hrs')).toBe(120);
  });

  it('reads seconds (Jira Original Estimate)', () => {
    expect(parseEstimate('7200', { seconds: true })).toBe(120);
    expect(parseEstimate('90', { seconds: true })).toBe(2);
  });

  it('returns null for blank and undefined for invalid or out-of-range values', () => {
    expect(parseEstimate('')).toBeNull();
    expect(parseEstimate('  ')).toBeNull();
    expect(parseEstimate('soon')).toBeUndefined();
    expect(parseEstimate('2x')).toBeUndefined();
    expect(parseEstimate('2h tomorrow')).toBeUndefined();
    expect(parseEstimate('0')).toBeUndefined();
    expect(parseEstimate('31d')).toBeUndefined();
    expect(parseEstimate('10', { seconds: true })).toBeUndefined();
  });
});

describe('parseBool', () => {
  it('reads true / false words and returns null otherwise', () => {
    for (const v of ['true', 'TRUE', 'yes', 'Y', '1', 'x', 'X']) expect(parseBool(v)).toBe(true);
    for (const v of ['false', 'no', 'N', '0', '', '  ']) expect(parseBool(v)).toBe(false);
    expect(parseBool('maybe')).toBeNull();
  });
});

describe('parseDateOnly / parseTimestamp', () => {
  it('reads ISO dates and date-times, blank and invalid values', () => {
    expect(parseDateOnly('2026-10-12')).toBe('2026-10-12');
    expect(parseDateOnly('2026-10-12T23:59:00.000Z')).toBe('2026-10-12');
    expect(parseDateOnly('  ')).toBeNull();
    expect(parseDateOnly('2026-02-31')).toBeUndefined();
    expect(parseDateOnly('soon')).toBeUndefined();
    expect(parseDateOnly('Oct 12, 2026')).toBe('2026-10-12');
    expect(parseTimestamp('2026-10-12T10:00:00Z')).toBe('2026-10-12T10:00:00.000Z');
    expect(parseTimestamp('')).toBeNull();
    expect(parseTimestamp('nope')).toBeUndefined();
  });
});
