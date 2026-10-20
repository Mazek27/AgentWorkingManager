import type { Agent, AgentMetrics } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AgentsCard } from './AgentsCard';

const H = 3_600_000;
const NOW = Date.parse('2026-01-15T12:30:00.000Z');

const agent = (over: Partial<AgentMetrics>): AgentMetrics => ({
  agentId: 'a1',
  name: 'main',
  sessions: 38,
  totalSessionMs: 41 * H + 10 * 60_000,
  longestSessionMs: 3 * H,
  tasksCompleted: 9,
  subtasksCompleted: 40,
  lastActiveAt: '2026-01-15T12:00:00.000Z',
  ...over,
});
const live = { id: 'a1', name: 'main', lastSeenAt: '2026-01-15T12:29:30.000Z', staleAt: null } as unknown as Agent;

describe('AgentsCard', () => {
  it('renders state, name, done chip and total per actor', () => {
    const html = renderStatic(
      <AgentsCard
        agents={[agent({}), agent({ agentId: null, name: 'You (UI)', tasksCompleted: 0 })]}
        projectAgents={[live]}
        now={NOW}
      />,
    );
    expect(html).toContain('data-state="live"');
    expect(html).toContain('9 done');
    expect(html).toContain('0 done');
    expect(html).toContain('1d 17h');
    expect(html).toContain('You (UI)');
    expect(html).toContain('font-semibold');
    expect(html.split('data-slot="collapsible"')[0]).not.toContain('<table');
  });

  it('shows gone for a removed agent, whatever its stale state, and nothing for the UI row', () => {
    const removed = {
      ...live,
      staleAt: '2026-01-15T12:00:00.000Z',
      removedAt: '2026-01-15T12:10:00.000Z',
    } as unknown as Agent;
    const html = renderStatic(
      <AgentsCard
        agents={[agent({}), agent({ agentId: null, name: 'You (UI)' })]}
        projectAgents={[removed]}
        now={NOW}
      />,
    );
    expect(html).toContain('data-state="gone"');
    expect(html).not.toContain('data-state="stale"');
    expect(html.match(/data-state="gone"/g)).toHaveLength(1);
  });

  it('keeps sessions, longest, completed and open/done behind a Details disclosure', () => {
    const html = renderStatic(
      <AgentsCard
        agents={[agent({})]}
        byAgent={[
          { agentId: 'a1', name: 'main', open: 2, done: 5 },
          { agentId: null, name: 'You (UI)', open: 0, done: 1 },
        ]}
        now={NOW}
      />,
    );
    const details = html.slice(html.indexOf('data-slot="collapsible"'));
    expect(details).toContain('data-slot="collapsible-trigger"');
    for (const h of ['Sessions', 'Longest', 'Open', 'Done', 'Completed']) expect(details).toContain(`>${h}<`);
    expect(details).toContain('9 / 40');
    expect(details).toContain('3h 00m');
    expect(details).toContain('You (UI)');
  });

  it('leaves the state empty for an unknown agent', () => {
    const html = renderStatic(<AgentsCard agents={[agent({ agentId: 'zz' })]} projectAgents={[live]} now={NOW} />);
    expect(html.split('data-slot="collapsible"')[0]).not.toContain('data-state="live"');
    expect(html).toContain('w-[62px]');
  });

  it('has an empty state', () => {
    const html = renderStatic(<AgentsCard agents={[]} now={0} />);
    expect(html).toContain('No agent sessions in this window.');
  });
});
