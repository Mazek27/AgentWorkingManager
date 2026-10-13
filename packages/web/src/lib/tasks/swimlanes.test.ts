import { describe, expect, it } from 'vitest';
import type { LabelColor, Status } from '@awm/shared';
import {
  ARCHIVED_REFUSAL,
  NEEDS_AGENT,
  buildLanes,
  cardId,
  cellId,
  dropPatch,
  isOpenMilestone,
  laneKey,
  parseBoardGroup,
  parseCardId,
  parseCellId,
  parseLaneKey,
  type LaneIndexEntry,
  type LaneTask,
} from './swimlanes';

const lbl = (id: string, color: LabelColor = 'gray') => ({ id, name: id.toUpperCase(), color });

function task(id: string, over: Partial<LaneTask> = {}): LaneTask {
  return {
    id,
    status: 'todo',
    assignedAgentId: null,
    priority: 'p2',
    milestoneId: null,
    labels: [],
    archivedAt: null,
    ...over,
  };
}

const agents = [
  { id: 'a1', name: 'alice', removedAt: null },
  { id: 'a2', name: 'bob', removedAt: null },
  { id: 'a3', name: 'gone', removedAt: '2026-01-01T00:00:00.000Z' },
];
const labels = [lbl('l1', 'red'), lbl('l2', 'blue'), lbl('l3')];
const milestones = [
  { id: 'm1', name: 'M1', taskCounts: { total: 2, done: 1 } },
  { id: 'm2', name: 'M2', taskCounts: { total: 3, done: 3 } },
  { id: 'm3', name: 'M3' },
];
const ctx = { agents, labels, milestones };

const keys = (lanes: { key: string }[]) => lanes.map((l) => l.key);

describe('parseBoardGroup', () => {
  it('keeps the known groups and maps anything else to none', () => {
    expect(parseBoardGroup('label')).toBe('label');
    expect(parseBoardGroup('nope')).toBe('none');
    expect(parseBoardGroup(null)).toBe('none');
    expect(parseBoardGroup(undefined)).toBe('none');
  });
});

describe('lane, card and cell ids', () => {
  it('names lanes per group with `none` for the null lane', () => {
    expect(laneKey('agent', 'a1')).toBe('agent:a1');
    expect(laneKey('agent', null)).toBe('agent:none');
    expect(laneKey('priority', 'p0')).toBe('priority:p0');
    expect(laneKey('label', null)).toBe('label:none');
    expect(laneKey('milestone', 'm1')).toBe('milestone:m1');
  });

  it('round-trips lane keys and rejects anything else', () => {
    for (const [g, v] of [
      ['agent', 'a1'],
      ['agent', null],
      ['priority', 'p3'],
      ['label', 'x_-1'],
      ['label', null],
      ['milestone', null],
    ] as const) {
      expect(parseLaneKey(laneKey(g, v))).toEqual({ group: g, value: v });
    }
    for (const bad of ['', 'agent', 'agent:', 'none:x', 'priority:p9', 'priority:none', 'label:a:b', 'label:a|b']) {
      expect(parseLaneKey(bad)).toBeNull();
    }
  });

  it('round-trips card ids', () => {
    const id = cardId(laneKey('label', 'l1'), 't-1_x');
    expect(id).toBe('label:l1|t-1_x');
    expect(parseCardId(id)).toEqual({ laneKey: 'label:l1', taskId: 't-1_x' });
    expect(parseCardId(cardId('agent:none', 't1'))).toEqual({ laneKey: 'agent:none', taskId: 't1' });
    expect(parseCardId('t1')).toBeNull();
    expect(parseCardId('label:l1|')).toBeNull();
    expect(parseCardId('bogus|t1')).toBeNull();
  });

  it('round-trips cell ids', () => {
    const id = cellId('in_progress', laneKey('milestone', null));
    expect(id).toBe('cell:in_progress:milestone:none');
    expect(parseCellId(id)).toEqual({ status: 'in_progress', laneKey: 'milestone:none' });
    expect(parseCellId('cell:in_review:priority:p1')).toEqual({ status: 'in_review', laneKey: 'priority:p1' });
    for (const bad of ['in_progress:agent:a1', 'cell:nope:agent:a1', 'cell:todo', 'cell:todo:bogus', 'label:l1|t1']) {
      expect(parseCellId(bad)).toBeNull();
    }
  });
});

