import { describe, expect, it } from 'vitest';
import * as M from '../hooks/monitor/lib/model.ts';
import * as V from '../hooks/monitor/lib/view.ts';

const NOW = 1_000_000;
const MIN = 60_000;

const task = {
  id: 'T1',
  taskKey: 'AWM-57',
  title: 'Acceptance criteria checklist',
  status: 'in_progress',
  priority: 'p1',
  subtaskCounts: { done: 6, todo: 2 },
  subtasks: [],
  openQuestions: 1,
  assignedAgent: { name: 'a', staleAt: new Date(NOW + 11 * MIN).toISOString() },
};
const board = (over = {}) => ({ fetchedAt: NOW, ok: true, task, inboxUnread: 3, ...over });

const session = (over = {}) => ({
  ...M.emptySession(),
  model: 'claude-opus-5-5',
  turnsDone: 13,
  turnId: 't14',
  turnStartedAt: NOW - 42_000,
  contextPercent: 38.2,
  costUsd: 1.836,
  totals: { input: 2_000, output: 9_000, cacheRead: 200_000, cacheWrite: 10_000 },
  tools: [
    { id: '1', tool: 'Bash', startedAt: NOW - 5000, doneAt: NOW - 3800, isError: false },
    { id: '2', tool: 'Read', startedAt: NOW - 3000, doneAt: NOW - 2900, isError: false },
    { id: '3', tool: 'Edit', startedAt: NOW - 2000, doneAt: NOW - 1900, isError: true },
    { id: '4', tool: 'Bash', startedAt: NOW - 1000 },
  ],
  ...over,
});

const agent = (id, status, over = {}) => ({
  id,
  type: 'awm:implementer',
  description: `work ${id}`,
  status,
  startedAt: NOW - 3 * MIN,
  ...(status === 'completed' || status === 'failed' ? { endedAt: NOW - MIN } : {}),
  ...over,
});
const agents = {
  a1: agent('a1', 'running', { subtaskTitle: 'board.ts' }),
  a2: agent('a2', 'idle', { type: 'awm:reviewer' }),
  a3: agent('a3', 'completed', { type: 'Explore' }),
  a4: agent('a4', 'failed'),
};

const texts = (rows) => rows.map((r) => r.text);
const widthOf = (s) => Array.from(s).length;

describe('leftRight', () => {
  it('pads between, cuts the left side first', () => {
    expect(V.leftRight('ab', 'xy', 8)).toBe('ab    xy');
    expect(V.leftRight('a long title here', 'p1', 14)).toBe('a long tit… p1');
    expect(V.leftRight('abc', '', 2)).toBe('a…');
  });
});

describe('task rows', () => {
  it('head with status + priority, progress line', () => {
    const rows = V.taskRows(board(), NOW, 80);
    expect(rows).toHaveLength(2);
    expect(rows[0].text.startsWith('Task  AWM-57 Acceptance criteria checklist')).toBe(true);
    expect(rows[0].text.endsWith('in_progress p1')).toBe(true);
    expect(widthOf(rows[0].text)).toBe(80);
    expect(rows[1].text).toBe('      ████████░░ 6/8 subtasks · ?1 question · stale in 11 min · inbox 3');
    expect(rows[1].tone).toBe('normal');
  });
  it('uses subtaskCounts.total from the board and does not double count it', () => {
    const t = { ...task, subtaskCounts: { total: 8, todo: 1, in_progress: 1, done: 6, blocked: 0 } };
    expect(V.taskRows(board({ task: t }), NOW, 80)[1].text).toContain('6/8 subtasks');
  });
  it('no task', () => {
    expect(V.taskRows(null, NOW, 80)).toEqual([{ text: 'Task  no AWM task claimed', tone: 'dim' }]);
    expect(texts(V.taskRows(board({ task: undefined }), NOW, 80))).toEqual(['Task  no AWM task claimed']);
  });
  it('board offline keeps the last snapshot', () => {
    const rows = V.taskRows(board({ ok: false, error: 'connect ECONNREFUSED' }), NOW, 80);
    expect(rows[0].text).toContain('Acceptance criteria checklist');
    expect(rows[2]).toEqual({ text: '      board offline (connect ECONNREFUSED)', tone: 'error' });
  });
  it('paused control turns the progress line to a warning', () => {
    const rows = V.taskRows(board({ control: 'paused', inboxUnread: 0 }), NOW, 120);
    expect(rows[1].text.endsWith('stale in 11 min · paused')).toBe(true);
    expect(rows[1].tone).toBe('warning');
  });
});

