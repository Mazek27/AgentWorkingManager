import {
  type Effort,
  METRICS_UI_AGENT_NAME,
  type ServerEvent,
  TIMELINE_MAX_ROWS,
  TIMELINE_SESSION_SEGMENTS_MAX,
  TimelineSchema,
} from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import {
  buildTimeline,
  type TimelineAgent,
  type TimelineOptions,
  type TimelineQuestion,
  type TimelineRow,
} from './timeline.js';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const at = (min: number) => iso(T0 + min * MIN);

const A = { agentId: 'a1', agentName: 'alice' };
const B = { agentId: 'b1', agentName: 'bob' };
const UI = { agentId: null, agentName: null };
type Who = typeof A | typeof UI;

const row = (min: number, type: TimelineRow['type'], who: Who, extra: Partial<TimelineRow> = {}): TimelineRow => ({
  type,
  taskId: null,
  subtaskId: null,
  payload: {},
  createdAt: at(min),
  ...who,
  ...extra,
});
const agent = (id: string, name: string, lastSeenMin: number, staleAt: string | null = null): TimelineAgent => ({
  id,
  name,
  lastSeenAt: at(lastSeenMin),
  staleAt,
});
/** Window 00:00-02:00, now 02:00 (unless overridden), gap 10 min. */
const opts = (over: Partial<TimelineOptions> = {}): TimelineOptions => ({
  projectId: 'p1',
  from: at(0),
  to: at(120),
  now: T0 + 120 * MIN,
  gapMs: 10 * MIN,
  truncated: false,
  ...over,
});
const build = (rows: TimelineRow[], agents: TimelineAgent[] = [], over: Partial<TimelineOptions> = {}) => {
  const t = buildTimeline(rows, agents, opts(over));
  TimelineSchema.parse(t);
  return t;
};