describe('buildLanes', () => {
  it('has no lanes without grouping', () => {
    expect(buildLanes('none', [task('t1')], ctx)).toEqual([]);
  });

  it('agent: agents with tasks in list order, then Unassigned; project order inside each status', () => {
    const tasks = [
      task('t1', { assignedAgentId: 'a2', status: 'done' }),
      task('t2'),
      task('t3', { assignedAgentId: 'a1', status: 'in_progress' }),
      task('t4', { assignedAgentId: 'a2', status: 'done' }),
      task('t5', { assignedAgentId: 'a2', status: 'todo' }),
    ];
    const lanes = buildLanes('agent', tasks, ctx);
    expect(keys(lanes)).toEqual(['agent:a1', 'agent:a2', 'agent:none']);
    expect(lanes.map((l) => [l.title, l.value, l.count])).toEqual([
      ['alice', 'a1', 1],
      ['bob', 'a2', 3],
      ['Unassigned', null, 1],
    ]);
    expect(lanes[1]!.tasksByStatus).toEqual({ todo: ['t5'], in_progress: [], blocked: [], in_review: [], done: ['t1', 't4'] });
  });

  it('agent: keepEmpty adds the live agents and Unassigned, not removed ones; removed agents with tasks stay', () => {
    expect(keys(buildLanes('agent', [], ctx, { keepEmpty: true }))).toEqual(['agent:a1', 'agent:a2', 'agent:none']);
    expect(keys(buildLanes('agent', [], ctx))).toEqual([]);
    const lanes = buildLanes('agent', [task('t1', { assignedAgentId: 'a3' })], ctx, { keepEmpty: true });
    expect(keys(lanes)).toEqual(['agent:a1', 'agent:a2', 'agent:a3', 'agent:none']);
  });

  it('agent: an agent missing from the list still gets a lane (its name from the task, else Unknown agent)', () => {
    const named = task('t1', {
      assignedAgentId: 'zz',
      assignedAgent: { id: 'zz', name: 'ghost' } as LaneTask['assignedAgent'],
    });
    const lanes = buildLanes('agent', [task('t0'), named, task('t2', { assignedAgentId: 'yy' })], ctx);
    expect(lanes.map((l) => [l.key, l.title])).toEqual([
      ['agent:zz', 'ghost'],
      ['agent:yy', 'Unknown agent'],
      ['agent:none', 'Unassigned'],
    ]);
  });

  it('priority: P0..P3 always, even empty', () => {
    const lanes = buildLanes('priority', [task('t1', { priority: 'p1' }), task('t2', { priority: 'p1' })], ctx);
    expect(lanes.map((l) => [l.key, l.title, l.count])).toEqual([
      ['priority:p0', 'P0 Urgent', 0],
      ['priority:p1', 'P1 High', 2],
      ['priority:p2', 'P2 Normal', 0],
      ['priority:p3', 'P3 Low', 0],
    ]);
    expect(lanes[0]!.tasksByStatus.todo).toEqual([]);
  });

  it('label: label order, a multi-label task in each of its lanes, No label last; tone = label colour', () => {
    const tasks = [
      task('t1', { labels: [lbl('l2', 'blue'), lbl('l1', 'red')] }),
      task('t2'),
      task('t3', { labels: [lbl('l1', 'red')], status: 'blocked' }),
    ];
    const lanes = buildLanes('label', tasks, ctx);
    expect(lanes.map((l) => [l.key, l.title, l.tone, l.count])).toEqual([
      ['label:l1', 'L1', 'red', 2],
      ['label:l2', 'L2', 'blue', 1],
      ['label:none', 'No label', undefined, 1],
    ]);
    expect(lanes[0]!.tasksByStatus).toMatchObject({ todo: ['t1'], blocked: ['t3'] });
    expect(lanes[1]!.tasksByStatus.todo).toEqual(['t1']);
  });

  it('label: counts a task once per lane; unknown labels take the name on the task; keepEmpty shows all', () => {
    const lanes = buildLanes('label', [task('t1', { labels: [lbl('l1'), lbl('l1'), lbl('x9', 'teal')] })], ctx);
    expect(lanes.map((l) => [l.key, l.title, l.tone, l.count])).toEqual([
      ['label:l1', 'L1', 'red', 1],
      ['label:x9', 'X9', 'teal', 1],
    ]);
    expect(keys(buildLanes('label', [], ctx, { keepEmpty: true }))).toEqual([
      'label:l1',
      'label:l2',
      'label:l3',
      'label:none',
    ]);
  });

  it('milestone: milestones with tasks (closed too), unknown ones, No milestone last; keepEmpty adds open ones', () => {
    const tasks = [task('t1', { milestoneId: 'm2', status: 'done' }), task('t2'), task('t3', { milestoneId: 'mx' })];
    const lanes = buildLanes('milestone', tasks, ctx);
    expect(lanes.map((l) => [l.key, l.title, l.count])).toEqual([
      ['milestone:m2', 'M2', 1],
      ['milestone:mx', 'Unknown milestone', 1],
      ['milestone:none', 'No milestone', 1],
    ]);
    expect(keys(buildLanes('milestone', [], ctx, { keepEmpty: true }))).toEqual([
      'milestone:m1',
      'milestone:m3',
      'milestone:none',
    ]);
  });

  describe('exact counts from the task index', () => {
    const entry = (id: string, over: Partial<LaneIndexEntry> = {}): LaneIndexEntry => ({
      id,
      status: 'todo',
      assignedAgentId: null,
      priority: 'p2',
      milestoneId: null,
      labelIds: [],
      ...over,
    });

    it('is not exact without an index', () => {
      const lanes = buildLanes('agent', [task('t1')], ctx);
      expect(lanes.map((l) => [l.count, l.exact])).toEqual([[1, false]]);
    });

    it('counts the index, a lane only the index has (empty cells), and keeps tasksByStatus over loaded tasks', () => {
      const loaded = [task('t1', { assignedAgentId: 'a1' })];
      const index = [entry('t1', { assignedAgentId: 'a1' }), entry('t2', { assignedAgentId: 'a2' }), entry('t3', { assignedAgentId: 'a1' })];
      const lanes = buildLanes('agent', loaded, ctx, { index });
      expect(keys(lanes)).toEqual(['agent:a1', 'agent:a2']);
      expect(lanes.map((l) => [l.count, l.exact])).toEqual([[2, true], [1, true]]);
      expect(lanes[0]!.tasksByStatus.todo).toEqual(['t1']);
      expect(lanes[1]!.tasksByStatus.todo).toEqual([]);
    });

    it('counts a multi-label task once per lane and an unlabelled one under No label', () => {
      const index = [entry('t1', { labelIds: ['l1', 'l2'] }), entry('t2', { labelIds: ['l1'] }), entry('t3')];
      const lanes = buildLanes('label', [], ctx, { index });
      expect(lanes.map((l) => [l.key, l.count])).toEqual([['label:l1', 2], ['label:l2', 1], ['label:none', 1]]);
    });

    it('a loaded task overrides its stale entry, and a loaded task missing from the index still counts', () => {
      const loaded = [task('t1', { assignedAgentId: 'a2' }), task('t9', { assignedAgentId: 'a2' })];
      const index = [entry('t1', { assignedAgentId: 'a1' })];
      const lanes = buildLanes('agent', loaded, ctx, { index });
      expect(lanes.map((l) => [l.key, l.count])).toEqual([['agent:a2', 2]]);
    });

    it('titles lanes unknown to the context', () => {
      const index = [entry('t1', { assignedAgentId: 'zz', milestoneId: 'mm', labelIds: ['ll'] })];
      expect(buildLanes('agent', [], ctx, { index })[0]!.title).toBe('Unknown agent');
      expect(buildLanes('milestone', [], ctx, { index })[0]!.title).toBe('Unknown milestone');
      expect(buildLanes('label', [], ctx, { index })[0]!.title).toBe('Unknown label');
    });

    it('priority lanes count the index', () => {
      const lanes = buildLanes('priority', [], ctx, { index: [entry('t1', { priority: 'p0' }), entry('t2')] });
      expect(lanes.map((l) => l.count)).toEqual([1, 0, 1, 0]);
    });
  });

  it('isOpenMilestone: open without counts, with no tasks, or with tasks not all done', () => {
    expect(isOpenMilestone({ id: 'm', name: 'm' })).toBe(true);
    expect(isOpenMilestone({ id: 'm', name: 'm', taskCounts: { total: 0, done: 0 } })).toBe(true);
    expect(isOpenMilestone({ id: 'm', name: 'm', taskCounts: { total: 2, done: 1 } })).toBe(true);
    expect(isOpenMilestone({ id: 'm', name: 'm', taskCounts: { total: 2, done: 2 } })).toBe(false);
  });
});

