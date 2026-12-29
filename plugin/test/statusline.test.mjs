// plugin/statusline/format.mjs (pure) and plugin/statusline/awm-status.mjs as a child process against an
// in-process fake AWM server with AWM_HOME state.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_STALE_AFTER_MS } from '../hooks/scripts/lib.mjs';
import { formatSegment } from '../statusline/format.mjs';
import { argv } from './helpers/command.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(PLUGIN, 'statusline', 'awm-status.mjs');
const MIN = 60 * 1000;

const NOW = Date.parse('2026-10-09T12:00:00.000Z');
const agentSeen = (agoMs, over = {}) => ({
  id: 'ag1',
  name: 'claude-code-abc',
  lastSeenAt: new Date(NOW - agoMs).toISOString(),
  staleAt: null,
  ...over,
});
const task = (over = {}) => ({
  id: 't1',
  title: 'Skill awm-handoff',
  status: 'in_progress',
  subtaskCounts: { total: 7, done: 3, todo: 2, in_progress: 1, blocked: 1 },
  openQuestions: 1,
  assignedAgent: agentSeen(4 * MIN),
  ...over,
});

describe('formatSegment', () => {
  it('formats title, progress, questions and the stale countdown', () => {
    expect(formatSegment({ task: task(), agentId: 'ag1', now: NOW })).toBe(
      'AWM ▸ Skill awm-handoff · 3/7 · ?1 · stale in 11 min',
    );
  });

  it('shows "no task" without a task', () => {
    expect(formatSegment({ task: null, agentId: 'ag1', now: NOW })).toBe('AWM ▸ no task');
    expect(formatSegment({ agentId: 'ag1', now: NOW, ascii: true })).toBe('AWM > no task');
  });

  it('clips the title to 40 characters (39 + ellipsis)', () => {
    const long = 'x'.repeat(60);
    const out = formatSegment({ task: task({ title: long, assignedAgent: null }), agentId: 'ag1', now: NOW });
    expect(out).toBe(`AWM ▸ ${'x'.repeat(39)}… · 3/7 · ?1`);
    const exact = 'y'.repeat(40);
    expect(formatSegment({ task: task({ title: exact, assignedAgent: null }), agentId: 'ag1', now: NOW })).toContain(
      `▸ ${exact} ·`,
    );
  });

  it('uses ASCII separators and "..." with ascii', () => {
    const out = formatSegment({ task: task({ title: 'z'.repeat(50) }), agentId: 'ag1', now: NOW, ascii: true });
    expect(out).toBe(`AWM > ${'z'.repeat(37)}... | 3/7 | ?1 | stale in 11 min`);
  });

  it('flattens whitespace and control characters in the title', () => {
    const out = formatSegment({
      task: task({ title: 'a\nb\t c\u001b[0m', assignedAgent: null, openQuestions: 0 }),
      agentId: 'ag1',
      now: NOW,
    });
    expect(out).toBe('AWM ▸ a b c [0m · 3/7');
  });

  it('rounds the countdown up and says "stale" at or below 0, with staleAt or an unparseable time', () => {
    const at = (remainingMs, over) =>
      formatSegment({
        task: task({
          openQuestions: 0,
          subtaskCounts: { total: 0, done: 0 },
          assignedAgent: agentSeen(AGENT_STALE_AFTER_MS - remainingMs, over),
        }),
        agentId: 'ag1',
        now: NOW,
      });
    expect(at(10 * MIN + 1)).toBe('AWM ▸ Skill awm-handoff · stale in 11 min');
    expect(at(10 * MIN)).toBe('AWM ▸ Skill awm-handoff · stale in 10 min');
    expect(at(1)).toBe('AWM ▸ Skill awm-handoff · stale in 1 min');
    expect(at(0)).toBe('AWM ▸ Skill awm-handoff · stale');
    expect(at(-5 * MIN)).toBe('AWM ▸ Skill awm-handoff · stale');
    expect(at(5 * MIN, { staleAt: new Date(NOW).toISOString() })).toBe('AWM ▸ Skill awm-handoff · stale');
    expect(at(5 * MIN, { lastSeenAt: 'garbage' })).toBe('AWM ▸ Skill awm-handoff · stale');
  });

  it('names another holder, and shows nothing for an unassigned task', () => {
    const other = task({ assignedAgent: agentSeen(MIN, { id: 'ag2', name: 'codex-1' }) });
    expect(formatSegment({ task: other, agentId: 'ag1', now: NOW })).toBe(
      'AWM ▸ Skill awm-handoff · 3/7 · ?1 · held by codex-1',
    );
    expect(formatSegment({ task: task({ assignedAgent: null }), agentId: 'ag1', now: NOW })).toBe(
      'AWM ▸ Skill awm-handoff · 3/7 · ?1',
    );
  });

  it('leaves out the progress without subtasks and the questions at 0', () => {
    const t = task({ subtaskCounts: { total: 0, done: 0 }, openQuestions: 0, assignedAgent: null });
    expect(formatSegment({ task: t, agentId: 'ag1', now: NOW })).toBe('AWM ▸ Skill awm-handoff');
    expect(
      formatSegment({ task: { ...t, subtaskCounts: undefined, openQuestions: undefined }, agentId: 'ag1', now: NOW }),
    ).toBe('AWM ▸ Skill awm-handoff');
  });
});