describe('buildTimeline', () => {
  it('groups events within gap into one session', () => {
    const t = build(
      [row(0, 'note.added', A), row(2, 'note.added', A), row(4, 'note.added', A)],
      [agent('a1', 'alice', 4)],
    );
    expect(t.lanes).toHaveLength(1);
    expect(t.lanes[0]).toMatchObject({ name: 'alice', eventCount: 3, live: false });
    expect(t.lanes[0]!.sessions).toEqual([
      {
        start: at(0),
        end: at(4),
        open: false,
        eventCount: 3,
        taskIds: [],
        segments: [{ taskId: null, start: at(0), end: at(4), eventCount: 3 }],
        effort: null,
      },
    ]);
  });

  it('splits sessions on gap > gapMs; single event gives a zero-length session', () => {
    const t = build([row(0, 'note.added', A), row(15, 'note.added', A), row(16, 'note.added', A)]);
    expect(t.lanes[0]!.sessions.map((s) => [s.start, s.end])).toEqual([
      [at(0), at(0)],
      [at(15), at(16)],
    ]);
  });

  it('separate lane per agent and one for UI, ordered last', () => {
    const t = build(
      [
        row(0, 'task.created', UI, { taskId: 't1' }),
        row(50, 'note.added', UI),
        row(1, 'note.added', A),
        row(30, 'note.added', B),
      ],
      [agent('a1', 'alice', 1), agent('b1', 'bob', 30)],
    );
    expect(t.lanes.map((l) => [l.agentId, l.name])).toEqual([
      ['b1', 'bob'],
      ['a1', 'alice'],
      [null, METRICS_UI_AGENT_NAME],
    ]);
    expect(t.lanes[2]).toMatchObject({ live: false, lastSeenAt: null });
  });

  it('open session extends to now for a live agent; not when idle or when the window ends before now', () => {
    const rows = [row(110, 'note.added', A), row(115, 'note.added', A)];
    const live = build(rows, [agent('a1', 'alice', 119)]);
    expect(live.lanes[0]).toMatchObject({ live: true });
    expect(live.lanes[0]!.sessions[0]).toMatchObject({ open: true, start: at(110), end: at(120) });

    const idle = build(rows, [agent('a1', 'alice', 115)]);
    expect(idle.lanes[0]!.sessions[0]).toMatchObject({ open: false, end: at(115) });

    const past = build(rows, [agent('a1', 'alice', 119)], { to: at(118), now: T0 + 120 * MIN });
    expect(past.lanes[0]!.sessions[0]).toMatchObject({ open: false, end: at(118) });

    // Live but silent for longer than the gap: the old bar stays closed.
    const quiet = build([row(60, 'note.added', A)], [agent('a1', 'alice', 119)]);
    expect(quiet.lanes[0]!.sessions[0]).toMatchObject({ open: false, end: at(60) });
  });

  it('lanes with an open session come first', () => {
    const t = build(
      [row(112, 'note.added', A), row(115, 'note.added', B)],
      [agent('a1', 'alice', 119), agent('b1', 'bob', 115)],
    );
    expect(t.lanes.map((l) => l.name)).toEqual(['alice', 'bob']);
  });

  it('includes a silent agent seen in the window as an empty lane; omits agents seen before it', () => {
    const t = build([], [agent('a1', 'alice', 119), agent('b1', 'bob', -10)]);
    expect(t.lanes).toEqual([
      {
        agentId: 'a1',
        name: 'alice',
        live: true,
        lastSeenAt: at(119),
        staleAt: null,
        eventCount: 0,
        sessions: [],
        markers: [],
        waiting: [],
        waitingOnHuman: false,
      },
    ]);
  });

  it('markers for task done/blocked/in_review, subtask blocked and questions only', () => {
    const t = build([
      row(1, 'task.status_changed', A, { taskId: 't1', payload: { from: 'todo', to: 'in_progress' } }),
      row(2, 'task.status_changed', A, { taskId: 't1', payload: { from: 'in_progress', to: 'blocked' } }),
      row(3, 'subtask.status_changed', A, { taskId: 't1', subtaskId: 's1', payload: { from: 'todo', to: 'blocked' } }),
      row(4, 'subtask.status_changed', A, { taskId: 't1', subtaskId: 's2', payload: { from: 'todo', to: 'done' } }),
      row(5, 'question.asked', A, { taskId: 't1', payload: {} }),
      row(6, 'task.status_changed', A, { taskId: 't1', payload: { from: 'blocked', to: 'done' } }),
      row(7, 'task.status_changed', A, { taskId: 't2', payload: { from: 'in_progress', to: 'in_review' } }),
    ]);
    expect(t.lanes[0]!.markers).toEqual([
      { at: at(2), kind: 'blocked', taskId: 't1', subtaskId: null },
      { at: at(3), kind: 'blocked', taskId: 't1', subtaskId: 's1' },
      { at: at(5), kind: 'question', taskId: 't1', subtaskId: null },
      { at: at(6), kind: 'done', taskId: 't1', subtaskId: null },
      { at: at(7), kind: 'in_review', taskId: 't2', subtaskId: null },
    ]);
  });

  it('taskIds distinct, recent-first, capped at 10', () => {
    const rows = Array.from({ length: 12 }, (_, i) => row(i, 'note.added', A, { taskId: `t${i}` }));
    rows.push(row(12, 'note.added', A, { taskId: 't0' }));
    const ids = build(rows).lanes[0]!.sessions[0]!.taskIds;
    expect(ids).toEqual(['t0', 't11', 't10', 't9', 't8', 't7', 't6', 't5', 't4', 't3']);
  });

  it('falls back to agent_name when the agent row is missing', () => {
    const t = build([row(0, 'note.added', A)]);
    expect(t.lanes[0]).toMatchObject({ agentId: 'a1', name: 'alice', lastSeenAt: null, live: false });
  });

  it('server-written rows never count as agent activity', () => {
    const t = build(
      [
        row(0, 'note.added', A),
        row(20, 'agent.stale', A, { payload: { lastSeenAt: at(5) } }),
        row(20, 'task.orphaned', A, { taskId: 't1' }),
        row(30, 'task.archived', UI, { taskId: 't1', payload: { auto: true, olderThanDays: 7 } }),
      ],
      [agent('a1', 'alice', 5, at(20))],
    );
    expect(t.lanes).toHaveLength(1);
    expect(t.lanes[0]).toMatchObject({ eventCount: 1, staleAt: at(20) });
    expect(t.lanes[0]!.sessions.map((s) => [s.start, s.end])).toEqual([[at(0), at(5)]]);
  });

  describe('segments', () => {
    const segs = (t: ReturnType<typeof build>, i = 0) =>
      t.lanes[0]!.sessions[i]!.segments!.map((s) => [s.taskId, s.start, s.end, s.eventCount]);

    it('tile the session per task; task-less rows join the current segment, leading ones the first task segment', () => {
      const t = build([
        row(0, 'note.added', A),
        row(1, 'note.added', A, { taskId: 't1' }),
        row(2, 'note.added', A),
        row(3, 'note.added', A, { taskId: 't1' }),
        row(5, 'note.added', A, { taskId: 't2' }),
        row(6, 'note.added', A),
        row(8, 'note.added', A, { taskId: 't1' }),
      ]);
      expect(segs(t)).toEqual([
        ['t1', at(0), at(5), 4],
        ['t2', at(5), at(8), 2],
        ['t1', at(8), at(8), 1],
      ]);
    });

    it('the last segment runs to the extended end of an open session', () => {
      const t = build(
        [row(110, 'note.added', A, { taskId: 't1' }), row(115, 'note.added', A, { taskId: 't2' })],
        [agent('a1', 'alice', 119)],
      );
      expect(segs(t)).toEqual([
        ['t1', at(110), at(115), 1],
        ['t2', at(115), at(120), 1],
      ]);
    });

    it('are clipped to the window like the session', () => {
      const rows = [
        row(-5, 'note.added', A, { taskId: 't1' }),
        row(-2, 'note.added', A, { taskId: 't2' }),
        row(3, 'note.added', A, { taskId: 't3' }),
      ];
      const t = build(rows, [], { to: at(2) });
      // The session -5..3 is clipped to 0..2: t2 is in effect at 0, t3 starts after the window.
      expect(t.lanes[0]!.sessions[0]).toMatchObject({ start: at(0), end: at(2) });
      expect(segs(t)).toEqual([['t2', at(0), at(2), 1]]);
    });

    it('fold the oldest ones into one leading task-less segment over TIMELINE_SESSION_SEGMENTS_MAX', () => {
      const n = TIMELINE_SESSION_SEGMENTS_MAX + 5;
      const rows = Array.from({ length: n }, (_, i) => row(i, 'note.added', A, { taskId: `t${i}` }));
      const list = build(rows, [], { gapMs: 10 * MIN }).lanes[0]!.sessions[0]!.segments!;
      expect(list).toHaveLength(TIMELINE_SESSION_SEGMENTS_MAX);
      expect(list[0]).toEqual({ taskId: null, start: at(0), end: at(6), eventCount: 6 });
      expect(list[1]).toMatchObject({ taskId: 't6', start: at(6) });
      expect(list.at(-1)).toEqual({ taskId: `t${n - 1}`, start: at(n - 1), end: at(n - 1), eventCount: 1 });
    });
  });

  describe('effort', () => {
    const effort = (min: number, over: Partial<Effort> = {}): Effort => ({
      seconds: 60,
      measuredAt: at(min),
      agentId: 'a1',
      ...over,
    });

    it('sums the efforts measured in a session (and within the gap after it), tokens over those that have them', () => {
      const rows = [row(0, 'note.added', A), row(5, 'note.added', A), row(40, 'note.added', A)];
      const t = buildTimeline(rows, [], opts(), {
        efforts: [
          effort(1, { inputTokens: 100, outputTokens: 10, cacheReadTokens: 1000, model: 'opus' }),
          effort(5, { outputTokens: 30, model: 'sonnet' }),
          effort(14, { seconds: 30, outputTokens: 15, model: 'opus' }), // within the gap after 5
          effort(16), // after end + gap: in no session
          effort(40, { agentId: 'b1' }), // other agent
        ],
      });
      TimelineSchema.parse(t);
      const [first, second] = t.lanes[0]!.sessions;
      expect(first!.effort).toEqual({
        steps: 3,
        seconds: 150,
        inputTokens: 100,
        outputTokens: 55,
        cacheReadTokens: 1000,
        model: 'sonnet',
      });
      expect(second!.effort).toBeNull();
    });

    it('goes to the later session when the gap after one overlaps the next one, model null when none is named', () => {
      // agent.registered starts a new session within the gap.
      const rows = [row(0, 'note.added', A), row(3, 'agent.registered', A), row(4, 'note.added', A)];
      const t = buildTimeline(rows, [], opts(), { efforts: [effort(5, { outputTokens: 7 })] });
      expect(t.lanes[0]!.sessions.map((s) => s.effort)).toEqual([
        null,
        { steps: 1, seconds: 60, inputTokens: 0, outputTokens: 7, cacheReadTokens: 0, model: null },
      ]);
    });
  });

  describe('waiting on human', () => {
    const q = (id: string, over: Partial<TimelineQuestion>): TimelineQuestion => ({
      id,
      taskId: 't1',
      subtaskId: null,
      askedByAgentId: 'a1',
      status: 'open',
      createdAt: at(10),
      answeredAt: null,
      updatedAt: at(10),
      ...over,
    });

    it('spans from asked to answered / cancelled / open, clipped to the window; flag = open question now', () => {
      const t = buildTimeline([row(0, 'note.added', A)], [], opts(), {
        questions: [
          q('q3', { createdAt: at(100) }),
          q('q1', { createdAt: at(-30), status: 'answered', answeredAt: at(20), updatedAt: at(20), subtaskId: 's1' }),
          q('q2', { createdAt: at(30), status: 'cancelled', updatedAt: at(40) }),
          q('q0', { createdAt: at(-30), status: 'answered', answeredAt: at(-5), updatedAt: at(-5) }), // before the window
          q('qu', { askedByAgentId: null, createdAt: at(50) }), // asked from the UI
        ],
      });
      TimelineSchema.parse(t);
      expect(t.lanes).toHaveLength(1);
      expect(t.lanes[0]!.waiting).toEqual([
        { questionId: 'q1', taskId: 't1', subtaskId: 's1', start: at(0), end: at(20) },
        { questionId: 'q2', taskId: 't1', subtaskId: null, start: at(30), end: at(40) },
        { questionId: 'q3', taskId: 't1', subtaskId: null, start: at(100), end: null },
      ]);
      expect(t.lanes[0]!.waitingOnHuman).toBe(true);
    });

    it('an open question in a window ending before now ends at the window end; no open question = not waiting', () => {
      const t = buildTimeline([], [], opts({ to: at(60) }), {
        questions: [
          q('q1', { createdAt: at(50) }),
          q('q2', { askedByAgentId: 'b1', status: 'answered', answeredAt: at(20), updatedAt: at(20) }),
        ],
      });
      TimelineSchema.parse(t);
      // Lanes for agents that only waited in the window (no activity, never seen).
      const byId = new Map(t.lanes.map((l) => [l.agentId, l]));
      expect(byId.get('a1')).toMatchObject({
        name: 'a1',
        waitingOnHuman: true,
        waiting: [{ questionId: 'q1', start: at(50), end: at(60) }],
      });
      expect(byId.get('b1')).toMatchObject({
        waitingOnHuman: false,
        waiting: [{ questionId: 'q2', start: at(10), end: at(20) }],
      });
    });

    it('an open question created after the window sets the flag without a span or a lane of its own', () => {
      const t = buildTimeline([row(0, 'note.added', A)], [], opts({ to: at(60) }), {
        questions: [q('q1', { createdAt: at(90) })],
      });
      expect(t.lanes).toHaveLength(1);
      expect(t.lanes[0]).toMatchObject({ waiting: [], waitingOnHuman: true });
    });
  });

  it('clips a lastSeenAt extension at the window end and passes truncated through', () => {
    const t = build([row(55, 'note.added', A)], [agent('a1', 'alice', 65)], { to: at(60), truncated: true });
    expect(t.truncated).toBe(true);
    expect(t.lanes[0]!.sessions[0]).toMatchObject({ start: at(55), end: at(60) });
  });
});