describe('dropPatch', () => {
  const t = (over: Partial<LaneTask> = {}) => task('t1', over);

  it('is null without grouping and for the same cell', () => {
    expect(dropPatch('none', t(), null, 'a1', 'done')).toBeNull();
    expect(dropPatch('agent', t({ assignedAgentId: 'a1' }), 'a1', 'a1', 'todo')).toBeNull();
    expect(dropPatch('label', t(), null, null, 'todo')).toBeNull();
  });

  it('refuses archived tasks', () => {
    expect(dropPatch('priority', t({ status: 'done', archivedAt: '2026-01-01T00:00:00.000Z' }), 'p2', 'p0', 'done')).toEqual({
      refuse: ARCHIVED_REFUSAL,
    });
  });

  it('same lane, other status = status only (No label lane too)', () => {
    expect(dropPatch('agent', t({ assignedAgentId: 'a1' }), 'a1', 'a1', 'in_progress')).toEqual({
      patch: { status: 'in_progress' },
    });
    expect(dropPatch('label', t(), null, null, 'blocked')).toEqual({ patch: { status: 'blocked' } });
  });

  it('agent: sets assignedAgentId (Unassigned = null), status only when it changes', () => {
    expect(dropPatch('agent', t(), null, 'a2', 'todo')).toEqual({ patch: { assignedAgentId: 'a2' } });
    expect(dropPatch('agent', t({ assignedAgentId: 'a1' }), 'a1', 'a2', 'in_progress')).toEqual({
      patch: { status: 'in_progress', assignedAgentId: 'a2' },
    });
    expect(dropPatch('agent', t({ assignedAgentId: 'a1' }), 'a1', null, 'blocked')).toEqual({
      patch: { status: 'blocked', assignedAgentId: null },
    });
  });

  it('agent: refuses the Unassigned x In progress cell whatever the source', () => {
    const refused = { refuse: NEEDS_AGENT };
    expect(dropPatch('agent', t({ assignedAgentId: 'a1', status: 'in_progress' }), 'a1', null, 'in_progress')).toEqual(refused);
    expect(dropPatch('agent', t({ assignedAgentId: 'a1' }), 'a1', null, 'in_progress')).toEqual(refused);
    expect(dropPatch('agent', t(), null, null, 'in_progress')).toEqual(refused);
  });

  it('priority: sets priority', () => {
    expect(dropPatch('priority', t(), 'p2', 'p0', 'todo')).toEqual({ patch: { priority: 'p0' } });
    expect(dropPatch('priority', t({ status: 'done' }), 'p2', 'p3', 'todo')).toEqual({ patch: { status: 'todo', priority: 'p3' } });
    expect(dropPatch('priority', t(), 'p2', null, 'todo')).toEqual({ refuse: 'Unknown priority' });
  });

  it('milestone: sets milestoneId (No milestone = null)', () => {
    expect(dropPatch('milestone', t(), null, 'm1', 'todo')).toEqual({ patch: { milestoneId: 'm1' } });
    expect(dropPatch('milestone', t({ milestoneId: 'm1' }), 'm1', null, 'done')).toEqual({
      patch: { status: 'done', milestoneId: null },
    });
  });

  it('label: replaces the source label, adds from No label, removes into No label', () => {
    const two = t({ labels: [lbl('l1'), lbl('l2')] });
    expect(dropPatch('label', two, 'l1', 'l3', 'todo')).toEqual({ patch: { labelIds: ['l2', 'l3'] } });
    expect(dropPatch('label', two, 'l1', 'l2', 'todo')).toEqual({ patch: { labelIds: ['l2'] } });
    expect(dropPatch('label', two, 'l2', null, 'blocked')).toEqual({ patch: { status: 'blocked', labelIds: ['l1'] } });
    expect(dropPatch('label', t(), null, 'l3', 'todo')).toEqual({ patch: { labelIds: ['l3'] } });
    expect(dropPatch('label', t({ labels: [lbl('l1')] }), 'l1', null, 'todo')).toEqual({ patch: { labelIds: [] } });
  });

  it('only the target status matters (every status reachable outside the refused cell)', () => {
    for (const s of ['todo', 'in_progress', 'blocked', 'in_review', 'done'] as Status[]) {
      const r = dropPatch('milestone', t({ status: 'blocked' }), null, 'm1', s);
      expect(r).toEqual({ patch: s === 'blocked' ? { milestoneId: 'm1' } : { status: s, milestoneId: 'm1' } });
    }
  });
});
