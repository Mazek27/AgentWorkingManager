// StopFailure hook (interrupted.mjs): a note per in_progress task on a usage limit / login error, deduped per hour.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { argv } from './helpers/command.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'scripts', 'interrupted.mjs');

let server;
let fakeUrl;
let routes;
let requests;
let awmHome;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const handler = routes[`${req.method} ${req.url}`];
      const [status, json] = handler ? handler(body) : [404, { error: 'not found' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(json === undefined ? '' : JSON.stringify(json));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

beforeEach(() => {
  routes = {};
  requests = [];
  awmHome = mkdtempSync(join(tmpdir(), 'awm-interrupted-test-'));
  return () => rmSync(awmHome, { recursive: true, force: true });
});

function runHook(payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(...argv(SCRIPT), {
      env: {
        ...process.env,
        AWM_URL: fakeUrl,
        AWM_HOME: awmHome,
        AWM_TOKEN: '',
        AWM_DEBUG: '',
        AWM_DEDUPE_MS: '0',
        CLAUDE_CONFIG_DIR: join(awmHome, 'claude'),
        CLAUDE_PLUGIN_ROOT: '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(JSON.stringify({ hook_event_name: 'StopFailure', cwd: awmHome, ...payload }));
  });
}

const statePath = (sid) => join(awmHome, 'sessions', `${sid}.json`);
function writeState(sid, state) {
  mkdirSync(join(awmHome, 'sessions'), { recursive: true });
  writeFileSync(statePath(sid), JSON.stringify(state));
}
const notes = () => requests.filter((r) => r.method === 'POST' && /\/notes$/.test(r.url));
const LIST = 'GET /api/projects/p1/tasks?agent=a1&status=in_progress';

describe('interrupted (StopFailure hook)', () => {
  it('notes every in_progress task of the agent on a usage limit, once per hour', async () => {
    writeState('s1', { agentId: 'a1', projectId: 'p1', taskId: 't1' });
    routes[LIST] = () => [200, [{ id: 't1' }, { id: 't2' }]];
    routes['POST /api/tasks/t1/notes'] = () => [200, {}];
    routes['POST /api/tasks/t2/notes'] = () => [200, {}];
    const first = await runHook({ session_id: 's1', error: 'rate_limit' });
    expect(first.code).toBe(0);
    expect(first.stdout).toBe('');
    expect(notes().map((r) => r.url)).toEqual(['/api/tasks/t1/notes', '/api/tasks/t2/notes']);
    const [n] = notes();
    expect(n.headers['x-awm-agent-id']).toBe('a1');
    expect(n.body.text).toMatch(/^Interrupted by rate_limit at \d{4}-/);
    expect(n.body.text).toContain('/awm:awm-resume --recover');
    expect(JSON.parse(readFileSync(statePath('s1'), 'utf8')).interruptedAt).toBeTruthy();

    requests = [];
    await runHook({ session_id: 's1', error: 'rate_limit' });
    expect(notes()).toHaveLength(0);
    await runHook({ session_id: 's1', error: 'authentication_failed' });
    expect(notes()).toHaveLength(2);
  });

  it('ignores transient errors and sessions without an agent', async () => {
    writeState('s2', { agentId: 'a1', projectId: 'p1', taskId: 't1' });
    routes[LIST] = () => [200, [{ id: 't1' }]];
    await runHook({ session_id: 's2', error: 'overloaded' });
    await runHook({ session_id: 's3', error: 'rate_limit' });
    expect(requests).toHaveLength(0);
  });

  it('falls back to the current task when the task list fails', async () => {
    writeState('s4', { agentId: 'a1', projectId: 'p1', taskId: 't9' });
    routes[LIST] = () => [500, { error: 'boom' }];
    routes['POST /api/tasks/t9/notes'] = () => [200, {}];
    await runHook({ session_id: 's4', error: 'billing_error' });
    expect(notes().map((r) => r.url)).toEqual(['/api/tasks/t9/notes']);
  });
});
