import type { Effort } from '@awm/shared';
import { formatMinutes } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { absoluteTime } from '@/lib/format';
import {
  avgTokensText,
  effortChipText,
  effortRanOn,
  effortTip,
  formatDuration,
  formatEffortTime,
  formatTokens,
  formatUsd,
  hasTokens,
  modelLabel,
} from './effort';

const effort = (over: Partial<Effort> = {}): Effort => ({
  seconds: 754,
  measuredAt: '2026-10-09T11:55:00.000Z',
  agentId: 'a1',
  ...over,
});

describe('formatDuration', () => {
  it('seconds under a minute, whole minutes under an hour, then hours with padded minutes', () => {
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(45)).toBe('45s');
    expect(formatDuration(59.9)).toBe('59s');
    expect(formatDuration(60)).toBe('1m');
    expect(formatDuration(12 * 60 + 59)).toBe('12m');
    expect(formatDuration(3600 + 5 * 60)).toBe('1h 05m');
    expect(formatDuration(26 * 3600)).toBe('26h 00m');
    expect(formatDuration(-5)).toBe('0s');
  });
});

describe('formatEffortTime', () => {
  it('uses the compact estimate format (formatMinutes), seconds under a minute', () => {
    expect(formatEffortTime(0)).toBe('0s');
    expect(formatEffortTime(45)).toBe('45s');
    expect(formatEffortTime(12 * 60 + 59)).toBe('12m');
    expect(formatEffortTime(2 * 3600 + 13 * 60 + 40)).toBe('2h13');
    expect(formatEffortTime(90 * 60)).toBe('1h30');
    expect(formatEffortTime(2 * 3600)).toBe('2h');
    expect(formatEffortTime(-5)).toBe('0s');
  });

  it('matches the estimate actual of the same minutes (one format per subtask row)', () => {
    for (const min of [1, 59, 60, 90, 133, 1440]) expect(formatEffortTime(min * 60)).toBe(formatMinutes(min));
  });
});

describe('formatTokens', () => {
  it('plain under 1000, k with one decimal under 10k, whole k, then M', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(1000)).toBe('1k');
    expect(formatTokens(1540)).toBe('1.5k');
    expect(formatTokens(34_200)).toBe('34k');
    expect(formatTokens(999_499)).toBe('999k');
    expect(formatTokens(999_600)).toBe('1M');
    expect(formatTokens(1_234_567)).toBe('1.2M');
    expect(formatTokens(45_600_000)).toBe('46M');
  });
});

describe('effort labels', () => {
  it('chip: time plus input + output tokens; time only without tokens', () => {
    expect(effortChipText(effort({ inputTokens: 30_000, outputTokens: 4_000, cacheReadTokens: 900_000 }))).toBe(
      '12m · 34k',
    );
    expect(effortChipText(effort())).toBe('12m');
    expect(effortChipText(effort({ seconds: 2 * 3600 + 13 * 60, inputTokens: 300_000, outputTokens: 42_000 }))).toBe(
      '2h13 · 342k',
    );
    expect(hasTokens(effort({ outputTokens: 0 }))).toBe(true);
    expect(hasTokens(effort())).toBe(false);
  });

  it('tooltip: time, token breakdown and when it was measured', () => {
    expect(effortTip(effort({ inputTokens: 30_000, outputTokens: 4_000, cacheReadTokens: 900_000 }))).toBe(
      `Time: 12m (754 s)\nTokens: 30,000 in · 4,000 out · 900,000 cache read\nMeasured ${absoluteTime('2026-10-09T11:55:00.000Z')}`,
    );
    expect(effortTip(effort({ outputTokens: 7 }))).toContain('Tokens: ? in · 7 out · ? cache read');
    expect(effortTip(effort({ outputTokens: 7, model: 'claude-haiku-4-5' }))).toContain(
      'cache read\nModel: claude-haiku-4-5\nMeasured',
    );
    expect(effortTip(effort())).not.toContain('Model:');
    expect(effortTip(effort())).toContain('Tokens: unknown (no transcript)');
  });

  it('model labels: the name, Unknown for null', () => {
    expect(modelLabel('claude-sonnet-4-5')).toBe('claude-sonnet-4-5');
    expect(modelLabel(null)).toBe('Unknown');
  });

  it('average token cells show - when unknown', () => {
    expect(avgTokensText(null)).toBe('-');
    expect(avgTokensText(1234)).toBe('1.2k');
  });
});

describe('effortRanOn', () => {
  it('returns the measured tier when it differs from the planned one', () => {
    expect(effortRanOn(effort({ model: 'claude-opus-4-1' }), 'sonnet')).toBe('opus');
    expect(effortRanOn(effort({ model: 'claude-haiku-4-5' }), 'opus')).toBe('haiku');
  });
  it('is null for the same tier (any full id)', () => {
    expect(effortRanOn(effort({ model: 'claude-sonnet-4-5' }), 'sonnet')).toBeNull();
    expect(effortRanOn(effort({ model: 'claude-opus-4-1' }), 'opus')).toBeNull();
  });
  it('is null when the measured model or the planned one is unknown', () => {
    expect(effortRanOn(effort(), 'sonnet')).toBeNull();
    expect(effortRanOn(effort({ model: 'mystery-1' }), 'sonnet')).toBeNull();
    expect(effortRanOn(effort({ model: 'claude-opus-4-1' }), null)).toBeNull();
    expect(effortRanOn(effort({ model: 'claude-opus-4-1' }), undefined)).toBeNull();
  });
});

describe('formatUsd', () => {
  it('uses four decimals under $1 and two from $1', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.0123)).toBe('$0.0123');
    expect(formatUsd(12.345)).toBe('$12.35');
  });
});
