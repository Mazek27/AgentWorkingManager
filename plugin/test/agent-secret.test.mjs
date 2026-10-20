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
  agentCredentialOf,
  agentHeaders,
  agentLiveness,
  ensureRegistered,
  loadState,
  plainAgentId,
  registerSession,
  saveState,
  secretPatch,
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
