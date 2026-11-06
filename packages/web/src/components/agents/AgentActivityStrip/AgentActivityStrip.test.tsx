import type { ToolCallsResult } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { AgentActivityStrip, showsActivityStrip } from './AgentActivityStrip';

const NOW = Date.parse('2026-11-04T12:00:00.000Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const trace: ToolCallsResult = {
  agentId: 'a1',
  enabled: true,
  running: [],
  calls: [
    { id: '3', tool: 'Bash', summary: '', ms: null, status: 'error', at: at(10_000), toolUseId: null },
    { id: '2', tool: 'Read', summary: '', ms: null, status: 'ok', at: at(60_000), toolUseId: null },
    { id: '1', tool: 'Read', summary: '', ms: null, status: 'ok', at: at(3_600_000), toolUseId: null },
  ],
};

describe('AgentActivityStrip', () => {
  it('draws one tick per call in the window, failed ones red, with a label and a failed count', () => {
    const html = renderStatic(<AgentActivityStrip agentId="a1" now={NOW} />, {
      data: [[keys.agentToolCalls('a1'), trace]],
    });
    expect(html).toContain('aria-label="2 tool calls in the last 5 minutes, 1 failed"');
    expect(html.match(/data-tick="ok"/g)).toHaveLength(1);
    expect(html.match(/data-tick="error"/g)).toHaveLength(1);
    expect(html).toContain('1 failed</span>');
  });

  it('is an empty strip before the trace has loaded', () => {
    const html = renderStatic(<AgentActivityStrip agentId="a1" now={NOW} />);
    expect(html).toContain('aria-label="No tool calls in the last 5 minutes"');
    expect(html).not.toContain('data-tick');
  });
});

describe('showsActivityStrip', () => {
  it('needs toolTrace on and an agent that is neither removed nor folded', () => {
    expect(showsActivityStrip(true, { removedAt: null }, false)).toBe(true);
    expect(showsActivityStrip(false, { removedAt: null }, false)).toBe(false);
    expect(showsActivityStrip(true, { removedAt: '2026-11-04T11:00:00Z' }, false)).toBe(false);
    expect(showsActivityStrip(true, { removedAt: null }, true)).toBe(false);
  });
});
