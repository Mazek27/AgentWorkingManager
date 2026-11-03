import type { OverviewAgent, OverviewSummaryTask } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  agentInboxAttention,
  agentTaskCounts,
  agentTaskGroup,
  buildAgentTasks,
  filterAgentTasks,
  parseAgentTaskFilter,
} from './agentTasks';

const NOW = Date.parse('2026-11-03T12:00:00.000Z');
const live = { id: 'a1', name: 'impl', lastSeenAt: '2026-11-03T11:59:50.000Z', staleAt: null };
const stale = { ...live, id: 'a2', staleAt: '2026-11-03T11:00:00.000Z' };

function t(over: Partial<OverviewSummaryTask> & { id: string }): OverviewSummaryTask {
  return {
    key: 'AWM-1',
    projectId: 'p',
    projectName: 'P',
    title: 'T',
    status: 'in_progress',
    assignedAgentId: 'a1',
    assignedAgent: live,
    openQuestions: 0,
    orphaned: false,
    updatedAt: '2026-11-03T11:00:00.000Z',
    subtaskCounts: { total: 0, done: 0, todo: 0, in_progress: 0, blocked: 0 },
    ...over,
  } as OverviewSummaryTask;
}

describe('agentTaskGroup', () => {
  it('maps tasks to one group with needs > review > stuck > working', () => {
    expect(agentTaskGroup(t({ id: '1' }), NOW)).toBe('working');
    expect(agentTaskGroup(t({ id: '1', openQuestions: 1, status: 'in_review' }), NOW)).toBe('needs');
    expect(agentTaskGroup(t({ id: '1', status: 'in_review', orphaned: true }), NOW)).toBe('review');
    expect(agentTaskGroup(t({ id: '1', orphaned: true }), NOW)).toBe('stuck');
    expect(agentTaskGroup(t({ id: '1', status: 'blocked' }), NOW)).toBe('stuck');
    expect(agentTaskGroup(t({ id: '1', assignedAgent: stale }), NOW)).toBe('stuck');
    expect(agentTaskGroup(t({ id: '1', assignedAgent: null, assignedAgentId: null }), NOW)).toBe('stuck');
  });
  it('ignores done and todo tasks', () => {
    expect(agentTaskGroup(t({ id: '1', status: 'done' }), NOW)).toBeNull();
    expect(agentTaskGroup(t({ id: '1', status: 'todo' }), NOW)).toBeNull();
  });
});

describe('buildAgentTasks', () => {
  const tasks = [
    t({ id: 'w-old', updatedAt: '2026-11-03T08:00:00.000Z' }),
    t({ id: 'w-new', updatedAt: '2026-11-03T11:30:00.000Z' }),
    t({ id: 'r-new', status: 'in_review', updatedAt: '2026-11-03T11:00:00.000Z' }),
    t({ id: 'r-old', status: 'in_review', updatedAt: '2026-11-03T07:00:00.000Z' }),
    t({ id: 'n', openQuestions: 2, updatedAt: '2026-11-03T06:00:00.000Z' }),
    t({ id: 's', status: 'blocked' }),
    t({ id: 'x', status: 'done' }),
  ];
  const items = buildAgentTasks(tasks, [live as unknown as OverviewAgent], NOW);

  it('orders needs, review (longest wait first), stuck, working (newest first)', () => {
    expect(items.map((i) => i.task.id)).toEqual(['n', 'r-old', 'r-new', 's', 'w-new', 'w-old']);
  });
  it('counts, filters and attention', () => {
    expect(agentTaskCounts(items)).toEqual({ needs: 1, review: 2, stuck: 1, working: 2 });
    expect(filterAgentTasks(items, 'review').map((i) => i.task.id)).toEqual(['r-old', 'r-new']);
    expect(filterAgentTasks(items, 'all')).toHaveLength(6);
    expect(agentInboxAttention(items)).toBe(3);
  });
  it('attaches the agent record', () => {
    expect(items[0]!.agent?.id).toBe('a1');
  });
  it('parses the filter param', () => {
    expect(parseAgentTaskFilter('stuck')).toBe('stuck');
    expect(parseAgentTaskFilter('nope')).toBe('all');
    expect(parseAgentTaskFilter(null)).toBe('all');
  });
});
