// Agent credentials: the secret of a register answer is kept in the session state and sent as x-awm-agent-secret;
// the SessionStart context hands the model the compound `<agentId>.<secret>`. An old server (no fields) changes nothing.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ANCESTOR_HEARTBEAT_MS,
  agentCredentialOf,
  agentHeaders,
  agentLiveness,
  ancestorAgentIds,
  ensureRegistered,
  heartbeatAncestors,
  loadState,
  plainAgentId,
  registerSession,
  saveState,
  saveSubagentCredential,
  secretPatch,
  setCurrentSession,
  statePath,
} from '../hooks/scripts/lib.mjs';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'scripts');

let server;
let fakeUrl;
let routes;
let requests;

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

let awmHome;
beforeEach(() => {
  routes = {};
  requests = [];
  awmHome = mkdtempSync(join(tmpdir(), 'awm-secret-test-'));
  const saved = { ...process.env };
  Object.assign(process.env, {
    AWM_HOME: awmHome,
    AWM_URL: fakeUrl,
    AWM_TOKEN: '',
    AWM_DEBUG: '',
    AWM_AGENT_ID: '',
    AWM_AGENT_SECRET: '',
  });
  return () => {
    for (const k of ['AWM_HOME', 'AWM_URL', 'AWM_TOKEN', 'AWM_DEBUG', 'AWM_AGENT_ID', 'AWM_AGENT_SECRET']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(awmHome, { recursive: true, force: true });
  };
});

const identity = { name: 'proj', rootPath: '/w/proj', repoUrl: '' };

describe('plainAgentId', () => {
  it('strips the secret of a compound credential and leaves a plain id alone', () => {
    expect(plainAgentId('abc123.s3cr3t')).toBe('abc123');
    expect(plainAgentId('abc123')).toBe('abc123');
    expect(plainAgentId('')).toBe('');
    expect(plainAgentId(undefined)).toBeUndefined();
  });
});

describe('worker mode (AWM_AGENT_ID)', () => {
  it('adopts a compound AWM_AGENT_ID as the plain id plus its secret', async () => {
    process.env.AWM_AGENT_ID = 'aWork.sec-w';
    routes['POST /api/agents/aWork/heartbeat'] = () => [200, { paused: false, stopRequested: false }];
    const r = await ensureRegistered({ session_id: 'sWork', cwd: awmHome }, loadState('sWork'));
    expect(r).toMatchObject({ status: 'kept', agentId: 'aWork', adopted: true });
    expect(requests[0].headers['x-awm-agent-secret']).toBe('sec-w');
    expect(loadState('sWork')).toMatchObject({ agentId: 'aWork', agentSecret: 'sec-w' });
    expect(agentHeaders('aWork')).toEqual({ 'x-awm-agent-id': 'aWork', 'x-awm-agent-secret': 'sec-w' });
  });
});

describe('registerSession and the stored secret', () => {
  it('stores an issued secret in a 0600 state file and sends it in agentHeaders', async () => {
    routes['POST /api/agents/register'] = () => [
      200,
      {
        agentId: 'aIssued',
        projectId: 'p1',
        projectName: 'proj',
        agentSecret: 'sec-1',
        agentCredential: 'aIssued.sec-1',
        credential: 'issued',
      },
    ];
    const reg = await registerSession('sIssued', 'proj', identity);
    expect(reg.status).toBe('registered');
    expect(loadState('sIssued').agentSecret).toBe('sec-1');
    expect(statSync(statePath('sIssued')).mode & 0o777).toBe(0o600);
    expect(agentHeaders('aIssued')).toEqual({ 'x-awm-agent-id': 'aIssued', 'x-awm-agent-secret': 'sec-1' });
    expect(agentHeaders('aIssued.sec-1')).toEqual({ 'x-awm-agent-id': 'aIssued', 'x-awm-agent-secret': 'sec-1' });
    expect(agentCredentialOf('aIssued')).toBe('aIssued.sec-1');
  });

  it('presents the stored secret on re-registration and keeps it on kept / withheld', async () => {
    saveState('sKept', { agentId: 'aKept', agentSecret: 'sec-k' });
    routes['POST /api/agents/register'] = () => [
      200,
      { agentId: 'aKept', projectId: 'p1', projectName: 'proj', credential: 'kept' },
    ];
    await registerSession('sKept', 'proj', identity);
    expect(requests[0].headers['x-awm-agent-secret']).toBe('sec-k');
    expect(loadState('sKept').agentSecret).toBe('sec-k');

    routes['POST /api/agents/register'] = () => [
      200,
      { agentId: 'aKept', projectId: 'p1', projectName: 'proj', credential: 'withheld' },
    ];
    await registerSession('sKept', 'proj', identity);
    expect(loadState('sKept').agentSecret).toBe('sec-k');
  });

  it('replaces the stored secret when the server issues a new one', async () => {
    saveState('sNew', { agentId: 'aNew', agentSecret: 'old' });
    routes['POST /api/agents/register'] = () => [
      200,
      { agentId: 'aNew', projectId: 'p1', projectName: 'proj', agentSecret: 'fresh', credential: 'issued' },
    ];
    await registerSession('sNew', 'proj', identity);
    expect(loadState('sNew').agentSecret).toBe('fresh');
  });

  it('an old server (no credential fields) stores no secret and sends no secret header', async () => {
    routes['POST /api/agents/register'] = () => [200, { agentId: 'aOld', projectId: 'p1', projectName: 'proj' }];
    await registerSession('sOld', 'proj', identity);
    expect(loadState('sOld').agentSecret).toBeUndefined();
    expect(requests[0].headers['x-awm-agent-secret']).toBeUndefined();
    expect(agentHeaders('aOld')).toEqual({ 'x-awm-agent-id': 'aOld' });
    expect(agentCredentialOf('aOld')).toBe('aOld');
  });

  it('secretPatch: issued stores, kept / withheld / absent do not', () => {
    expect(secretPatch({ agentSecret: 's', credential: 'issued' })).toEqual({ agentSecret: 's' });
    expect(secretPatch({ agentSecret: 's' })).toEqual({ agentSecret: 's' });
    expect(secretPatch({ credential: 'kept' })).toEqual({});
    expect(secretPatch({ credential: 'withheld' })).toEqual({});
    expect(secretPatch({})).toEqual({});
  });

  it('the heartbeat sends the secret', async () => {
    saveState('sBeat', { agentId: 'aBeat', agentSecret: 'sec-b' });
    routes['POST /api/agents/aBeat/heartbeat'] = () => [204];
    expect(await agentLiveness('aBeat.sec-b')).toBe('live');
    expect(requests[0].url).toBe('/api/agents/aBeat/heartbeat');
    expect(requests[0].headers['x-awm-agent-secret']).toBe('sec-b');
  });

  it('a script without a session finds the secret in the session states', () => {
    mkdirSync(join(awmHome, 'sessions'), { recursive: true });
    writeFileSync(
      join(awmHome, 'sessions', 'other.json'),
      JSON.stringify({ agentId: 'aScan', agentSecret: 'sec-scan' }),
    );
    expect(agentHeaders('aScan')).toEqual({ 'x-awm-agent-id': 'aScan', 'x-awm-agent-secret': 'sec-scan' });
  });
});

function runHook(name, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(SCRIPTS, name)], {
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
    child.on('close', () => resolve(stdout.trim() ? JSON.parse(stdout) : null));
    child.stdin.end(JSON.stringify(payload));
  });
}

