// Pause / stop (CONTRACT "Agent pause and stop"): the pause-gate PreToolUse hook and the pause / stop handling of
// prompt-context, session-start, capture-state, push-gate, pretool-reminder and stop-reminder. Each hook runs as a
// child process against a tiny in-process fake AWM server (same pattern as hooks.test.mjs).
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cachedControl, controlDenyReason, controlLine, isAwmTool, normalizeControl } from '../hooks/scripts/lib.mjs';
import { argv } from './helpers/command.mjs';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'scripts');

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
  awmHome = mkdtempSync(join(tmpdir(), 'awm-pause-test-'));
  return () => rmSync(awmHome, { recursive: true, force: true });
});

function runHook(name, payload, { url = fakeUrl, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(...argv(join(SCRIPTS, name)), {
      env: {
        ...process.env,
        AWM_URL: url,
        AWM_HOME: awmHome,
        AWM_TOKEN: '',
        AWM_DEBUG: '',
        AWM_DEDUPE_MS: '0',
        CLAUDE_CONFIG_DIR: join(awmHome, 'claude'),
        CLAUDE_PLUGIN_ROOT: '',
      },
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, json: stdout.trim() ? JSON.parse(stdout) : null }));
    child.stdin.end(JSON.stringify(payload));
  });
}

