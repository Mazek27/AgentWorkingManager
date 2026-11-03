import { describe, expect, it } from 'vitest';
import { toolCallGroupLabel, toolCallStatusText, toolCallTotals, toolDisplayName } from './toolCalls';

describe('tool call helpers', () => {
  it('totals count, failures, running and the known durations', () => {
    expect(toolCallTotals([])).toEqual({ count: 0, failed: 0, running: false, totalMs: null });
    expect(
      toolCallTotals([
        { status: 'ok', ms: 100 },
        { status: 'error', ms: null },
        { status: 'running', ms: 50 },
      ]),
    ).toEqual({ count: 3, failed: 1, running: true, totalMs: 150 });
  });

  it('labels the group', () => {
    expect(toolCallGroupLabel({ count: 1, failed: 0, running: false, totalMs: null })).toBe('Used 1 tool');
    expect(toolCallGroupLabel({ count: 3, failed: 2, running: false, totalMs: 2400 })).toBe(
      'Used 3 tools · 2 failed · 2.4s',
    );
    expect(toolCallGroupLabel({ count: 3, failed: 0, running: true, totalMs: 1 })).toBe('Using tools…');
  });

  it('status text and display names', () => {
    expect(toolCallStatusText('error', 5)).toBe('Failed');
    expect(toolCallStatusText('ok', 450)).toBe('450ms');
    expect(toolCallStatusText('ok', null)).toBe('done');
    expect(toolDisplayName('mcp__plugin_awm_awm__claim_task')).toBe('claim_task');
    expect(toolDisplayName('Read')).toBe('Read');
  });
});