describe('SessionStart context', () => {
  const route = (extra) => {
    routes['GET /api/projects'] = () => [200, [{ id: 'p1', name: 'x', rootPath: '/w/x' }]];
    routes['GET /api/meta'] = () => [200, {}];
    routes['POST /api/agents/register'] = () => [
      200,
      { agentId: 'aCtx', projectId: 'p1', projectName: 'x', claimableTasks: [], ...extra },
    ];
  };

  it('gives the compound <agentId>.<secret> when a credential was issued', async () => {
    route({ agentSecret: 'sec-ctx', agentCredential: 'aCtx.sec-ctx', credential: 'issued' });
    const out = await runHook('session-start.mjs', { session_id: 'sctx', cwd: '/w/x' });
    const ctx = out.hookSpecificOutput.additionalContext;
    expect(ctx).toContain('(agentId aCtx.sec-ctx, projectId p1)');
    expect(ctx).toContain('never share it with other agents');
    expect(loadState('sctx').agentId).toBe('aCtx');
  });

  it('an old server keeps the plain agentId line', async () => {
    route({});
    const out = await runHook('session-start.mjs', { session_id: 'sctx2', cwd: '/w/x' });
    const ctx = out.hookSpecificOutput.additionalContext;
    // The protocol lines always explain agentCredential, so check the registration line only.
    const line = ctx.split('\n').find((l) => l.includes('You are registered on the AWM board'));
    expect(line).toContain('(agentId aCtx, projectId p1)');
    expect(line).not.toContain('credential');
    expect(ctx).not.toContain('aCtx.');
  });
});

