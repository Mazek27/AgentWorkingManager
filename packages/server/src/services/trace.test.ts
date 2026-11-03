import { DEFAULT_MODEL_PRICES, type Effort, TaskTraceSchema } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import { buildTrace, sumEfforts, type TraceStatusRow } from './trace.js';

const eff = (over: Partial<Effort> = {}): Effort => ({
  seconds: 60,
  measuredAt: '2026-01-01T00:10:00.000Z',
  agentId: null,
  ...over,
});
const row = (subtaskId: string | null, to: string, at: string, agentName: string | null = 'main', taskId = 't1') =>
  ({ subtaskId, taskId, to, agentName, createdAt: `2026-01-01T${at}.000Z` }) satisfies TraceStatusRow;
const NOW = '2026-01-01T01:00:00.000Z';
const base = { agentNames: new Map<string, string>(), prices: DEFAULT_MODEL_PRICES, now: NOW };

describe('sumEfforts', () => {
  it('sums, picks the dominant model and prices only priced entries', () => {
    const r = sumEfforts(
      [
        eff({ seconds: 10, outputTokens: 1_000_000, model: 'claude-opus-4-5' }),
        eff({ seconds: 5, inputTokens: 4, outputTokens: 2, model: 'unknown-model' }),
      ],
      DEFAULT_MODEL_PRICES,
    );
    expect(r).toMatchObject({ seconds: 15, inputTokens: 4, outputTokens: 1_000_002, model: 'claude-opus-4-5' });
    expect(r?.costUsd).toBeGreaterThan(0);
  });
  it('is null without efforts and costUsd null without a price', () => {
    expect(sumEfforts([], DEFAULT_MODEL_PRICES)).toBeNull();
    expect(sumEfforts([eff()], DEFAULT_MODEL_PRICES)?.costUsd).toBeNull();
  });
});

describe('buildTrace', () => {
  it('spans from the first in_progress to the last terminal change; open steps have no end; untimed steps are left out', () => {
    const t = buildTrace('t1', {
      ...base,
      steps: [
        { id: 'a', title: 'A', status: 'done', effort: eff({ model: 'claude-sonnet-4-5', outputTokens: 10 }) },
        { id: 'b', title: 'B', status: 'in_progress', effort: null },
        { id: 'c', title: 'C', status: 'todo', effort: null },
        { id: 'd', title: 'D', status: 'todo', effort: null },
      ],
      children: [],
      rows: [
        row('a', 'in_progress', '00:00:00'),
        row('a', 'blocked', '00:05:00'),
        row('a', 'in_progress', '00:06:00'),
        row('a', 'done', '00:10:00'),
        row('b', 'in_progress', '00:11:00'),
        row('d', 'in_progress', '00:12:00'),
        row('d', 'todo', '00:13:00'),
      ],
    });
    expect(t.nodes.map((n) => [n.id, n.start.slice(11, 19), n.end?.slice(11, 19) ?? null])).toEqual([
      ['a', '00:00:00', '00:10:00'],
      ['b', '00:11:00', null],
      ['d', '00:12:00', '00:13:00'],
    ]);
    expect(t.nodes[0]?.effort).toMatchObject({ model: 'claude-sonnet-4-5', outputTokens: 10 });
    TaskTraceSchema.parse(t);
  });

  it('nests subagent steps under the open parent step, flat when the parent is unknown', () => {
    const t = buildTrace('t1', {
      ...base,
      steps: [
        { id: 'p', title: 'Parent', status: 'done', effort: null },
        { id: 's1', title: 'Sub', status: 'done', effort: null },
        { id: 'o', title: 'Orphan sub', status: 'done', effort: null },
      ],
      children: [],
      rows: [
        row('p', 'in_progress', '00:00:00', 'main'),
        row('s1', 'in_progress', '00:01:00', 'main/sub-1'),
        row('s1', 'done', '00:02:00', 'main/sub-1'),
        row('p', 'done', '00:10:00', 'main'),
        row('o', 'in_progress', '00:20:00', 'other/sub-9'),
        row('o', 'done', '00:21:00', 'other/sub-9'),
      ],
    });
    expect(t.nodes.map((n) => n.id)).toEqual(['p', 'o']);
    expect(t.nodes[0]?.children.map((n) => n.id)).toEqual(['s1']);
  });

  it('adds child tasks with their own span and summed effort', () => {
    const t = buildTrace('t1', {
      ...base,
      steps: [],
      children: [
        { id: 'c1', key: 'AWM-2', title: 'Child', status: 'done', efforts: [eff({ seconds: 7 }), eff({ seconds: 3 })] },
      ],
      rows: [row(null, 'in_progress', '00:00:00', 'a', 'c1'), row(null, 'done', '00:30:00', 'a', 'c1')],
    });
    expect(t.nodes).toHaveLength(1);
    expect(t.nodes[0]).toMatchObject({ kind: 'task', taskKey: 'AWM-2', end: '2026-01-01T00:30:00.000Z' });
    expect(t.nodes[0]?.effort?.seconds).toBe(10);
  });
});

describe('trace service', () => {
  let svc: Services;
  let sqlite: ReturnType<typeof openDb>['sqlite'];
  beforeEach(() => {
    const opened = openDb(':memory:');
    sqlite = opened.sqlite;
    svc = createServices(opened.db, new EventBus());
  });
  afterEach(() => sqlite.close());

  it('unknown task throws NotFoundError', () => {
    expect(() => svc.trace.get('nope')).toThrow(NotFoundError);
  });

  it('builds steps from real status rows with effort and child tasks', () => {
    const { agent: a, project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const epic = svc.tasks.create(
      { projectId: project.id, title: 'Epic', subtasks: ['One', 'Two'] },
      { agentId: a.id },
    );
    const child = svc.tasks.create({ projectId: project.id, title: 'Kid', parentId: epic.id }, { agentId: a.id });
    const [one, two] = epic.subtasks;
    svc.subtasks.update(one!.id, { status: 'in_progress' }, { agentId: a.id });
    svc.subtasks.update(
      one!.id,
      { status: 'done', effort: { seconds: 30, inputTokens: 100, outputTokens: 50, model: 'claude-opus-4-5' } },
      { agentId: a.id },
    );
    svc.subtasks.update(two!.id, { status: 'in_progress' }, { agentId: a.id });
    svc.tasks.update(child.id, { status: 'in_progress' }, { agentId: a.id });

    const trace = svc.trace.get(epic.id);
    TaskTraceSchema.parse(trace);
    expect(trace.nodes.map((n) => [n.kind, n.title, n.status, n.end === null])).toEqual(
      expect.arrayContaining([
        ['step', 'One', 'done', false],
        ['step', 'Two', 'in_progress', true],
        ['task', 'Kid', 'in_progress', true],
      ]),
    );
    const stepOne = trace.nodes.find((n) => n.title === 'One');
    expect(stepOne?.agentName).toBe('alice');
    expect(stepOne?.effort).toMatchObject({
      seconds: 30,
      inputTokens: 100,
      outputTokens: 50,
      model: 'claude-opus-4-5',
    });
    expect(stepOne?.effort?.costUsd).toBeGreaterThan(0);
    expect(svc.trace.get(child.id).nodes).toEqual([]);
  });
});
