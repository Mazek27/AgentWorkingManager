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
  saveSubagent,
  saveSubagentCredential,
  secretPatch,
  setCurrentSession,
  statePath,
} from '../hooks/scripts/lib.mjs';
import { argv } from './helpers/command.mjs';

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

function runHook(name, payload, env = {}) {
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
        ...env,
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

  it('a re-fired SubagentStart of a step subagent reopens its earlier step instead of creating a second (AWM-538)', async () => {
    saveState('sStep', { ...main, agentName: 'claude-code-sstep', taskId: 't1' });
    let created = 0;
    routes['POST /api/tasks/t1/subtasks'] = () => {
      created++;
      return [201, [{ id: `st${created}` }]];
    };
    routes['POST /api/agents/register'] = () => [
      200,
      { agentId: 'aStep', projectId: 'p1', projectName: 'proj', credential: 'issued', agentSecret: 'sec-step' },
    ];
    const start = {
      session_id: 'sStep',
      hook_event_name: 'SubagentStart',
      agent_id: 'agent-step1',
      agent_type: 'Explore',
    };
    const first = await runHook('subagent-lifecycle.mjs', start);
    expect(first.hookSpecificOutput.additionalContext).toContain('subtask #st1');
    await runHook('subagent-lifecycle.mjs', {
      session_id: 'sStep',
      hook_event_name: 'SubagentStop',
      agent_id: 'agent-step1',
      agent_type: 'Explore',
      last_assistant_message: 'done',
    });
    requests = [];
    const again = await runHook('subagent-lifecycle.mjs', start);
    expect(created).toBe(1);
    expect(requests.some((r) => r.url === '/api/tasks/t1/subtasks')).toBe(false);
    expect(requests.some((r) => r.method === 'PATCH' && r.url === '/api/subtasks/st1')).toBe(true);
    expect(again.hookSpecificOutput.additionalContext).toContain('subtask #st1');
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
    expect(next?.hookSpecificOutput.additionalContext ?? '').not.toContain('credential changed');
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

// AWM-545: a subagent either gets its OWN `<agentId>.<secret>` from SubagentStart, or an explicit "no identity"
// context; never the parent's bare agentId and never the half-way state (no identity, but told to call add_note).
describe('SubagentStart: an own credential or an explicit no-identity context (AWM-545)', () => {
  const NO_ID =
    'You have no AWM identity in this run: do not call AWM tools (they will fail with 403); report progress and results to your parent in your final message.';
  const SUB = 'agent-0123456789abcdef';
  /** Every `agentId <x>` the context names. */
  const agentIdsIn = (ctx) => [...ctx.matchAll(/agentId ([A-Za-z0-9_.-]+)/g)].map((m) => m[1]);
  const ctxOf = (out) => (out?.hookSpecificOutput ? out.hookSpecificOutput.additionalContext : '');
  /** The session's agent (with its secret unless `over` drops it) on task t1. */
  const session = (sid, over = {}) =>
    saveState(sid, {
      agentId: 'aMain',
      agentSecret: 'sec-main',
      projectId: 'p1',
      projectName: 'proj',
      agentName: `claude-code-${sid}`,
      taskId: 't1',
      taskTitle: 'Build plugin',
      ...over,
    });
  const preTool = (sid, toolUseId, toolInput, over = {}) =>
    runHook('subagent-lifecycle.mjs', {
      session_id: sid,
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_use_id: toolUseId,
      tool_input: toolInput,
      ...over,
    });
  const start = (sid, agentId, agentType, env) =>
    runHook(
      'subagent-lifecycle.mjs',
      { session_id: sid, hook_event_name: 'SubagentStart', agent_id: agentId, agent_type: agentType },
      env,
    );
  /** Numbered step subtasks of t1 (POST + PATCH). */
  function stepRoutes() {
    let created = 0;
    routes['POST /api/tasks/t1/subtasks'] = (body) => {
      created += 1;
      return [201, [{ id: `st${created}`, taskId: 't1', title: body.titles[0], status: 'todo' }]];
    };
    for (let k = 1; k <= 10; k += 1) routes[`PATCH /api/subtasks/st${k}`] = () => [200, { id: `st${k}` }];
  }
  /** Register answers one issued credential per call: aSub1.sec-1, aSub2.sec-2, ... */
  function issuingRegister() {
    let n = 0;
    routes['POST /api/agents/register'] = () => {
      n += 1;
      return [
        200,
        { agentId: `aSub${n}`, projectId: 'p1', projectName: 'proj', credential: 'issued', agentSecret: `sec-${n}` },
      ];
    };
  }
  /** The contract for a subagent without a credential: the sentence, no agentId, no AWM write instruction. */
  function expectNoIdentity(ctx) {
    expect(ctx).toContain(NO_ID);
    expect(agentIdsIn(ctx)).toEqual([]);
    expect(ctx).not.toContain('agentId');
    expect(ctx).not.toContain('add_note');
    expect(ctx).not.toContain('add_links');
    expect(ctx).not.toContain('aMain');
  }

  describe('every registered subagent names its own credential', () => {
    it('a burst of 3 unmarked subagents each gets its own agentId.secret in additionalContext', async () => {
      session('b3');
      stepRoutes();
      issuingRegister();
      for (const n of [1, 2, 3])
        await preTool('b3', `toolu_${n}`, { prompt: `Look at part ${n}`, description: 'd', subagent_type: 'Explore' });
      const outs = await Promise.all(['agent-u1', 'agent-u2', 'agent-u3'].map((id) => start('b3', id, 'Explore')));
      const creds = outs.map((out) => agentIdsIn(ctxOf(out)));
      for (const ids of creds) expect(ids).toHaveLength(1);
      expect(creds.flat().sort()).toEqual(['aSub1.sec-1', 'aSub2.sec-2', 'aSub3.sec-3']);
      for (const out of outs) expect(ctxOf(out)).not.toContain('aMain');
    });

    it('a burst of 3 delegated subagents of one type (ambiguous binding) each gets its own agentId.secret', async () => {
      session('d3', { taskId: undefined, taskTitle: undefined });
      issuingRegister();
      for (const n of [1, 2, 3])
        await preTool('d3', `toolu_${n}`, {
          prompt: `AWM-Delegate: task=task${n} role=implementer\nDo part ${n}`,
          description: 'd',
          subagent_type: 'general-purpose',
        });
      const outs = await Promise.all(
        ['agent-d1', 'agent-d2', 'agent-d3'].map((id) => start('d3', id, 'general-purpose')),
      );
      const creds = outs.map((out) => agentIdsIn(ctxOf(out)));
      for (const ids of creds) expect(ids).toHaveLength(1);
      expect(creds.flat().sort()).toEqual(['aSub1.sec-1', 'aSub2.sec-2', 'aSub3.sec-3']);
    });

    it('withheld with a secret saved for this subagent: the saved one, never the bare id', async () => {
      session('w2');
      stepRoutes();
      saveSubagentCredential('w2', SUB, {
        agentId: 'aSubW',
        agentName: 'claude-code-w2/sub-01234567',
        agentSecret: 'sec-saved',
      });
      routes['POST /api/agents/register'] = () => [
        200,
        { agentId: 'aSubW', projectId: 'p1', projectName: 'proj', credential: 'withheld' },
      ];
      const out = await start('w2', SUB, 'Explore');
      expect(requests.find((r) => r.url === '/api/agents/register').headers['x-awm-agent-secret']).toBe('sec-saved');
      expect(agentIdsIn(ctxOf(out))).toEqual(['aSubW.sec-saved']);
    });
  });

  describe('no credential: the explicit no-identity context, no half-way state', () => {
    it.each([500, 503, 403, 409])(
      'register answers %i on an unmarked step: no-identity sentence, no agentId, no add_note',
      async (status) => {
        session(`rf${status}`);
        stepRoutes();
        routes['POST /api/agents/register'] = () => [status, { error: 'boom' }];
        const out = await start(`rf${status}`, SUB, 'Explore');
        expectNoIdentity(ctxOf(out));
      },
    );

    it('register fails for a delegated subtask: no-identity sentence instead of "use subtaskId ... for add_note"', async () => {
      session('rfs', { taskId: undefined, taskTitle: undefined });
      routes['PATCH /api/subtasks/st9'] = () => [200, { id: 'st9' }];
      routes['POST /api/agents/register'] = () => [500, { error: 'boom' }];
      await preTool('rfs', 'toolu_s', {
        prompt: 'AWM-Delegate: task=t9 subtask=st9 role=implementer\nDo the step',
        description: 'd',
        subagent_type: 'awm:implementer',
      });
      const out = await start('rfs', SUB, 'awm:implementer');
      expectNoIdentity(ctxOf(out));
    });

    it('server unreachable for a delegated own task: no-identity sentence instead of "claim_task it"', async () => {
      session('rfn', { taskId: undefined, taskTitle: undefined });
      await preTool('rfn', 'toolu_n', {
        prompt: 'AWM-Delegate: task=t9 role=implementer\nRun the ticket',
        description: 'd',
        subagent_type: 'awm:orchestrator',
      });
      // Nothing listens on port 1: register fails with a network error.
      const out = await start('rfn', SUB, 'awm:orchestrator', { AWM_URL: 'http://127.0.0.1:1' });
      const ctx = ctxOf(out);
      expectNoIdentity(ctx);
      expect(ctx).not.toContain('claim_task');
    });

    it('register answers withheld and no secret is saved: no-identity sentence, not the bare agentId', async () => {
      session('w1');
      stepRoutes();
      routes['POST /api/agents/register'] = () => [
        200,
        { agentId: 'aSubW', projectId: 'p1', projectName: 'proj', credential: 'withheld' },
      ];
      const out = await start('w1', SUB, 'Explore');
      const ctx = ctxOf(out);
      expectNoIdentity(ctx);
      expect(ctx).not.toContain('aSubW');
    });
  });

  describe('parentAgentId: the subagent is registered under the agent that started it (AWM-607)', () => {
    const registerBodies = () => requests.filter((r) => r.url === '/api/agents/register').map((r) => r.body);

    it('a top-level subagent names the session agent (plain id, never the credential)', async () => {
      session('pa1');
      stepRoutes();
      issuingRegister();
      await start('pa1', SUB, 'Explore');
      expect(registerBodies()).toEqual([expect.objectContaining({ parentAgentId: 'aMain' })]);
    });

    it('a nested subagent names the mapped subagent that spawned it', async () => {
      session('pa2');
      issuingRegister();
      saveSubagent('pa2', 'aparent07', {
        agentId: 'aSubP',
        agentSecret: 'sec-p',
        agentName: 'claude-code-pa2/sub-aparent0',
        taskId: 't7',
        subtaskId: null,
        delegated: true,
        verified: true,
      });
      await preTool(
        'pa2',
        'toolu_n',
        { prompt: 'AWM-Delegate: task=t8 role=implementer\nDo it', description: 'd', subagent_type: 'general-purpose' },
        { agent_id: 'aparent07' },
      );
      await start('pa2', SUB, 'general-purpose');
      expect(registerBodies()).toEqual([expect.objectContaining({ parentAgentId: 'aSubP' })]);
    });

    it('a parent the board rejects (400) registers again without it: the subagent keeps its identity', async () => {
      session('pa3');
      stepRoutes();
      routes['POST /api/agents/register'] = (body) =>
        body.parentAgentId
          ? [400, { error: 'parentAgentId aMain is not an agent of this project' }]
          : [
              200,
              { agentId: 'aSub1', projectId: 'p1', projectName: 'proj', credential: 'issued', agentSecret: 'sec-1' },
            ];
      const out = await start('pa3', SUB, 'Explore');
      expect(registerBodies().map((b) => b.parentAgentId)).toEqual(['aMain', undefined]);
      expect(agentIdsIn(ctxOf(out))).toEqual(['aSub1.sec-1']);
    });
  });

  describe('light agents acting as the parent (inbox-digest, board-review)', () => {
    for (const type of ['awm:inbox-digest', 'awm:board-review', 'awm:reviewer']) {
      it(`${type}: the parent's full credential when its secret is in the hook state`, async () => {
        session('lk');
        const out = await start('lk', SUB, type);
        expect(agentIdsIn(ctxOf(out))).toEqual(['aMain.sec-main']);
      });

      it(`${type}: no agentId (the no-identity sentence) when the parent's secret is unknown`, async () => {
        session('lu', { agentSecret: undefined });
        const out = await start('lu', SUB, type);
        const ctx = ctxOf(out);
        expect(ctx).toContain(NO_ID);
        expect(agentIdsIn(ctx)).toEqual([]);
        expect(ctx).not.toContain('aMain');
      });
    }

    it("spawned by a mapped subagent: that subagent's full credential, or no agentId when its secret is unknown", async () => {
      const parent = {
        agentName: 'claude-code-ln/sub-aparent0',
        taskId: 't2',
        subtaskId: null,
        delegated: true,
        verified: true,
      };
      session('ln');
      saveSubagent('ln', 'aparent01', { ...parent, agentId: 'aOrch', agentSecret: 'sec-o' });
      await preTool(
        'ln',
        'toolu_k',
        { prompt: 'Digest the inbox', description: 'd', subagent_type: 'awm:inbox-digest' },
        { agent_id: 'aparent01' },
      );
      const known = await start('ln', 'adigest01', 'awm:inbox-digest');
      expect(agentIdsIn(ctxOf(known))).toEqual(['aOrch.sec-o']);

      session('lm');
      saveSubagent('lm', 'aparent02', { ...parent, agentId: 'aOrch2' });
      await preTool(
        'lm',
        'toolu_m',
        { prompt: 'Digest the inbox', description: 'd', subagent_type: 'awm:inbox-digest' },
        { agent_id: 'aparent02' },
      );
      const unknown = await start('lm', 'adigest02', 'awm:inbox-digest');
      const ctx = ctxOf(unknown);
      expect(ctx).toContain(NO_ID);
      expect(agentIdsIn(ctx)).toEqual([]);
      expect(ctx).not.toContain('aOrch2');
    });
  });
});