describe('subagent credentials survive a resumed background subagent (AWM-534)', () => {
  const SUB = 'agent-a6a3553047284fa6f';
  const main = { agentId: 'aMain', agentSecret: 'sec-main', projectId: 'p1', projectName: 'proj' };

  it('a second SubagentStart of the same agent presents the saved secret and keeps it (kept)', async () => {
    saveState('sResume', { ...main, agentName: 'claude-code-sresum' });
    let calls = 0;
    routes['POST /api/agents/register'] = () => {
      calls++;
      return calls === 1
        ? [200, { agentId: 'aSub', projectId: 'p1', projectName: 'proj', credential: 'issued', agentSecret: 'sec-sub' }]
        : [200, { agentId: 'aSub', projectId: 'p1', projectName: 'proj', credential: 'kept' }];
    };
    const delegated = {
      prompt: 'AWM-Delegate: task=t9 role=implementer\nRun the ticket',
      description: 'Run ticket',
      subagent_type: 'awm:orchestrator',
    };
    await runHook('subagent-lifecycle.mjs', {
      session_id: 'sResume',
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_use_id: 'toolu_r1',
      tool_input: delegated,
    });
    const first = await runHook('subagent-lifecycle.mjs', {
      session_id: 'sResume',
      hook_event_name: 'SubagentStart',
      agent_id: SUB,
      agent_type: 'awm:orchestrator',
    });
    expect(first.hookSpecificOutput.additionalContext).toContain('agentId aSub.sec-sub');
    const reg1 = requests.filter((r) => r.url === '/api/agents/register');
    expect(reg1).toHaveLength(1);
    expect(reg1[0].headers['x-awm-agent-secret']).toBeUndefined();
    expect(reg1[0].body.name).toBe('claude-code-sresum/sub-a6a35530');
    const credsFile = join(awmHome, 'sessions', 'sResume.creds', `${SUB}.json`);
    expect(statSync(credsFile).mode & 0o777).toBe(0o600);

    // the background orchestrator ends its turn (SubagentStop forgets the delegated mapping) ...
    await runHook('subagent-lifecycle.mjs', {
      session_id: 'sResume',
      hook_event_name: 'SubagentStop',
      agent_id: SUB,
      agent_type: 'awm:orchestrator',
      last_assistant_message: 'waiting for the implementer',
    });
    expect(statSync(credsFile).isFile()).toBe(true);

    // ... and Claude Code starts it again for a task notification: SubagentStart fires again for the same agent id
    requests = [];
    const again = await runHook('subagent-lifecycle.mjs', {
      session_id: 'sResume',
      hook_event_name: 'SubagentStart',
      agent_id: SUB,
      agent_type: 'awm:orchestrator',
    });
    const reg2 = requests.filter((r) => r.url === '/api/agents/register');
    expect(reg2).toHaveLength(1);
    expect(reg2[0].headers['x-awm-agent-secret']).toBe('sec-sub');
    expect(reg2[0].body.name).toBe('claude-code-sresum/sub-a6a35530');
    // kept: the context still names the same credential
    expect(again.hookSpecificOutput.additionalContext).toContain('agentId aSub.sec-sub');
  });

  it('the next prompt names the new credential when a hook re-registration replaced the stored secret', async () => {
    saveState('sRot', { agentId: 'aRot', agentSecret: 'old', projectId: 'p1', projectName: 'proj' });
    routes['POST /api/agents/aRot/heartbeat'] = () => [404, { error: 'Agent not found: aRot' }];
    routes['GET /api/projects'] = () => [200, [{ id: 'p1', name: 'proj', rootPath: awmHome }]];
    routes['POST /api/agents/register'] = () => [
      200,
      { agentId: 'aRot', projectId: 'p1', projectName: 'proj', credential: 'issued', agentSecret: 'fresh' },
    ];
    const out = await runHook('prompt-context.mjs', { session_id: 'sRot', cwd: awmHome, prompt: 'go' });
    const ctx = out.hookSpecificOutput.additionalContext;
    expect(ctx).toContain('your agent credential changed');
    expect(ctx).toContain('pass agentId aRot.fresh');
    expect(loadState('sRot')).toMatchObject({ agentSecret: 'fresh' });
    expect(loadState('sRot').credentialChanged).toBeUndefined();

    // once only: the next prompt (agent live again) has no such line
    routes['POST /api/agents/aRot/heartbeat'] = () => [200, { paused: false, stopRequested: false }];
    const next = await runHook('prompt-context.mjs', { session_id: 'sRot', cwd: awmHome, prompt: 'go on' });
    expect(next.hookSpecificOutput.additionalContext).not.toContain('credential changed');
  });

  it('a kept registration never flags a changed credential', async () => {
    saveState('sSame', { agentId: 'aSame', agentSecret: 'same' });
    routes['POST /api/agents/register'] = () => [
      200,
      { agentId: 'aSame', projectId: 'p1', projectName: 'proj', credential: 'kept' },
    ];
    await registerSession('sSame', 'proj', identity);
    expect(loadState('sSame').credentialChanged).toBeUndefined();
  });
});

