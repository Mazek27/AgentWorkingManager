// Live tool-call trace (CONTRACT "Tool-call trace"): the pure helpers of lib/tool-trace.mjs, the hooks.json entries
// and the tool-trace / stop-reminder hooks as child processes against a tiny fake AWM server.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clientHook } from '../../scripts/check-consistency.mjs';
import {
  commandVerb,
  durationOf,
  isDue,
  startRecord,
  statusOf,
  summarize,
  traceRecord,
} from '../hooks/scripts/lib/tool-trace.mjs';
import { argv } from './helpers/command.mjs';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'scripts');

describe('trace records', () => {
  it.each([
    ['git commit -m "secret message"', 'git commit'],
    ['GH_TOKEN=abc123 gh pr create --title x', 'gh pr'],
    ['pnpm --filter @awm/web test', 'pnpm'],
    ['/usr/bin/node script.mjs --token=xyz', 'node'],
    ['curl -H "Authorization: Bearer x" https://x', 'curl'],
    ['', ''],
  ])('commandVerb(%s) -> %s', (cmd, want) => {
    expect(commandVerb(cmd)).toBe(want);
  });

  it('summarizes with a safe hint only', () => {
    expect(summarize('Edit', { file_path: 'C:\\repo\\src\\a.ts', old_string: 'pw=1', new_string: 'x' })).toBe('a.ts');
    expect(summarize('Read', { file_path: '/home/u/.env' })).toBe('.env');
    expect(summarize('Bash', { command: 'git push origin main' })).toBe('git push');
    expect(summarize('Agent', { subagent_type: 'Explore', prompt: 'find the password' })).toBe('Explore');
    expect(summarize('WebFetch', { url: 'https://example.com/a?token=1' })).toBe('example.com');
    expect(summarize('mcp__plugin_awm_awm__claim_task', { taskId: 'x' })).toBe('awm: claim_task');
    expect(summarize('Grep', { pattern: 'secret' })).toBe('');
    expect(summarize('Edit', { file_path: `/${'x'.repeat(300)}` }).length).toBeLessThanOrEqual(120);
  });

  it('takes ok / error, duration and never the input or response', () => {
    expect(statusOf({ hook_event_name: 'PostToolUseFailure' })).toBe('error');
    expect(statusOf({ hook_event_name: 'PostToolUse', tool_response: { is_error: true } })).toBe('error');
    expect(statusOf({ hook_event_name: 'PostToolUse', tool_response: 'fine' })).toBe('ok');
    expect(durationOf({ duration_ms: 12.4 })).toBe(12);
    expect(durationOf({ tool_response: { durationMs: 7 } })).toBe(7);
    expect(durationOf({})).toBeNull();
    const rec = traceRecord(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'echo hunter2' },
        tool_response: { stdout: 'hunter2' },
      },
      Date.UTC(2026, 10, 3),
    );
    expect(rec).toEqual({ tool: 'Bash', summary: 'echo', ms: null, status: 'ok', at: '2026-11-03T00:00:00.000Z' });
    expect(JSON.stringify(rec)).not.toContain('hunter2');
  });

  it('isDue: 20 calls or the oldest 5 s old', () => {
    const at = (ms) => ({ tool: 'x', at: new Date(ms).toISOString() });
    expect(isDue([], 0)).toBe(false);
    expect(isDue([at(1000)], 5999)).toBe(false);
    expect(isDue([at(1000)], 6000)).toBe(true);
    expect(
      isDue(
        Array.from({ length: 20 }, () => at(1000)),
        1000,
      ),
    ).toBe(true);
  });
});

describe('hooks.json', () => {
  it('runs tool-trace.mjs on every PostToolUse / PostToolUseFailure in the template form', () => {
    const json = JSON.parse(readFileSync(join(SCRIPTS, '..', 'hooks.json'), 'utf8'));
    for (const event of ['PostToolUse', 'PostToolUseFailure']) {
      const groups = json.hooks[event].filter((g) => g.hooks.some((h) => h.command === clientHook('tool-trace')));
      expect(groups.map((g) => g.matcher)).toEqual(['.*']);
      expect(groups[0].hooks).toEqual([
        { type: 'command', command: clientHook('tool-trace'), onFailure: 'continue', timeout: 5 },
      ]);
    }
    expect(existsSync(join(SCRIPTS, 'tool-trace.mjs'))).toBe(true);
  });
});