const statePath = (sid) => join(awmHome, 'sessions', `${sid}.json`);
const readState = (sid) => JSON.parse(readFileSync(statePath(sid), 'utf8'));
function writeState(sid, state) {
  mkdirSync(join(awmHome, 'sessions'), { recursive: true });
  writeFileSync(statePath(sid), JSON.stringify(state));
}
function writeSubagent(sid, agentId, obj) {
  const dir = join(awmHome, 'sessions', `${sid}.subagents`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${agentId}.json`), JSON.stringify(obj));
}

const T = '2026-10-13T08:00:00.000Z';
const agent = (over = {}) => ({
  id: 'a1',
  name: 'claude-code-abc',
  projectId: 'p1',
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
  ...over,
});
const heartbeatBody = (over = {}) => ({
  paused: false,
  pauseReason: null,
  pausedBy: null,
  pausedAt: null,
  stopRequested: false,
  stopReason: null,
  stopRequestedAt: null,
  ...over,
});
const PAUSED = { paused: true, pauseReason: 'wrong branch', pausedBy: 'Karol', stopRequested: false, stopReason: null };

describe('control helpers', () => {
  it('normalizeControl reads an Agent, an AgentControl and an MCP agentControl', () => {
    expect(normalizeControl(agent())).toBeNull();
    expect(normalizeControl(heartbeatBody())).toBeNull();
    expect(normalizeControl(undefined)).toBeNull();
    expect(normalizeControl(agent({ pausedAt: T, pauseReason: 'wrong branch', pausedBy: 'Karol' }))).toEqual(PAUSED);
    expect(normalizeControl({ stopRequested: true, stopReason: 'enough' })).toEqual({
      paused: false,
      pauseReason: null,
      pausedBy: null,
      stopRequested: true,
      stopReason: 'enough',
    });
  });

  it('cachedControl honours the age; lines and deny reasons name who and why', () => {
    const now = Date.parse(T);
    const state = { agentControls: { a1: { control: PAUSED, checkedAt: new Date(now - 2000).toISOString() } } };
    expect(cachedControl(state, 'a1', now)).toEqual(PAUSED);
    expect(cachedControl(state, 'a1', now + 10_000)).toBeUndefined();
    expect(cachedControl(state, 'a2', now)).toBeUndefined();
    expect(controlLine(PAUSED)).toMatch(/^AWM: PAUSED by Karol \(wrong branch\)\./);
    expect(controlLine({ ...PAUSED, stopRequested: true, stopReason: 'enough' })).toMatch(
      /^AWM: finish and hand back requested \(enough\)/,
    );
    expect(controlDenyReason(PAUSED)).toContain('you were paused by Karol (wrong branch)');
    expect(isAwmTool('mcp__plugin_awm_awm__release_task')).toBe(true);
    expect(isAwmTool('mcp__awm__add_note')).toBe(true);
    expect(isAwmTool('Bash')).toBe(false);
  });
});

describe('pause-gate', () => {
  const pre = (tool, extra = {}) => ({
    session_id: 'pg',
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input: {},
    ...extra,
  });

  it('denies non-AWM tools of a paused agent and lets AWM tools through; checks the board at most every 5 s', async () => {
    writeState('pg', { agentId: 'a1' });
    routes['GET /api/agents/a1'] = () => [200, agent({ pausedAt: T, pauseReason: 'wrong branch', pausedBy: 'Karol' })];
    const res = await runHook('pause-gate.mjs', pre('Edit'));
    expect(res.json.hookSpecificOutput).toEqual({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('you were paused by Karol (wrong branch)'),
    });
    expect(readState('pg').agentControls.a1.control).toEqual(PAUSED);

    // Cached: a second call within 5 s makes no request.
    expect((await runHook('pause-gate.mjs', pre('Bash'))).json.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(requests).toHaveLength(1);

    expect((await runHook('pause-gate.mjs', pre('mcp__plugin_awm_awm__release_task'))).stdout).toBe('');
    expect(requests).toHaveLength(1);
  });

  it('a stop request denies with the stop reason', async () => {
    writeState('pg', { agentId: 'a1' });
    routes['GET /api/agents/a1'] = () => [200, agent({ stopRequestedAt: T, stopReason: 'enough' })];
    const res = await runHook('pause-gate.mjs', pre('Write'));
    expect(res.json.hookSpecificOutput.permissionDecisionReason).toContain(
      'asked you to finish and hand back (enough)',
    );
  });

  it('says nothing for a working agent, without an agent, or when the board is down (fail-open)', async () => {
    writeState('pg', { agentId: 'a1' });
    routes['GET /api/agents/a1'] = () => [200, agent()];
    expect((await runHook('pause-gate.mjs', pre('Edit'))).stdout).toBe('');
    expect(readState('pg').agentControls.a1.control).toBeNull();
    writeState('pg', { agentId: 'a1' });
    expect((await runHook('pause-gate.mjs', pre('Edit'), { url: 'http://127.0.0.1:1' })).stdout).toBe('');
    writeState('pg', {});
    expect((await runHook('pause-gate.mjs', pre('Edit'))).stdout).toBe('');
  });

  it('is off with hooks.pauseGate false in .claude/awm.json', async () => {
    const cwd = join(awmHome, 'repo');
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'awm.json'), JSON.stringify({ hooks: { pauseGate: false } }));
    writeState('pg', { agentId: 'a1' });
    routes['GET /api/agents/a1'] = () => [200, agent({ pausedAt: T })];
    expect((await runHook('pause-gate.mjs', pre('Edit', { cwd }))).stdout).toBe('');
    expect(requests).toHaveLength(0);
  });

  it('gates a subagent by its own agent only (pause is per agent)', async () => {
    writeState('pg', { agentId: 'a1' });
    routes['GET /api/agents/a1'] = () => [200, agent({ pausedAt: T })];
    routes['GET /api/agents/sub1'] = () => [200, agent({ id: 'sub1' })];
    // Unknown subagent, or one without its own agent: not gated by the paused parent.
    expect((await runHook('pause-gate.mjs', pre('Edit', { agent_id: 'x1' }))).stdout).toBe('');
    writeSubagent('pg', 'x2', { taskId: 't1' });
    expect((await runHook('pause-gate.mjs', pre('Edit', { agent_id: 'x2' }))).stdout).toBe('');
    // Its own working agent: allowed; once that agent is paused: denied.
    writeSubagent('pg', 'x3', { agentId: 'sub1', taskId: 't2' });
    expect((await runHook('pause-gate.mjs', pre('Edit', { agent_id: 'x3' }))).stdout).toBe('');
    writeState('pg', { agentId: 'a1' });
    routes['GET /api/agents/sub1'] = () => [200, agent({ id: 'sub1', pausedAt: T })];
    expect(
      (await runHook('pause-gate.mjs', pre('Edit', { agent_id: 'x3' }))).json.hookSpecificOutput.permissionDecision,
    ).toBe('deny');
    expect(requests.some((r) => r.url === '/api/agents/a1')).toBe(false);
  });
});

describe('pause / stop in the other hooks', () => {
  it('prompt-context puts the PAUSED line first from the heartbeat answer', async () => {
    writeState('pc', { agentId: 'a1', projectId: 'p1', agentName: 'claude-code-pc' });
    routes['POST /api/agents/a1/heartbeat'] = () => [
      200,
      heartbeatBody({ paused: true, pausedAt: T, pausedBy: 'Karol' }),
    ];
    routes['GET /api/agents/a1/inbox'] = () => [200, { unread: 0, latest: null }];
    const res = await runHook('prompt-context.mjs', {
      session_id: 'pc',
      hook_event_name: 'UserPromptSubmit',
      prompt: 'go',
    });
    expect(res.json.hookSpecificOutput.additionalContext).toMatch(/^AWM: PAUSED by Karol\. Do not start/);
    expect(readState('pc').agentControls.a1.control).toMatchObject({ paused: true });
  });

  it('capture-state records agentControl of a result, and clears it when absent', async () => {
    writeState('cs', { agentId: 'a1' });
    const call = (structuredContent) =>
      runHook('capture-state.mjs', {
        session_id: 'cs',
        hook_event_name: 'PostToolUse',
        tool_name: 'mcp__plugin_awm_awm__read_messages',
        tool_input: { agentId: 'a1' },
        tool_response: { content: [], structuredContent },
      });
    await call({ messages: [], agentControl: { stopRequested: true, stopReason: 'enough' } });
    expect(readState('cs').agentControls.a1.control).toMatchObject({ stopRequested: true, stopReason: 'enough' });
    await call({ messages: [] });
    expect(readState('cs').agentControls.a1.control).toBeNull();
  });

  it('push-gate denies a push while the cached control says paused, in any gate mode', async () => {
    writeState('pu', { agentId: 'a1', agentControls: { a1: { control: PAUSED, checkedAt: T } } });
    const res = await runHook('push-gate.mjs', {
      session_id: 'pu',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'git push' },
    });
    expect(res.json.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(requests).toHaveLength(0);
  });

  it('stop-reminder never blocks a paused agent', async () => {
    writeState('sr', { agentId: 'a1', taskId: 't1' });
    routes['POST /api/agents/a1/heartbeat'] = () => [200, heartbeatBody({ paused: true, pausedAt: T })];
    const res = await runHook('stop-reminder.mjs', {
      session_id: 'sr',
      hook_event_name: 'Stop',
      stop_hook_active: false,
    });
    expect(res.stdout).toBe('');
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual(['POST /api/agents/a1/heartbeat']);
  });

  it('stop-reminder releases the open tasks with a note and acknowledges a stop request', async () => {
    writeState('st', { agentId: 'a1', projectId: 'p1', taskId: 't1', taskTitle: 'Build' });
    routes['POST /api/agents/a1/heartbeat'] = () => [
      200,
      heartbeatBody({ stopRequested: true, stopRequestedAt: T, stopReason: 'enough' }),
    ];
    routes['GET /api/projects/p1/tasks?agent=a1&status=todo,in_progress,blocked'] = () => [
      200,
      [{ id: 't1' }, { id: 't2' }],
    ];
    routes['POST /api/tasks/t1/release'] = () => [200, { taskId: 't1', status: 'todo' }];
    routes['POST /api/tasks/t2/release'] = () => [409, { error: 'Task is not assigned to you' }];
    routes['POST /api/agents/a1/stop-ack'] = () => [204, undefined];
    const res = await runHook('stop-reminder.mjs', {
      session_id: 'st',
      hook_event_name: 'Stop',
      stop_hook_active: false,
    });
    expect(res.stdout).toBe('');
    const release = requests.find((r) => r.url === '/api/tasks/t1/release');
    expect(release.headers['x-awm-agent-id']).toBe('a1');
    expect(release.body.note).toContain('Stopped by a human on the board: enough');
    expect(requests.find((r) => r.url === '/api/agents/a1/stop-ack').body).toEqual({ releasedTaskIds: ['t1'] });
    expect(readState('st').taskId).toBeUndefined();
  });
});
