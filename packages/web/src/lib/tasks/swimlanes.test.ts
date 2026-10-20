import type { LabelColor, Status } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  ARCHIVED_REFUSAL,
  buildLanes,
  cardId,
  cellId,
  dropPatch,
  fieldLaneValue,
  groupField,
  isOpenMilestone,
  type LaneField,
  type LaneIndexEntry,
  type LaneTask,
  laneKey,
  NEEDS_AGENT,
  parseBoardGroup,
  parseCardId,
  parseCellId,
  parseLaneKey,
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
      ['sprint', 's1'],
      ['sprint', null],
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
    expect(lanes[1]!.tasksByStatus).toEqual({
      todo: ['t5'],
      in_progress: [],
      blocked: [],
      in_review: [],
      done: ['t1', 't4'],
    });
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
      const index = [
        entry('t1', { assignedAgentId: 'a1' }),
        entry('t2', { assignedAgentId: 'a2' }),
        entry('t3', { assignedAgentId: 'a1' }),
      ];
      const lanes = buildLanes('agent', loaded, ctx, { index });
      expect(keys(lanes)).toEqual(['agent:a1', 'agent:a2']);
      expect(lanes.map((l) => [l.count, l.exact])).toEqual([
        [2, true],
        [1, true],
      ]);
      expect(lanes[0]!.tasksByStatus.todo).toEqual(['t1']);
      expect(lanes[1]!.tasksByStatus.todo).toEqual([]);
    });

    it('counts a multi-label task once per lane and an unlabelled one under No label', () => {
      const index = [entry('t1', { labelIds: ['l1', 'l2'] }), entry('t2', { labelIds: ['l1'] }), entry('t3')];
      const lanes = buildLanes('label', [], ctx, { index });
      expect(lanes.map((l) => [l.key, l.count])).toEqual([
        ['label:l1', 2],
        ['label:l2', 1],
        ['label:none', 1],
      ]);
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
    expect(
      dropPatch('priority', t({ status: 'done', archivedAt: '2026-01-01T00:00:00.000Z' }), 'p2', 'p0', 'done'),
    ).toEqual({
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
    expect(dropPatch('agent', t({ assignedAgentId: 'a1', status: 'in_progress' }), 'a1', null, 'in_progress')).toEqual(
      refused,
    );
    expect(dropPatch('agent', t({ assignedAgentId: 'a1' }), 'a1', null, 'in_progress')).toEqual(refused);
    expect(dropPatch('agent', t(), null, null, 'in_progress')).toEqual(refused);
  });

  it('priority: sets priority', () => {
    expect(dropPatch('priority', t(), 'p2', 'p0', 'todo')).toEqual({ patch: { priority: 'p0' } });
    expect(dropPatch('priority', t({ status: 'done' }), 'p2', 'p3', 'todo')).toEqual({
      patch: { status: 'todo', priority: 'p3' },
    });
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

describe('field grouping (group=field:<fieldId>)', () => {
  const sev: LaneField = {
    id: 'fSev',
    name: 'Severity',
    type: 'choice',
    required: false,
    archivedAt: null,
    options: [
      { id: 'oHi', name: 'high', color: 'red' },
      { id: 'oLo', name: 'low', color: 'green' },
    ],
  };
  const flag: LaneField = {
    id: 'fFlag',
    name: 'Flag',
    type: 'boolean',
    required: false,
    archivedAt: null,
    options: [],
  };
  const req: LaneField = { ...sev, id: 'fReq', name: 'Kind', required: true };
  const text: LaneField = { id: 'fTxt', name: 'Notes', type: 'text', required: false, archivedAt: null, options: [] };
  const gone: LaneField = { ...sev, id: 'fGone', archivedAt: '2026-01-01T00:00:00.000Z' };
  const fctx = { ...ctx, fields: [sev, flag, req, text, gone] };
  const entry = (id: string, fields?: LaneIndexEntry['fields']): LaneIndexEntry => ({
    id,
    status: 'todo',
    assignedAgentId: null,
    priority: 'p2',
    milestoneId: null,
    labelIds: [],
    ...(fields ? { fields } : {}),
  });

  it('parseBoardGroup accepts field:<id>', () => {
    expect(parseBoardGroup('field:fSev')).toBe('field:fSev');
    expect(parseBoardGroup('field:')).toBe('none');
    expect(parseBoardGroup('field:a:b')).toBe('none');
  });

  it('lane keys are field.<id>:<optionId|true|false|none>, round-trip through card and cell ids; old keys unchanged', () => {
    expect(laneKey('field:fSev', 'oHi')).toBe('field.fSev:oHi');
    expect(laneKey('field:fFlag', 'true')).toBe('field.fFlag:true');
    expect(laneKey('field:fSev', null)).toBe('field.fSev:none');
    for (const v of ['oHi', 'true', 'false', null]) {
      const key = laneKey('field:f_1-x', v);
      expect(parseLaneKey(key)).toEqual({ group: 'field:f_1-x', value: v });
      expect(parseCardId(cardId(key, 't1'))).toEqual({ laneKey: key, taskId: 't1' });
      expect(parseCellId(cellId('in_review', key))).toEqual({ status: 'in_review', laneKey: key });
    }
    expect(laneKey('label', 'l1')).toBe('label:l1');
    for (const bad of ['field.:x', 'field.a:b:c', 'field.a b:x', 'field:fSev:oHi', 'field.a:'])
      expect(parseLaneKey(bad)).toBeNull();
  });

  it('groupField / fieldLaneValue: only live choice / boolean fields; option id, true / false, else null', () => {
    expect(groupField('field:fSev', fctx.fields)).toBe(sev);
    expect(groupField('field:fTxt', fctx.fields)).toBeNull();
    expect(groupField('field:fGone', fctx.fields)).toBeNull();
    expect(groupField('field:nope', fctx.fields)).toBeNull();
    expect(groupField('label', fctx.fields)).toBeNull();
    expect(fieldLaneValue(flag, true)).toBe('true');
    expect(fieldLaneValue(flag, false)).toBe('false');
    expect(fieldLaneValue(flag, 'x')).toBeNull();
    expect(fieldLaneValue(sev, 'oHi')).toBe('oHi');
    expect(fieldLaneValue(sev, undefined)).toBeNull();
  });

  it('choice: lanes in option order with the option colour, unknown option ids, No <field> last', () => {
    const tasks = [
      task('t1', { fields: { fSev: 'oLo' } }),
      task('t2', { fields: {} }),
      task('t3', { fields: { fSev: 'oHi' }, status: 'done' }),
      task('t4', { fields: { fSev: 'oX' } }),
      task('t5'),
    ];
    const lanes = buildLanes('field:fSev', tasks, fctx);
    expect(lanes.map((l) => [l.key, l.title, l.value, l.tone, l.count])).toEqual([
      ['field.fSev:oHi', 'high', 'oHi', 'red', 1],
      ['field.fSev:oLo', 'low', 'oLo', 'green', 1],
      ['field.fSev:oX', 'Unknown option', 'oX', undefined, 1],
      ['field.fSev:none', 'No Severity', null, undefined, 2],
    ]);
    expect(lanes[0]!.tasksByStatus.done).toEqual(['t3']);
    expect(keys(buildLanes('field:fSev', [], fctx, { keepEmpty: true }))).toEqual([
      'field.fSev:oHi',
      'field.fSev:oLo',
      'field.fSev:none',
    ]);
  });

  it('boolean: Yes / No, then No <field>', () => {
    const lanes = buildLanes(
      'field:fFlag',
      [task('t1', { fields: { fFlag: false } }), task('t2', { fields: { fFlag: true } }), task('t3')],
      fctx,
    );
    expect(lanes.map((l) => [l.key, l.title])).toEqual([
      ['field.fFlag:true', 'Yes'],
      ['field.fFlag:false', 'No'],
      ['field.fFlag:none', 'No Flag'],
    ]);
  });

  it('a required field: the empty No <field> lane is not kept while dragging (not a drop target); with tasks it shows', () => {
    expect(keys(buildLanes('field:fReq', [], fctx, { keepEmpty: true }))).toEqual(['field.fReq:oHi', 'field.fReq:oLo']);
    expect(keys(buildLanes('field:fReq', [task('t1')], fctx))).toEqual(['field.fReq:none']);
  });

  it('no lanes for an unknown, archived or non-groupable field', () => {
    for (const g of ['field:nope', 'field:fGone', 'field:fTxt'] as const)
      expect(buildLanes(g, [task('t1')], fctx)).toEqual([]);
    expect(buildLanes('field:fSev', [task('t1')], ctx)).toEqual([]);
  });

  it('exact counts from the index fields; a loaded task overrides its entry; an index without fields is not used', () => {
    const loaded = [task('t1', { fields: { fSev: 'oLo' } })];
    const index = [
      entry('t1', { fSev: 'oHi' }),
      entry('t2', { fSev: 'oHi' }),
      entry('t3', {}),
      entry('t4', { fSev: 'oZ' }),
    ];
    const lanes = buildLanes('field:fSev', loaded, fctx, { index });
    expect(lanes.map((l) => [l.key, l.title, l.count, l.exact])).toEqual([
      ['field.fSev:oHi', 'high', 1, true],
      ['field.fSev:oLo', 'low', 1, true],
      ['field.fSev:oZ', 'Unknown option', 1, true],
      ['field.fSev:none', 'No Severity', 1, true],
    ]);
    const old = buildLanes('field:fSev', loaded, fctx, { index: [entry('t1'), entry('t2')] });
    expect(old.map((l) => [l.key, l.count, l.exact])).toEqual([['field.fSev:oLo', 1, false]]);
    const flags = buildLanes('field:fFlag', [], fctx, {
      index: [entry('t1', { fFlag: true }), entry('t2', { fFlag: false }), entry('t3', {})],
    });
    expect(flags.map((l) => [l.key, l.count])).toEqual([
      ['field.fFlag:true', 1],
      ['field.fFlag:false', 1],
      ['field.fFlag:none', 1],
    ]);
  });

  describe('dropPatch', () => {
    const t = (over: Partial<LaneTask> = {}) => task('t1', over);
    const f = { fields: fctx.fields };

    it('sets fieldValues (option id / true / false / null) and the status when it changes', () => {
      expect(dropPatch('field:fSev', t(), null, 'oHi', 'todo', f)).toEqual({ patch: { fieldValues: { fSev: 'oHi' } } });
      expect(dropPatch('field:fSev', t({ fields: { fSev: 'oHi' } }), 'oHi', null, 'done', f)).toEqual({
        patch: { status: 'done', fieldValues: { fSev: null } },
      });
      expect(dropPatch('field:fFlag', t(), null, 'true', 'todo', f)).toEqual({
        patch: { fieldValues: { fFlag: true } },
      });
      expect(dropPatch('field:fFlag', t(), 'true', 'false', 'todo', f)).toEqual({
        patch: { fieldValues: { fFlag: false } },
      });
      expect(dropPatch('field:fSev', t(), 'oHi', 'oHi', 'blocked', f)).toEqual({ patch: { status: 'blocked' } });
      expect(dropPatch('field:fSev', t(), 'oHi', 'oHi', 'todo', f)).toBeNull();
    });

    it('refuses the No <field> lane of a required field (from another lane), archived tasks, unknown fields and values', () => {
      expect(dropPatch('field:fReq', t(), 'oHi', null, 'todo', f)).toEqual({ refuse: 'Kind is required' });
      expect(dropPatch('field:fReq', t(), 'oHi', null, 'done', f)).toEqual({ refuse: 'Kind is required' });
      expect(dropPatch('field:fReq', t(), null, null, 'done', f)).toEqual({ patch: { status: 'done' } });
      expect(dropPatch('field:fReq', t(), null, 'oLo', 'todo', f)).toEqual({ patch: { fieldValues: { fReq: 'oLo' } } });
      expect(dropPatch('field:fSev', t({ archivedAt: '2026-01-01T00:00:00.000Z' }), null, 'oHi', 'todo', f)).toEqual({
        refuse: ARCHIVED_REFUSAL,
      });
      expect(dropPatch('field:fGone', t(), null, 'oHi', 'todo', f)).toEqual({ refuse: 'Unknown field' });
      expect(dropPatch('field:fSev', t(), null, 'oHi', 'todo')).toEqual({ refuse: 'Unknown field' });
      expect(dropPatch('field:fSev', t(), null, 'oX', 'todo', f)).toEqual({ refuse: 'Unknown option' });
      expect(dropPatch('field:fFlag', t(), null, 'maybe', 'todo', f)).toEqual({ refuse: 'Unknown value' });
    });
  });
});

describe('sprint grouping (group=sprint)', () => {
  const sprints = [
    { id: 'sc', name: 'S0', state: 'completed' as const, startDate: '2026-08-01' },
    { id: 'sp2', name: 'S3', state: 'planned' as const, startDate: '2026-11-01' },
    { id: 'sa', name: 'S1', state: 'active' as const, startDate: '2026-09-01' },
    { id: 'sp1', name: 'S2', state: 'planned' as const, startDate: '2026-10-01' },
  ];
  const sctx = { sprints };
  const entry = (id: string, sprintId?: string | null): LaneIndexEntry => ({
    id,
    status: 'todo',
    assignedAgentId: null,
    priority: 'p2',
    milestoneId: null,
    labelIds: [],
    ...(sprintId === undefined ? {} : { sprintId }),
  });

  it('lane keys round-trip', () => {
    expect(laneKey('sprint', 's1')).toBe('sprint:s1');
    expect(laneKey('sprint', null)).toBe('sprint:none');
    expect(parseLaneKey('sprint:none')).toEqual({ group: 'sprint', value: null });
    expect(parseBoardGroup('sprint')).toBe('sprint');
  });

  it('keepEmpty: active, planned by start date, Backlog; completed lanes only with tasks', () => {
    const lanes = buildLanes('sprint', [], sctx, { keepEmpty: true });
    expect(lanes.map((l) => [l.key, l.title])).toEqual([
      ['sprint:sa', 'S1 (active)'],
      ['sprint:sp1', 'S2'],
      ['sprint:sp2', 'S3'],
      ['sprint:none', 'Backlog'],
    ]);
    expect(buildLanes('sprint', [], sctx)).toEqual([]);
  });

  it('shows completed sprints with tasks after the planned ones, unknown sprints, Backlog last', () => {
    const tasks = [
      task('t1', { sprintId: 'sc' }),
      task('t2', { sprintId: 'sp1' }),
      task('t3', { sprintId: 'zz' }),
      task('t4'),
      task('t5', { sprintId: null }),
    ];
    const lanes = buildLanes('sprint', tasks, sctx);
    expect(lanes.map((l) => [l.key, l.title, l.count])).toEqual([
      ['sprint:sp1', 'S2', 1],
      ['sprint:sc', 'S0 (completed)', 1],
      ['sprint:zz', 'Unknown sprint', 1],
      ['sprint:none', 'Backlog', 2],
    ]);
  });

  it('exact counts from the index sprintId; an index without sprintId is ignored', () => {
    const index = [entry('t1', 'sa'), entry('t2', 'sa'), entry('t3', null), entry('t4', 'sc')];
    const lanes = buildLanes('sprint', [task('t1', { sprintId: 'sa' })], sctx, { index });
    expect(lanes.map((l) => [l.key, l.count, l.exact])).toEqual([
      ['sprint:sa', 2, true],
      ['sprint:sc', 1, true],
      ['sprint:none', 1, true],
    ]);
    const old = buildLanes('sprint', [task('t1', { sprintId: 'sa' })], sctx, { index: [entry('t1'), entry('t2')] });
    expect(old.map((l) => [l.key, l.count, l.exact])).toEqual([['sprint:sa', 1, false]]);
  });

  describe('dropPatch', () => {
    const t = (over: Partial<LaneTask> = {}) => task('t1', over);
    it('sets sprintId (Backlog = null) and the status when it changes', () => {
      expect(dropPatch('sprint', t(), null, 'sa', 'todo', sctx)).toEqual({ patch: { sprintId: 'sa' } });
      expect(dropPatch('sprint', t({ sprintId: 'sa' }), 'sa', null, 'done', sctx)).toEqual({
        patch: { status: 'done', sprintId: null },
      });
      expect(dropPatch('sprint', t({ sprintId: 'sa' }), 'sa', 'sp1', 'todo', sctx)).toEqual({
        patch: { sprintId: 'sp1' },
      });
    });
    it('refuses a drop into a completed or unknown sprint', () => {
      expect(dropPatch('sprint', t(), null, 'sc', 'todo', sctx)).toEqual({ refuse: 'Sprint S0 is completed' });
      expect(dropPatch('sprint', t(), null, 'zz', 'todo', sctx)).toEqual({ refuse: 'Unknown sprint' });
      expect(dropPatch('sprint', t(), null, 'sa', 'todo', {})).toEqual({ refuse: 'Unknown sprint' });
    });
    it('keeps a status-only move inside a completed-sprint lane', () => {
      expect(dropPatch('sprint', t({ sprintId: 'sc' }), 'sc', 'sc', 'done', sctx)).toEqual({
        patch: { status: 'done' },
      });
    });
    it('moves out of a completed sprint', () => {
      expect(dropPatch('sprint', t({ sprintId: 'sc' }), 'sc', null, 'todo', sctx)).toEqual({
        patch: { sprintId: null },
      });
    });
  });
});