describe('mechanical heartbeat of the agents waiting on a subagent (AWM-534)', () => {
  const ORCH = 'a6a3553047284fa6f';
  const IMPL = 'ae70dd3a96e99a733';
  /** A session transcript dir with the implementer's Claude Code meta naming the orchestrator as its parent. */
  function layout(sid) {
    const dir = join(awmHome, 'claude-project');
    mkdirSync(join(dir, sid, 'subagents'), { recursive: true });
    writeFileSync(
      join(dir, sid, 'subagents', `agent-${IMPL}.meta.json`),
      JSON.stringify({ agentType: 'awm:implementer', parentAgentId: ORCH, toolUseId: 'toolu_x' }),
    );
    return { session_id: sid, agent_id: IMPL, transcript_path: join(dir, `${sid}.jsonl`) };
  }

  it('heartbeats the orchestrator (mapping gone, credential saved) and the session agent, at most every 3 min', async () => {
    const input = layout('sBeat2');
    setCurrentSession('sBeat2');
    saveState('sBeat2', { agentId: 'aMain2', agentSecret: 'sec-m2' });
    saveSubagentCredential('sBeat2', ORCH, { agentId: 'aOrch', agentName: 'x/sub-a6a35530', agentSecret: 'sec-o' });
    routes['POST /api/agents/aOrch/heartbeat'] = () => [200, { paused: false, stopRequested: false }];
    routes['POST /api/agents/aMain2/heartbeat'] = () => [200, { paused: false, stopRequested: false }];
    expect(ancestorAgentIds(input, loadState('sBeat2'))).toEqual(['aOrch', 'aMain2']);

    const t0 = Date.now();
    expect(await heartbeatAncestors(input, loadState('sBeat2'), t0)).toEqual(['aOrch', 'aMain2']);
    const beats = requests.filter((r) => r.url.endsWith('/heartbeat'));
    expect(beats.map((r) => [r.url, r.headers['x-awm-agent-secret']]).sort()).toEqual([
      ['/api/agents/aMain2/heartbeat', 'sec-m2'],
      ['/api/agents/aOrch/heartbeat', 'sec-o'],
    ]);
    // a 20-minute implementer run: one heartbeat per parent every ANCESTOR_HEARTBEAT_MS, never 9+ min of silence
    expect(await heartbeatAncestors(input, loadState('sBeat2'), t0 + 60_000)).toEqual([]);
    expect(await heartbeatAncestors(input, loadState('sBeat2'), t0 + ANCESTOR_HEARTBEAT_MS + 1)).toEqual([
      'aOrch',
      'aMain2',
    ]);
    setCurrentSession('');
  });

  it('outside a subagent nothing is heartbeated', async () => {
    expect(ancestorAgentIds({ session_id: 'sTop' }, { agentId: 'aTop' })).toEqual([]);
    expect(await heartbeatAncestors({ session_id: 'sTop' }, { agentId: 'aTop' })).toEqual([]);
  });

  it('pause-gate sends the heartbeat on a tool call of the implementer', async () => {
    const input = layout('sGate');
    saveState('sGate', { agentId: 'aMain3', agentSecret: 'sec-m3' });
    saveSubagentCredential('sGate', ORCH, { agentId: 'aOrch3', agentName: 'x/sub-a6a35530', agentSecret: 'sec-o3' });
    routes['POST /api/agents/aOrch3/heartbeat'] = () => [200, { paused: false, stopRequested: false }];
    routes['POST /api/agents/aMain3/heartbeat'] = () => [200, { paused: false, stopRequested: false }];
    await runHook('pause-gate.mjs', { ...input, hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: awmHome });
    const beats = requests.filter((r) => r.url.endsWith('/heartbeat'));
    expect(beats.map((r) => [r.url, r.headers['x-awm-agent-secret']]).sort()).toEqual([
      ['/api/agents/aMain3/heartbeat', 'sec-m3'],
      ['/api/agents/aOrch3/heartbeat', 'sec-o3'],
    ]);
  });
});