let server;
let fakeUrl;
let routes;
let requests;
let awmHome;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null, headers: req.headers });
      const h = routes[`${req.method} ${req.url}`];
      const [status, json] = h ? h() : [404, { error: 'not found' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

beforeEach(() => {
  routes = {};
  requests = [];
  awmHome = mkdtempSync(join(tmpdir(), 'awm-trace-'));
  return () => rmSync(awmHome, { recursive: true, force: true });
});

function run(name, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(...argv(join(SCRIPTS, name)), {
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
    child.stdin.end(JSON.stringify(payload));
  });
}

const sessions = () => join(awmHome, 'sessions');
function writeState(sid, state) {
  mkdirSync(sessions(), { recursive: true });
  writeFileSync(join(sessions(), `${sid}.json`), JSON.stringify(state));
}
const readState = (sid) => JSON.parse(readFileSync(join(sessions(), `${sid}.json`), 'utf8'));
const buffers = () => (existsSync(sessions()) ? readdirSync(sessions()).filter((f) => f.includes('.trace.')) : []);

describe('running calls', () => {
  const pre = { session_id: 's1', cwd: '/x', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'u1' };

  it('runs tool-trace-start.mjs on every PreToolUse in the template form', () => {
    const json = JSON.parse(readFileSync(join(SCRIPTS, '..', 'hooks.json'), 'utf8'));
    const groups = json.hooks.PreToolUse.filter((g) =>
      g.hooks.some((h) => h.command === clientHook('tool-trace-start')),
    );
    expect(groups.map((g) => g.matcher)).toEqual(['.*']);
    expect(groups[0].hooks).toEqual([
      { type: 'command', command: clientHook('tool-trace-start'), onFailure: 'continue', timeout: 3 },
    ]);
  });

  it('builds the start from the safe summary only, and nothing without a call id', () => {
    const record = startRecord({ ...pre, tool_input: { command: 'FOO=secret pnpm test --all' } }, 0);
    expect(record).toEqual({ toolUseId: 'u1', tool: 'Bash', summary: 'pnpm test', at: new Date(0).toISOString() });
    expect(startRecord({ ...pre, tool_use_id: undefined })).toBeNull();
  });

  it('skips calls that would stay running: notes_names_ starts and SubagentHandback', () => {
    expect(startRecord({ ...pre, tool_name: 'mcp__memory__memory_list', tool_use_id: 'notes_names_1' })).toBeNull();
    expect(startRecord({ ...pre, tool_name: 'SubagentHandback' })).toBeNull();
    expect(traceRecord({ ...pre, tool_name: 'SubagentHandback', hook_event_name: 'PostToolUse' })).toBeNull();
  });

  it('sends the start at once with the trace on, nothing with it off', async () => {
    routes['POST /api/agents/a1/tool-calls/start'] = () => [200, { agentId: 'a1', enabled: true }];
    writeState('s1', { agentId: 'a1' });
    await run('tool-trace-start.mjs', { ...pre, tool_input: { command: 'pnpm test' } });
    expect(requests).toEqual([]);

    writeState('s1', { agentId: 'a1', toolTrace: true });
    await run('tool-trace-start.mjs', { ...pre, tool_input: { command: 'pnpm test' } });
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual(['POST /api/agents/a1/tool-calls/start']);
    expect(requests[0].body).toMatchObject({ toolUseId: 'u1', tool: 'Bash', summary: 'pnpm test' });
  });

  it('picks up a trace switched on in Settings, asking at most once per interval', async () => {
    let toolTrace = false;
    routes['GET /api/projects/p1'] = () => [200, { id: 'p1', toolTrace }];
    routes['POST /api/agents/a1/tool-calls/start'] = () => [200, { agentId: 'a1', enabled: true }];
    writeState('s1', { agentId: 'a1', projectId: 'p1', toolTrace: false });
    await run('tool-trace-start.mjs', pre);
    toolTrace = true;
    await run('tool-trace-start.mjs', pre);
    expect(requests.map((r) => r.url)).toEqual(['/api/projects/p1']);

    writeState('s1', { ...readState('s1'), toolTraceCheckedAt: new Date(Date.now() - 60_000).toISOString() });
    await run('tool-trace-start.mjs', pre);
    expect(requests.map((r) => r.url).slice(1)).toEqual(['/api/projects/p1', '/api/agents/a1/tool-calls/start']);
    expect(readState('s1').toolTrace).toBe(true);
  });

  it('turns the trace off when the server says so', async () => {
    routes['POST /api/agents/a1/tool-calls/start'] = () => [200, { agentId: 'a1', enabled: false }];
    writeState('s1', { agentId: 'a1', toolTrace: true });
    await run('tool-trace-start.mjs', pre);
    expect(readState('s1').toolTrace).toBe(false);
  });

  it('sends the end of a paired call at once, without waiting for the batch', async () => {
    routes['POST /api/agents/a1/tool-calls'] = () => [200, { agentId: 'a1', enabled: true, calls: [], accepted: 1 }];
    writeState('s1', { agentId: 'a1', toolTrace: true });
    await run('tool-trace.mjs', { ...pre, hook_event_name: 'PostToolUse', tool_response: {} });
    expect(requests).toHaveLength(1);
    expect(requests[0].body.calls[0]).toMatchObject({ toolUseId: 'u1', status: 'ok' });
    expect(buffers()).toEqual([]);
  });
});

const post = (i, extra = {}) => ({
  session_id: 's1',
  cwd: awmHome,
  hook_event_name: 'PostToolUse',
  tool_name: 'Read',
  tool_input: { file_path: `/repo/secret-dir/file${i}.ts` },
  tool_response: { content: 'TOP SECRET' },
  ...extra,
});

describe('tool-trace hook', () => {
  it('sends nothing and buffers nothing while the project has toolTrace off (or the state has no flag)', async () => {
    writeState('s1', { agentId: 'a1', projectId: 'p1', toolTrace: false });
    for (let i = 0; i < 3; i++) expect((await run('tool-trace.mjs', post(i))).code).toBe(0);
    writeState('s1', { agentId: 'a1', projectId: 'p1' });
    await run('tool-trace.mjs', post(9));
    await run('tool-trace.mjs', post(10, { hook_event_name: 'PostToolUseFailure' }));
    expect(requests).toEqual([]);
    expect(buffers()).toEqual([]);
  });

  it('buffers calls and sends one batch at 20 calls, without arguments or results', async () => {
    routes['POST /api/agents/a1/tool-calls'] = () => [200, { agentId: 'a1', enabled: true, calls: [], accepted: 20 }];
    writeState('s1', { agentId: 'a1', projectId: 'p1', toolTrace: true });
    for (let i = 0; i < 19; i++) await run('tool-trace.mjs', post(i));
    expect(requests).toEqual([]);
    expect(buffers()).toEqual(['s1.trace.a1.jsonl']);
    await run(
      'tool-trace.mjs',
      post(19, { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'rm -rf /x' } }),
    );
    const sent = requests.filter((r) => r.url === '/api/agents/a1/tool-calls');
    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('POST');
    expect(sent[0].headers['x-awm-agent-id']).toBe('a1');
    const { calls } = sent[0].body;
    expect(calls).toHaveLength(20);
    expect(calls[0]).toMatchObject({ tool: 'Read', summary: 'file0.ts', status: 'ok', ms: null });
    expect(calls[19]).toMatchObject({ tool: 'Bash', summary: 'rm', status: 'error' });
    const text = JSON.stringify(sent[0].body);
    expect(text).not.toContain('TOP SECRET');
    expect(text).not.toContain('secret-dir');
    expect(text).not.toContain('-rf');
    expect(buffers()).toEqual([]);
  });

  it('the Stop hook sends what is left; enabled:false from the server switches the session off', async () => {
    routes['POST /api/agents/a1/tool-calls'] = () => [200, { agentId: 'a1', enabled: false, calls: [], accepted: 0 }];
    writeState('s1', { agentId: 'a1', projectId: 'p1', toolTrace: true });
    await run('tool-trace.mjs', post(1));
    await run('tool-trace.mjs', post(2));
    expect(requests.filter((r) => r.url.endsWith('/tool-calls'))).toHaveLength(0);
    await run('stop-reminder.mjs', { session_id: 's1', cwd: awmHome, hook_event_name: 'Stop' });
    const sent = requests.filter((r) => r.url === '/api/agents/a1/tool-calls');
    expect(sent).toHaveLength(1);
    expect(sent[0].body.calls.map((c) => c.summary)).toEqual(['file1.ts', 'file2.ts']);
    expect(readState('s1').toolTrace).toBe(false);
    await run('tool-trace.mjs', post(3));
    expect(buffers()).toEqual([]);
  });

  it('a failed send drops the batch (fail-open, nothing queued in the outbox)', async () => {
    routes['POST /api/agents/a1/tool-calls'] = () => [503, { error: 'down' }];
    writeState('s1', { agentId: 'a1', projectId: 'p1', toolTrace: true });
    for (let i = 0; i < 20; i++) expect((await run('tool-trace.mjs', post(i))).code).toBe(0);
    expect(requests.filter((r) => r.url.endsWith('/tool-calls'))).toHaveLength(1);
    expect(buffers()).toEqual([]);
    expect(existsSync(join(awmHome, 'outbox.jsonl'))).toBe(false);
  });
});