describe('awm-status.mjs', () => {
  let server;
  let fakeUrl;
  let routes; // { 'GET /api/tasks/t1?activityLimit=0': () => [status, json] | 'hang' }
  let requests;

  beforeAll(async () => {
    server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      const handler = routes[`${req.method} ${req.url}`];
      if (handler === 'hang') return;
      const [status, json] = handler ? handler() : [404, { error: 'Task not found: nope' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    fakeUrl = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(
    () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(r);
      }),
  );

  let home;
  beforeEach(() => {
    routes = {};
    requests = [];
    home = mkdtempSync(join(tmpdir(), 'awm-statusline-test-'));
    return () => rmSync(home, { recursive: true, force: true });
  });

  const writeState = (sid, state) => {
    mkdirSync(join(home, 'sessions'), { recursive: true });
    writeFileSync(join(home, 'sessions', `${sid}.json`), JSON.stringify(state));
  };

  function run({ stdin = JSON.stringify({ session_id: 's1' }), url = fakeUrl, args = [], env = {} } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(...argv(SCRIPT, ...args), {
        env: { ...process.env, AWM_URL: url, AWM_HOME: home, AWM_TOKEN: '', AWM_STATUSLINE_ASCII: '', ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(stdin);
    });
  }

  const taskRoute = () => ({
    'GET /api/tasks/t1?activityLimit=0': () => [
      200,
      {
        ...task({ assignedAgent: agentSeen(MIN, { lastSeenAt: new Date(Date.now() - MIN).toISOString() }) }),
        description: 'dropped',
        activity: [],
      },
    ],
  });

  it('prints the segment for the session task, and serves the next run from the cache', async () => {
    writeState('s1', { agentId: 'ag1', taskId: 't1' });
    routes = taskRoute();
    const first = await run();
    expect(first.code).toBe(0);
    expect(first.stderr).toBe('');
    expect(first.stdout.trim()).toMatch(/^AWM ▸ Skill awm-handoff · 3\/7 · \?1 · stale in 1[34] min$/);
    expect(requests).toEqual(['GET /api/tasks/t1?activityLimit=0']);
    const second = await run();
    expect(second.stdout).toBe(first.stdout);
    expect(requests).toHaveLength(1);
  });

  it('refetches when the session task changed', async () => {
    writeState('s1', { agentId: 'ag1', taskId: 't1' });
    routes = taskRoute();
    await run();
    writeState('s1', { agentId: 'ag1', taskId: 't2' });
    routes['GET /api/tasks/t2?activityLimit=0'] = () => [200, task({ id: 't2', title: 'Other', assignedAgent: null })];
    const out = await run();
    expect(out.stdout.trim()).toBe('AWM ▸ Other · 3/7 · ?1');
    expect(requests).toHaveLength(2);
  });

  it('honours AWM_STATUSLINE_ASCII=1 and --awm-url / --awm-source args', async () => {
    writeState('s1', { agentId: 'ag1', taskId: 't1' });
    routes = taskRoute();
    const out = await run({
      url: 'http://127.0.0.1:1',
      args: ['--awm-source=init', `--awm-url=${fakeUrl}`],
      env: { AWM_STATUSLINE_ASCII: '1' },
    });
    expect(out.stdout.trim()).toMatch(/^AWM > Skill awm-handoff \| 3\/7 \| \?1 \| stale in/);
  });

  it('prints nothing and exits 0 when the server is down (and does not retry within 10 s)', async () => {
    writeState('s1', { agentId: 'ag1', taskId: 't1' });
    const closed = createServer();
    await new Promise((r) => closed.listen(0, '127.0.0.1', r));
    const deadUrl = `http://127.0.0.1:${closed.address().port}`;
    await new Promise((r) => closed.close(r));
    const out = await run({ url: deadUrl });
    expect(out).toEqual({ code: 0, stdout: '', stderr: '' });
    routes = taskRoute();
    const again = await run(); // cached "down"
    expect(again.stdout).toBe('');
    expect(requests).toEqual([]);
  });

  it('prints nothing on 401 and on a timeout', async () => {
    writeState('s1', { agentId: 'ag1', taskId: 't1' });
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [401, { error: 'Unauthorized' }];
    expect(await run()).toEqual({ code: 0, stdout: '', stderr: '' });
    writeState('s2', { agentId: 'ag1', taskId: 't1' });
    routes['GET /api/tasks/t1?activityLimit=0'] = 'hang';
    const t0 = Date.now();
    expect(await run({ stdin: JSON.stringify({ session_id: 's2' }) })).toEqual({ code: 0, stdout: '', stderr: '' });
    // The script gives up after its own 800 ms, not the 10 s default API timeout. The bound stays well below 10 s but
    // leaves room for a slow node start under a parallel `pnpm test` (seen at ~4.8 s).
    expect(Date.now() - t0).toBeLessThan(9000);
  });

  it('prints nothing without an agentId, without state, and on invalid stdin', async () => {
    routes = taskRoute();
    writeState('s1', { taskId: 't1' });
    expect(await run()).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await run({ stdin: JSON.stringify({ session_id: 'nostate' }) })).toEqual({
      code: 0,
      stdout: '',
      stderr: '',
    });
    expect(await run({ stdin: 'not json' })).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await run({ stdin: '' })).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(requests).toEqual([]);
  });

  it('shows "no task" for a 404 and for a session without a task', async () => {
    writeState('s1', { agentId: 'ag1', taskId: 't1' });
    const gone = await run();
    expect(gone.stdout.trim()).toBe('AWM ▸ no task');
    writeState('s2', { agentId: 'ag1' });
    const none = await run({ stdin: JSON.stringify({ session_id: 's2' }) });
    expect(none.stdout.trim()).toBe('AWM ▸ no task');
    expect(requests).toEqual(['GET /api/tasks/t1?activityLimit=0']);
  });

  it('recomputes the countdown from the cached lastSeenAt on every run', async () => {
    writeState('s1', { agentId: 'ag1', taskId: 't1' });
    const cache = join(home, 'statusline');
    mkdirSync(cache, { recursive: true });
    const cached = (lastSeenAt) =>
      JSON.stringify({
        fetchedAt: Date.now(),
        taskId: 't1',
        down: false,
        task: task({ assignedAgent: agentSeen(0, { lastSeenAt }) }),
      });
    writeFileSync(join(cache, 's1.json'), cached(new Date(Date.now() - 14 * MIN - 30 * 1000).toISOString()));
    expect((await run()).stdout.trim()).toMatch(/stale in 1 min$/);
    writeFileSync(join(cache, 's1.json'), cached(new Date(Date.now() - 16 * MIN).toISOString()));
    expect((await run()).stdout.trim()).toMatch(/· stale$/);
    expect(requests).toEqual([]);
  });

  it('refetches once the cache is older than 10 s', async () => {
    writeState('s1', { agentId: 'ag1', taskId: 't1' });
    routes = taskRoute();
    mkdirSync(join(home, 'statusline'), { recursive: true });
    writeFileSync(
      join(home, 'statusline', 's1.json'),
      JSON.stringify({ fetchedAt: Date.now() - 11000, taskId: 't1', down: true, task: null }),
    );
    expect((await run()).stdout.trim()).toMatch(/^AWM ▸ Skill awm-handoff/);
    expect(requests).toHaveLength(1);
  });
});