describe('timeline service', () => {
  let svc: Services;
  let sqlite: ReturnType<typeof openDb>['sqlite'];
  let events: ServerEvent[];

  beforeEach(() => {
    const opened = openDb(':memory:');
    sqlite = opened.sqlite;
    const bus = new EventBus();
    events = [];
    bus.subscribe((e) => events.push(e));
    svc = createServices(opened.db, bus);
  });
  afterEach(() => sqlite.close());

  const window = (nowMs = Date.now()) => ({ from: iso(nowMs - 24 * 60 * MIN), to: iso(nowMs), gapMs: 30 * MIN });

  it('unknown project throws NotFoundError', () => {
    expect(() => svc.timeline.get('nope', window())).toThrow(NotFoundError);
  });

  it('builds lanes from real rows', () => {
    const { agent: a, project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const t = svc.tasks.create({ projectId: project.id, title: 'T' }, { agentId: a.id });
    svc.tasks.update(t.id, { status: 'blocked' }, { agentId: a.id });
    const tl = svc.timeline.get(project.id, window(Date.now() + 1000));
    TimelineSchema.parse(tl);
    // alice's lane first (open session); the project.created row of the register call is the UI lane's.
    expect(tl.lanes[0]).toMatchObject({ agentId: a.id, name: 'alice', live: true, eventCount: 3 });
    expect(tl.lanes[0]!.sessions[0]).toMatchObject({ open: true, taskIds: [t.id] });
    expect(tl.lanes[0]!.markers.map((m) => m.kind)).toEqual(['blocked']);
    expect(tl.lanes.slice(1).map((l) => l.agentId)).toEqual([null]);
  });

  it('loads measured efforts of live subtasks and agent-asked questions of live tasks', () => {
    const { agent: a, project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['Plan', 'Trashed'] }, { agentId: a.id });
    const [plan, trashed] = t.subtasks;
    svc.subtasks.update(plan!.id, { effort: { seconds: 40, outputTokens: 40, model: 'opus' } }, { agentId: a.id });
    svc.subtasks.update(trashed!.id, { effort: { seconds: 999 } }, { agentId: a.id });
    svc.subtasks.delete(trashed!.id);
    const answered = svc.questions.ask(t.id, { question: 'A or B?' }, { agentId: a.id });
    svc.questions.answer(answered.id, { answer: 'A' });
    const open = svc.questions.ask(t.id, { question: 'C?', subtaskId: plan!.id }, { agentId: a.id });
    svc.questions.ask(t.id, { question: 'From the UI' });
    const gone = svc.tasks.create({ projectId: project.id, title: 'Gone' }, { agentId: a.id });
    svc.questions.ask(gone.id, { question: 'Trashed task?' }, { agentId: a.id });
    svc.tasks.delete(gone.id);

    const tl = svc.timeline.get(project.id, window(Date.now() + 1000));
    TimelineSchema.parse(tl);
    const lane = tl.lanes.find((l) => l.agentId === a.id)!;
    expect(lane.sessions[0]!.effort).toEqual({
      steps: 1,
      seconds: 40,
      inputTokens: 0,
      outputTokens: 40,
      cacheReadTokens: 0,
      model: 'opus',
    });
    expect(lane.sessions[0]!.segments!.map((s) => s.taskId)).toEqual([t.id, gone.id]);
    expect(lane.waiting!.map((w) => [w.questionId, w.subtaskId, w.end === null])).toEqual([
      [answered.id, null, false],
      [open.id, plan!.id, true],
    ]);
    expect(lane.waitingOnHuman).toBe(true);
  });

  it('truncates to the newest TIMELINE_MAX_ROWS rows', () => {
    const project = svc.projects.create({ name: 'big' });
    const insert = sqlite.prepare(
      'INSERT INTO activity (id, project_id, agent_id, agent_name, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const base = Date.now() - 60 * MIN;
    const n = TIMELINE_MAX_ROWS + 5;
    sqlite.transaction(() => {
      for (let i = 0; i < n; i++)
        insert.run(`r${i}`, project.id, 'a1', 'alice', 'note.added', '{}', iso(base + i * 100));
    })();
    const tl = svc.timeline.get(project.id, window());
    expect(tl.truncated).toBe(true);
    // The newest row is the project.created row (UI lane), so alice keeps TIMELINE_MAX_ROWS - 1 of hers.
    expect(tl.lanes.reduce((sum, l) => sum + l.eventCount, 0)).toBe(TIMELINE_MAX_ROWS);
    const lane = tl.lanes.find((l) => l.agentId === 'a1')!;
    expect(lane.sessions[0]!.start).toBe(iso(base + 6 * 100));

    const small = svc.timeline.get(project.id, { ...window(), from: iso(base + (n - 10) * 100) });
    expect(small.truncated).toBe(false);
    expect(small.lanes.find((l) => l.agentId === 'a1')!.eventCount).toBe(10);
  });

  it('does not write activity or emit events', () => {
    const { project } = svc.agents.register({ name: 'alice', project: 'demo' });
    svc.tasks.create({ projectId: project.id, title: 'T' });
    const count = () => (sqlite.prepare('select count(*) as n from activity').get() as { n: number }).n;
    const before = count();
    events.length = 0;
    svc.timeline.get(project.id, window());
    expect(count()).toBe(before);
    expect(events).toEqual([]);
  });
});
