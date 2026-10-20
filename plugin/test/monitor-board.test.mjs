import { describe, expect, it } from 'vitest';
import {
  awmHomeFrom,
  boardBase,
  boardRequests,
  parseSessionState,
  reduceSnapshot,
  sessionStatePath,
  tokenFrom,
} from '../hooks/monitor/lib/board.ts';

const detail = (over = {}, agent = {}) => ({
  id: 'T1',
  key: 'AWM-57',
  title: 'Acceptance criteria checklist',
  status: 'in_progress',
  priority: 'p1',
  subtaskCounts: { total: 3, todo: 1, in_progress: 1, done: 1, blocked: 0 },
  openQuestions: 1,
  assignedAgent: {
    id: 'A1',
    name: 'claude-code-abc',
    staleAt: '2026-10-13T10:00:00.000Z',
    pausedAt: null,
    stopRequestedAt: null,
    ...agent,
  },
  subtasks: [
    { id: 's1', title: 'first', status: 'done' },
    { id: 's2', title: 'second', status: 'in_progress' },
    { id: 's3', title: 'third', status: 'todo' },
  ],
  ...over,
});

describe('env helpers', () => {
  it('awmHomeFrom prefers AWM_HOME, falls back to HOME/.awm', () => {
    expect(awmHomeFrom({ AWM_HOME: '/x/awm', HOME: '/h' })).toBe('/x/awm');
    expect(awmHomeFrom({ HOME: '/h/' })).toBe('/h/.awm');
    expect(awmHomeFrom({})).toBe('.awm');
    expect(sessionStatePath('/x/awm/', 'sid')).toBe('/x/awm/sessions/sid.json');
  });
  it('parseSessionState tolerates missing and corrupt text', () => {
    expect(parseSessionState(undefined)).toEqual({});
    expect(parseSessionState('{nope')).toEqual({});
    expect(parseSessionState('[1]')).toEqual({});
    expect(parseSessionState(JSON.stringify({ agentId: 'a', taskId: 't', projectId: 'p', other: 1 }))).toEqual({
      agentId: 'a',
      taskId: 't',
      projectId: 'p',
    });
    expect(parseSessionState('{"agentId":5,"taskId":""}')).toEqual({});
  });
  it('boardBase defaults, strips slash and /mcp', () => {
    expect(boardBase({})).toBe('http://127.0.0.1:4000');
    expect(boardBase({ AWM_URL: ' http://h:1/mcp ' })).toBe('http://h:1');
    expect(boardBase({ AWM_URL: 'https://b.example/' })).toBe('https://b.example');
  });
  it('tokenFrom: env first, trimmed, then file, then empty', () => {
    expect(tokenFrom({ AWM_TOKEN: ' e ' }, 'file\n')).toBe('e');
    expect(tokenFrom({}, ' file\n')).toBe('file');
    expect(tokenFrom({ AWM_TOKEN: '  ' }, undefined)).toBe('');
  });
});

describe('boardRequests', () => {
  it('builds urls with encoded ids and a bearer header only with a token', () => {
    const r = boardRequests('http://h:1', 'tok', { taskId: 'a/b', agentId: 'x y' });
    expect(r.task.url).toBe('http://h:1/api/tasks/a%2Fb');
    expect(r.inbox.url).toBe('http://h:1/api/agents/x%20y/inbox');
    expect(r.task.headers.Authorization).toBe('Bearer tok');
    const n = boardRequests('http://h:1', '', { taskId: 't' });
    expect(n.task.headers.Authorization).toBeUndefined();
    expect(n.inbox).toBeUndefined();
    expect(boardRequests('http://h:1', '', {})).toEqual({});
  });
});

describe('reduceSnapshot', () => {
  it('maps a TaskDetail and the inbox', () => {
    const s = reduceSnapshot(null, { taskJson: detail(), inboxJson: { unread: 3, latest: null } }, 100);
    expect(s).toMatchObject({ fetchedAt: 100, ok: true, inboxUnread: 3 });
    expect(s.control).toBeUndefined();
    expect(s.task).toEqual({
      id: 'T1',
      taskKey: 'AWM-57',
      title: 'Acceptance criteria checklist',
      status: 'in_progress',
      priority: 'p1',
      subtaskCounts: { total: 3, todo: 1, in_progress: 1, done: 1, blocked: 0 },
      subtasks: [
        { title: 'second', status: 'in_progress' },
        { title: 'third', status: 'todo' },
        { title: 'first', status: 'done' },
      ],
      openQuestions: 1,
      assignedAgent: { name: 'claude-code-abc', staleAt: '2026-10-13T10:00:00.000Z' },
    });
  });
  it('keeps prev task and inbox on error', () => {
    const ok = reduceSnapshot(null, { taskJson: detail(), inboxJson: { unread: 2 } }, 1);
    const bad = reduceSnapshot(ok, { error: 'HTTP 500' }, 2);
    expect(bad).toMatchObject({ fetchedAt: 2, ok: false, error: 'HTTP 500', inboxUnread: 2 });
    expect(bad.task).toEqual(ok.task);
    expect(reduceSnapshot(null, { error: 'down' }, 3)).toEqual({ fetchedAt: 3, ok: false, error: 'down' });
    const back = reduceSnapshot(bad, { taskJson: detail() }, 4);
    expect(back.ok).toBe(true);
    expect(back.error).toBeUndefined();
  });
  it('no task id gives an ok snapshot without a task', () => {
    expect(reduceSnapshot(null, {}, 5)).toEqual({ fetchedAt: 5, ok: true });
    expect(reduceSnapshot(reduceSnapshot(null, { taskJson: detail() }, 1), {}, 6)).toEqual({ fetchedAt: 6, ok: true });
  });
  it('orders open subtasks first and caps at 20', () => {
    const subtasks = [];
    for (let i = 0; i < 15; i++) subtasks.push({ title: `d${i}`, status: 'done' });
    for (let i = 0; i < 10; i++) subtasks.push({ title: `o${i}`, status: i % 2 ? 'blocked' : 'todo' });
    const s = reduceSnapshot(null, { taskJson: detail({ subtasks }) }, 1);
    expect(s.task.subtasks).toHaveLength(20);
    expect(s.task.subtasks.slice(0, 10).map((x) => x.title)).toEqual(Array.from({ length: 10 }, (_, i) => `o${i}`));
    expect(s.task.subtasks[10].title).toBe('d0');
  });
  it('sets control flags, stopping wins over paused', () => {
    expect(reduceSnapshot(null, { taskJson: detail({}, { pausedAt: 'x' }) }, 1).control).toBe('paused');
    expect(reduceSnapshot(null, { taskJson: detail({}, { stopRequestedAt: 'x' }) }, 1).control).toBe('stopping');
    expect(reduceSnapshot(null, { taskJson: detail({}, { pausedAt: 'x', stopRequestedAt: 'y' }) }, 1).control).toBe(
      'stopping',
    );
  });
  it('is defensive about missing fields and unassigned tasks', () => {
    const s = reduceSnapshot(
      null,
      { taskJson: { id: 'T9', assignedAgent: null, subtasks: [null, 5, { title: 't' }] }, inboxJson: 'junk' },
      1,
    );
    expect(s.task).toMatchObject({ id: 'T9', taskKey: 'T9', title: '', openQuestions: 0, assignedAgent: { name: '' } });
    expect(s.task.subtasks).toEqual([{ title: 't', status: 'todo' }]);
    expect(s.inboxUnread).toBeUndefined();
    expect(reduceSnapshot(null, { taskJson: 'garbage' }, 1)).toEqual({ fetchedAt: 1, ok: true });
  });
});
