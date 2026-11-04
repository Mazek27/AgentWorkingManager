import { describe, expect, it } from 'vitest';
import { ACTIVITY_WINDOW_MS, activityStrip, activityStripLabel } from './activityStrip';

const NOW = Date.parse('2026-11-04T12:00:00.000Z');
const ago = (ms: number, status = 'ok') => ({ at: new Date(NOW - ms).toISOString(), status });

describe('activityStrip', () => {
  it('places ticks by age over the window, oldest first, and marks errors', () => {
    const s = activityStrip([ago(0), ago(ACTIVITY_WINDOW_MS / 2, 'error'), ago(ACTIVITY_WINDOW_MS)], NOW);
    expect(s.ticks).toEqual([
      { pos: 0, failed: false },
      { pos: 0.5, failed: true },
      { pos: 1, failed: false },
    ]);
    expect(s.total).toBe(3);
    expect(s.failed).toBe(1);
  });

  it('drops calls older than the window and bad timestamps, clamps future ones to now', () => {
    const s = activityStrip([ago(ACTIVITY_WINDOW_MS + 1), { at: 'nope', status: 'ok' }, ago(-10_000)], NOW);
    expect(s.ticks).toEqual([{ pos: 1, failed: false }]);
  });

  it('is empty without calls', () => {
    expect(activityStrip([], NOW)).toEqual({ ticks: [], total: 0, failed: 0 });
  });

  it('labels the strip with the counts, failures spelled out', () => {
    expect(activityStripLabel(activityStrip([], NOW))).toBe('No tool calls in the last 5 minutes');
    expect(activityStripLabel(activityStrip([ago(1000)], NOW))).toBe('1 tool call in the last 5 minutes');
    expect(activityStripLabel(activityStrip([ago(1000), ago(2000, 'error')], NOW))).toBe(
      '2 tool calls in the last 5 minutes, 1 failed',
    );
  });
});
