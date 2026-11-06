import type { ToolCallsResult } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { AgentToolCalls } from './AgentToolCalls';

const trace: ToolCallsResult = {
  agentId: 'a1',
  enabled: true,
  running: [],
  calls: [
    {
      id: '2',
      tool: 'Bash',
      summary: 'git push',
      ms: 900,
      status: 'error',
      at: '2026-11-03T12:00:02Z',
      toolUseId: null,
    },
    { id: '1', tool: 'Read', summary: 'App.tsx', ms: 100, status: 'ok', at: '2026-11-03T12:00:01Z', toolUseId: null },
  ],
};
const projects = (toolTrace: boolean) => [keys.projects(), [{ id: 'p1', name: 'demo', toolTrace }]] as const;

describe('AgentToolCalls', () => {
  it('lists the calls in a folded group when the project has the trace on', () => {
    const html = renderStatic(<AgentToolCalls agentId="a1" projectId="p1" />, {
      data: [projects(true), [keys.agentToolCalls('a1'), trace]],
    });
    expect(html).toContain('Used 2 tools · 1 failed · 1.0s');
    expect(html).toContain('aria-label="Bash: git push"');
    expect(html).toContain('aria-label="Read: App.tsx"');
  });

  it('renders nothing with the trace off or without calls; wrap frames the group', () => {
    expect(
      renderStatic(<AgentToolCalls agentId="a1" projectId="p1" />, {
        data: [projects(false), [keys.agentToolCalls('a1'), trace]],
      }),
    ).toBe('');
    expect(
      renderStatic(<AgentToolCalls agentId="a1" projectId="p1" wrap={(g) => <section>{g}</section>} />, {
        data: [projects(true), [keys.agentToolCalls('a1'), { ...trace, calls: [] }]],
      }),
    ).toBe('');
    const wrapped = renderStatic(
      <AgentToolCalls agentId="a1" projectId="p1" limit={1} wrap={(g) => <section id="now">{g}</section>} />,
      { data: [projects(true), [keys.agentToolCalls('a1'), trace]] },
    );
    expect(wrapped).toContain('<section id="now">');
    expect(wrapped).toContain('Used 1 tool · 1 failed');
  });
});
