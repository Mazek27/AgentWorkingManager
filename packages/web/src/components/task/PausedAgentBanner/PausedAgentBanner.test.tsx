import type { Agent } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { PausedAgentBanner } from './PausedAgentBanner';

const NOW = Date.parse('2026-10-13T08:10:00.000Z');
const T = '2026-10-13T08:00:00.000Z';
const agent: Agent = {
  id: 'a1',
  name: 'impl-1',
  projectId: 'p1',
  sessionLabel: null,
  role: null,
  description: null,
  registeredAt: T,
  lastSeenAt: T,
  staleAt: null,
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
  parentAgentId: null,
};

describe('PausedAgentBanner', () => {
  it('renders nothing without a paused or stopping assignee, or for a done task', () => {
    expect(renderStatic(<PausedAgentBanner task={{ status: 'in_progress', assignedAgent: agent }} now={NOW} />)).toBe(
      '',
    );
    expect(renderStatic(<PausedAgentBanner task={{ status: 'in_progress', assignedAgent: null }} now={NOW} />)).toBe(
      '',
    );
    const paused = { ...agent, pausedAt: T };
    expect(renderStatic(<PausedAgentBanner task={{ status: 'done', assignedAgent: paused }} now={NOW} />)).toBe('');
  });

  it('says who paused the agent and why, with Resume', () => {
    const html = renderStatic(
      <PausedAgentBanner
        task={{
          status: 'in_progress',
          assignedAgent: { ...agent, pausedAt: T, pausedBy: 'Karol', pauseReason: 'hold' },
        }}
        now={NOW}
      />,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('impl-1 is paused by Karol');
    expect(html).toContain(': hold');
    expect(html).toContain('>Resume</button>');
  });

  it('shows a pending stop with Cancel stop', () => {
    const html = renderStatic(
      <PausedAgentBanner
        task={{ status: 'in_progress', assignedAgent: { ...agent, stopRequestedAt: T, stopReason: 'enough' } }}
        now={NOW}
      />,
    );
    expect(html).toContain('Stop requested for impl-1');
    expect(html).toContain('>Cancel stop</button>');
  });
});