describe('session rows', () => {
  it('running turn, ctx, tokens, cost and the tool line', () => {
    const rows = V.sessionRows(session(), NOW, 120);
    expect(rows[0].text).toBe('Session  claude-opus-5-5 · turn 14 running 0:42 · ctx 38% · 212k in / 9k out · $1.84');
    expect(rows[0].tone).toBe('accent');
    expect(rows[1].text).toBe('  tools  Bash ✓ 1.2s · Read ✓ · Edit ✗ · Bash … running');
  });
  it('idle, empty session', () => {
    const rows = V.sessionRows(M.emptySession(), NOW, 80);
    expect(texts(rows)).toEqual(['Session  idle']);
    expect(V.sessionRows(session({ turnId: undefined }), NOW, 80)[0].text).toContain('turn 13 idle');
  });
  it('the tool line keeps the newest calls that fit', () => {
    const line = V.toolsLine(session().tools, 40);
    expect(widthOf(line)).toBeLessThanOrEqual(40);
    expect(line).toBe('  tools  … Edit ✗ · Bash … running');
  });
});

describe('subagent rows', () => {
  it('counts and one aligned row per agent', () => {
    const rows = V.subagentRows(agents, NOW, 80);
    expect(rows[0].text).toBe('Subagents  1 running · 1 idle · 1 done · 1 failed');
    expect(rows).toHaveLength(5);
    expect(rows[1].text).toMatch(/^ {2}▶ awm:implementer {2}work a1 +3:00 {2}sub: board\.ts$/);
    expect(rows[1].tone).toBe('accent');
    expect(rows[2].text).toContain('◦ awm:reviewer');
    expect(rows[2].text).toContain('work a2 (idle)');
    expect(rows[3].text).toContain('✓ Explore');
    expect(rows[3].text).toContain('2:00');
    expect(rows[4].tone).toBe('error');
    // durations line up
    const at = rows.slice(1).map((r) => r.text.indexOf(':0'));
    expect(new Set(at).size).toBe(1);
  });
  it('none', () => {
    expect(V.subagentRows({}, NOW, 80)).toEqual([{ text: 'Subagents  none', tone: 'dim', bold: true }]);
  });
});

describe('buildView', () => {
  it('every row fits the columns', () => {
    for (const columns of [20, 40, 63, 100]) {
      const rows = V.buildView({ agents, session: session(), board: board(), now: NOW, columns });
      for (const r of rows) expect(widthOf(r.text)).toBeLessThanOrEqual(columns);
    }
  });
  it('cuts agent rows first and says how many are hidden', () => {
    const all = V.buildView({ agents, session: session(), board: board(), now: NOW, columns: 80 });
    expect(all).toHaveLength(9);
    const cut = V.buildView({ agents, session: session(), board: board(), now: NOW, columns: 80, rows: 7 });
    expect(cut).toHaveLength(7);
    expect(cut[4].text.startsWith('Subagents')).toBe(true);
    expect(cut[5].text).toContain('awm:implementer');
    expect(cut[6]).toEqual({ text: '  … 3 more', tone: 'dim' });
    expect(V.buildView({ agents, session: session(), board: board(), now: NOW, columns: 80, rows: 3 })).toHaveLength(3);
  });
});
