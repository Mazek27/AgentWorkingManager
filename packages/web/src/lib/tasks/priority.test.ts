import { describe, expect, it } from 'vitest';
import { PRIORITIES, type TaskIndexEntry } from '@awm/shared';
import { PRIORITY_STYLE, priorityOptions, wipStatus } from './priority';

const entry = (over: Partial<TaskIndexEntry>): TaskIndexEntry => ({
  id: 't',
  title: 'T',
  status: 'in_progress',
  archivedAt: null,
  priority: 'p2',
  assignedAgentId: null,
  parentId: null,
  milestoneId: null,
  labelIds: [],
  ...over,
});

describe('PRIORITY_STYLE', () => {
  it('labels every priority; p2 (normal) has neither stripe nor badge', () => {
    expect(PRIORITIES.map((p) => PRIORITY_STYLE[p].label)).toEqual(['Urgent', 'High', 'Normal', 'Low']);
    expect(PRIORITIES.map((p) => PRIORITY_STYLE[p].short)).toEqual(['P0', 'P1', 'P2', 'P3']);
    expect(PRIORITIES.map((p) => PRIORITY_STYLE[p].stripe)).toEqual(['bg-red-solid', 'bg-amber', '', 'bg-dot-idle']);
    expect(PRIORITIES.map((p) => PRIORITY_STYLE[p].badge)).toEqual(['red', 'amber', null, 'neutral']);
  });

  it('priorityOptions lists p0..p3 in order', () => {
    expect(priorityOptions()).toEqual([
      { value: 'p0', label: 'P0 Urgent', textValue: 'Urgent' },
      { value: 'p1', label: 'P1 High', textValue: 'High' },
      { value: 'p2', label: 'P2 Normal', textValue: 'Normal' },
      { value: 'p3', label: 'P3 Low', textValue: 'Low' },
    ]);
  });
});

describe('wipStatus', () => {
  const agents = [
    { id: 'a', name: 'claude-a' },
    { id: 'b', name: 'claude-b' },
  ];

  it('is undefined when the limit is off or the index is not loaded', () => {
    expect(wipStatus([entry({ assignedAgentId: 'a' })], agents, 0)).toBeUndefined();
    expect(wipStatus(undefined, agents, 2)).toBeUndefined();
  });

  it('counts live in_progress tasks per agent; max is the busiest agent; over lists agents above the limit', () => {
    const index = [
      entry({ id: '1', assignedAgentId: 'a' }),
      entry({ id: '2', assignedAgentId: 'a' }),
      entry({ id: '3', assignedAgentId: 'a' }),
      entry({ id: '4', assignedAgentId: 'b' }),
      entry({ id: '5', assignedAgentId: 'b' }),
      entry({ id: '6', assignedAgentId: 'b', status: 'todo' }),
      entry({ id: '7', assignedAgentId: 'b', archivedAt: '2026-01-01T00:00:00.000Z' }),
      entry({ id: '8', assignedAgentId: null }),
      entry({ id: '9', assignedAgentId: 'gone' }),
      entry({ id: '10', assignedAgentId: 'gone' }),
      entry({ id: '11', assignedAgentId: 'gone' }),
    ];
    expect(wipStatus(index, agents, 2)).toEqual({
      max: 3,
      limit: 2,
      over: [
        { name: 'claude-a', count: 3 },
        { name: 'gone', count: 3 },
      ],
    });
    expect(wipStatus(index, agents, 3)).toEqual({ max: 3, limit: 3, over: [] });
    expect(wipStatus([], agents, 1)).toEqual({ max: 0, limit: 1, over: [] });
  });
});
