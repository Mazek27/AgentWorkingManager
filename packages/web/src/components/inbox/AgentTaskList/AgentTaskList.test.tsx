import type { OverviewSummaryTask } from '@awm/shared';
import { describe, expect, it, vi } from 'vitest';
import { AgentTaskRow } from '@/components/inbox/AgentTaskRow';
import { flipDeltas } from '@/hooks/useFlip';
import { buildAgentTasks } from '@/lib/inbox/agentTasks';
import { renderStatic } from '@/test/renderStatic';
import { AgentTaskList } from './AgentTaskList';

const NOW = Date.parse('2026-11-03T12:00:00.000Z');
const live = { id: 'a1', name: 'impl-606', lastSeenAt: '2026-11-03T11:59:50.000Z', staleAt: null };

function t(over: Partial<OverviewSummaryTask> & { id: string }): OverviewSummaryTask {
  return {
    key: 'AWM-606',
    projectId: 'p',
    projectName: 'AWM',
    title: 'Agent Inbox',
    status: 'in_progress',
    assignedAgentId: 'a1',
    assignedAgent: live,
    openQuestions: 0,
    orphaned: false,
    updatedAt: '2026-11-03T11:55:00.000Z',
    subtaskCounts: { total: 4, done: 1, todo: 2, in_progress: 1, blocked: 0 },
    ...over,
  } as OverviewSummaryTask;
}

const items = buildAgentTasks(
  [
    t({ id: 'w' }),
    t({ id: 'r', status: 'in_review', title: 'Reviewed one' }),
    t({ id: 'n', openQuestions: 1, title: 'Asking one' }),
    t({ id: 's', orphaned: true, title: 'Stuck one' }),
  ],
  [],
  NOW,
);

describe('AgentTaskList', () => {
  it('sub-tab triggers with counters, rows in group order', () => {
    const html = renderStatic(<AgentTaskList items={items} filter="all" onFilter={() => {}} now={NOW} />);
    for (const label of ['All', 'Needs you', 'Review', 'Stuck', 'Working']) expect(html).toContain(label);
    expect(html).toContain('aria-label="Agent task groups"');
    expect(html.indexOf('Asking one')).toBeLessThan(html.indexOf('Reviewed one'));
    expect(html.indexOf('Reviewed one')).toBeLessThan(html.indexOf('Stuck one'));
    expect(html.indexOf('Stuck one')).toBeLessThan(html.indexOf('Agent Inbox'));
    expect(html).toContain('data-flip="w"');
  });

  it('a filter shows only its group; an empty one the empty state', () => {
    const html = renderStatic(<AgentTaskList items={items} filter="review" onFilter={() => {}} now={NOW} />);
    expect(html).toContain('Reviewed one');
    expect(html).not.toContain('Asking one');
    const none = renderStatic(<AgentTaskList items={[]} filter="all" onFilter={() => {}} now={NOW} />);
    expect(none).toContain('No agent tasks here');
  });
});

describe('AgentTaskRow', () => {
  it('working row: working pill and live clock, collapsed details not mounted', () => {
    const html = renderStatic(<AgentTaskRow item={items.find((i) => i.task.id === 'w')!} now={NOW} />);
    expect(html).toContain('data-working-pill');
    expect(html).toContain('data-agent-clock');
    expect(html).toContain('AWM-606');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('Last steps');
  });

  it('the clock counts from claimedAt, falling back to updatedAt', () => {
    vi.useFakeTimers({ now: NOW });
    const clock = (claimedAt: string | null) => {
      const [item] = buildAgentTasks([t({ id: 'w', claimedAt })], [], NOW);
      return renderStatic(<AgentTaskRow item={item!} now={NOW} />).match(/data-agent-clock=""[^>]*>([^<]*)</)?.[1];
    };
    expect(clock('2026-11-03T11:50:00.000Z')).toBe('10m 00s');
    expect(clock(null)).toBe('5m 00s');
    vi.useRealTimers();
  });

  it('non-working rows show a state chip instead of the pill', () => {
    const html = renderStatic(<AgentTaskRow item={items.find((i) => i.task.id === 's')!} now={NOW} />);
    expect(html).not.toContain('data-working-pill');
    expect(html).toContain('Stuck');
  });
});

describe('flipDeltas', () => {
  it('returns the moved distance of keys present in both, ignoring new and unmoved', () => {
    const d = flipDeltas(
      new Map([
        ['a', 0],
        ['b', 50],
        ['c', 100],
      ]),
      new Map([
        ['a', 0],
        ['b', 100],
        ['d', 10],
      ]),
    );
    expect([...d]).toEqual([['b', -50]]);
  });
});
