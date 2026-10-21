import {
  AGENT_SECRET_RE,
  type AgentAuthMode,
  type Meta,
  type RegisterAgentResult,
  type RegisterWorkerResult,
  type RotateAgentSecretResult,
} from '@awm/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { AUTH_OFF, type AuthConfig } from '../auth/config.js';
import { apiCall, type CliContext } from '../cli/client.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { agentAuthLogLine, agentAuthModeFromEnv } from '../server.js';
import { AGENT_AUTH_REMEDY } from '../services/agent-auth.js';
import { hashAgentSecret } from '../services/agent-credentials.js';
import { createServices, type Services } from '../services/index.js';
import { splitBearerAgentCredential } from './agent-credentials.js';

const TOKEN = 'test-token-abcdefghijklmnop';
const tokenAuth: AuthConfig = { token: TOKEN, source: 'flag', requireLoopback: false };

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

interface Setup {
  app: Hono;
  services: Services;
  sqlite: ReturnType<typeof openDb>['sqlite'];
  events: unknown[];
  lines: Record<string, unknown>[];
  req: (
    path: string,
    init?: { method?: string; body?: unknown; headers?: Record<string, string> },
  ) => Promise<Response>;
}

function makeApp(mode: AgentAuthMode, auth: AuthConfig = AUTH_OFF): Setup {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  const events: unknown[] = [];
  bus.subscribe((e) => events.push(e));
  const lines: Record<string, unknown>[] = [];
  const services = createServices(db, bus, {
    agentAuth: { mode, log: { warn: (msg, fields) => lines.push({ msg, ...fields }) } },
  });
  const mcp = createMcpHandler(services);
  const app = createApp({
    services,
    bus,
    mcp,
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    auth,
    isLoopbackPeer: () => false,
    clientIp: () => '192.0.2.5',
  });
  cleanup.push(async () => {
    await mcp.close();
    sqlite.close();
  });
  const req: Setup['req'] = (path, init = {}) =>
    Promise.resolve(
      app.request(path, {
        method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
        headers: {
          host: 'localhost:4000',
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...init.headers,
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }),
    );
  return { app, services, sqlite, events, lines, req };
}

const registerRest = async (
  s: Setup,
  name = 'bot',
  headers: Record<string, string> = {},
): Promise<RegisterAgentResult> => {
  const res = await s.req('/api/agents/register', { body: { name, project: 'demo' }, headers });
  expect(res.status).toBe(200);
  return (await res.json()) as RegisterAgentResult;
};

describe('AWM_AGENT_AUTH', () => {
  it('parses off / warn / on (default warn) and refuses anything else', () => {
    expect(agentAuthModeFromEnv(undefined)).toBe('warn');
    expect(agentAuthModeFromEnv(' ')).toBe('warn');
    expect(agentAuthModeFromEnv('ON')).toBe('on');
    expect(agentAuthModeFromEnv('off')).toBe('off');
    expect(() => agentAuthModeFromEnv('strict')).toThrow('Invalid AWM_AGENT_AUTH="strict": use off, warn or on');
    expect(agentAuthLogLine('off')).toMatch(/^WARNING agent auth: off/);
    expect(agentAuthLogLine('warn')).toMatch(/^agent auth: warn/);
    expect(agentAuthLogLine('on')).toMatch(/^agent auth: on/);
  });

  it('reports the mode as features.agentAuth on /api/meta and /api/health', async () => {
    for (const mode of ['off', 'warn', 'on'] as const) {
      const s = makeApp(mode);
      expect(((await (await s.req('/api/meta')).json()) as Meta).features?.agentAuth).toBe(mode);
      expect(((await (await s.req('/api/health')).json()) as Meta).features?.agentAuth).toBe(mode);
    }
  });
});

describe('REST register: issue / keep / withhold', () => {
  it('issues once, keeps with the header, the compound x-awm-agent-id or a Bearer suffix, withholds otherwise', async () => {
    const s = makeApp('warn', tokenAuth);
    const auth = { authorization: `Bearer ${TOKEN}` };
    const first = await registerRest(s, 'bot', auth);
    expect(first.credential).toBe('issued');
    expect(first.agentSecret).toMatch(AGENT_SECRET_RE);
    expect(first.agentCredential).toBe(`${first.agentId}.${first.agentSecret}`);
    const secret = first.agentSecret!;

    const kept = await registerRest(s, 'bot', { ...auth, 'x-awm-agent-secret': secret });
    expect(kept.credential).toBe('kept');
    expect(kept).not.toHaveProperty('agentSecret');
    expect(kept).not.toHaveProperty('agentCredential');
    expect((await registerRest(s, 'bot', { ...auth, 'x-awm-agent-id': first.agentCredential! })).credential).toBe(
      'kept',
    );
    expect(
      (await registerRest(s, 'bot', { authorization: `Bearer ${TOKEN}.${first.agentCredential}` })).credential,
    ).toBe('kept');

    const withheld = await registerRest(s, 'bot', auth);
    expect(withheld.credential).toBe('withheld');
    expect(withheld).not.toHaveProperty('agentSecret');
    expect((await registerRest(s, 'bot', { ...auth, 'x-awm-agent-secret': 'wrong' })).credential).toBe('withheld');
    // the stored secret still works
    expect(s.services.agents.secretHashOf(first.agentId)).toBe(hashAgentSecret(secret));
  });

  it('never exposes the secret or its hash in the agent lists, the agent, the activity or events', async () => {
    const s = makeApp('warn');
    const first = await registerRest(s);
    const hash = hashAgentSecret(first.agentSecret!);
    const bodies = [
      await (await s.req('/api/agents')).text(),
      await (await s.req('/api/agents?includeRemoved=true')).text(),
      await (await s.req(`/api/agents/${first.agentId}`)).text(),
      await (await s.req(`/api/projects/${first.projectId}/activity`)).text(),
      JSON.stringify(s.events),
      await (await s.req(`/api/projects/${first.projectId}/export/tasks`)).text(),
    ];
    for (const body of bodies) {
      expect(body).not.toContain(first.agentSecret!);
      expect(body).not.toContain(hash);
      expect(body).not.toContain('secretHash');
    }
  });
});

describe('verification over REST', () => {
  const setup = async (mode: AgentAuthMode) => {
    const s = makeApp(mode);
    const reg = await registerRest(s);
    const task = s.services.tasks.create({ projectId: reg.projectId, title: 'T' });
    return { s, reg, task, secret: reg.agentSecret!, id: reg.agentId };
  };

  it('on: 403 without / with a wrong credential; header, compound header pass; humans and unknown ids unaffected', async () => {
    const { s, task, secret, id } = await setup('on');
    const claim = (headers: Record<string, string>) =>
      s.req(`/api/tasks/${task.id}/claim`, { method: 'POST', headers });

    const missing = await claim({ 'x-awm-agent-id': id });
    expect(missing.status).toBe(403);
    expect(await missing.json()).toEqual({
      error: `Forbidden: agent credential required for ${id}: ${AGENT_AUTH_REMEDY}`,
    });
    const wrong = await claim({ 'x-awm-agent-id': id, 'x-awm-agent-secret': 'nope' });
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toEqual({
      error: `Forbidden: invalid agent credential for ${id}: ${AGENT_AUTH_REMEDY}`,
    });
    expect((await claim({ 'x-awm-agent-id': `${id}.nope` })).status).toBe(403);
    expect(s.services.tasks.mustGet(task.id).assignedAgentId).toBeNull();

    expect((await claim({ 'x-awm-agent-id': id, 'x-awm-agent-secret': secret })).status).toBe(200);
    const released = await s.req(`/api/tasks/${task.id}/release`, {
      method: 'POST',
      headers: { 'x-awm-agent-id': `${id}.${secret}` },
    });
    expect(released.status).toBe(200);
    // the compound header resolves to the plain agent id
    const claimed = await claim({ 'x-awm-agent-id': `${id}.${secret}` });
    expect(((await claimed.json()) as { assignedAgentId: string }).assignedAgentId).toBe(id);

    // agent self-routes
    for (const path of [`/api/agents/${id}/heartbeat`, `/api/agents/${id}/inbox/read`]) {
      expect((await s.req(path, { method: 'POST' })).status).toBe(403);
      expect((await s.req(path, { method: 'POST', headers: { 'x-awm-agent-secret': secret } })).status).toBe(200);
    }
    expect((await s.req(`/api/agents/${id}/stop-ack`, { body: { releasedTaskIds: [] } })).status).toBe(403);
    expect(
      (
        await s.req(`/api/agents/${id}/stop-ack`, {
          body: { releasedTaskIds: [] },
          headers: { 'x-awm-agent-secret': secret },
        })
      ).status,
    ).toBe(204);

    // a human (no header) and an unknown agent id keep working, attributed to the UI
    expect((await s.req(`/api/tasks/${task.id}`, { method: 'PATCH', body: { title: 'U' } })).status).toBe(200);
    expect(
      (
        await s.req(`/api/tasks/${task.id}`, {
          method: 'PATCH',
          body: { title: 'V' },
          headers: { 'x-awm-agent-id': 'unknown-agent' },
        })
      ).status,
    ).toBe(200);
    // human routes on an agent are not checked
    expect((await s.req(`/api/agents/${id}`, { method: 'PATCH', body: { paused: true } })).status).toBe(200);
    expect(
      (await s.req(`/api/agents/${id}/heartbeat`, { method: 'POST', headers: { 'x-awm-agent-secret': secret } }))
        .status,
    ).toBe(200);
    // the audit lines name agent, outcome, route and client IP
    expect(s.lines).toContainEqual({
      msg: 'agent credential missing',
      agentId: id,
      agentName: 'bot',
      outcome: 'missing',
      transport: 'rest',
      route: `POST /api/tasks/${task.id}/claim`,
      ip: '192.0.2.5',
      user: null,
      mode: 'on',
    });
    expect(JSON.stringify(s.lines)).not.toContain(secret);
  });

  it('on: a legacy agent (no secret yet) is refused until it registers again', async () => {
    const { s, task, id, secret } = await setup('on');
    // an agent registered before the migration has no secret_hash
    s.sqlite.prepare('UPDATE agents SET secret_hash = NULL WHERE id = ?').run(id);
    const claim = (headers: Record<string, string>) =>
      s.req(`/api/tasks/${task.id}/claim`, { method: 'POST', headers });
    const res = await claim({ 'x-awm-agent-id': id, 'x-awm-agent-secret': secret });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: `Forbidden: agent credential required for ${id}: ${AGENT_AUTH_REMEDY}` });
    expect(s.lines[0]).toMatchObject({ outcome: 'legacy', agentId: id });
    const again = await registerRest(s);
    expect(again.credential).toBe('issued');
    expect((await claim({ 'x-awm-agent-id': again.agentCredential! })).status).toBe(200);
  });

  it('warn: never rejects, logs and counts (awm_agent_auth_total)', async () => {
    const { s, task, secret, id } = await setup('warn');
    expect(
      (await s.req(`/api/tasks/${task.id}/claim`, { method: 'POST', headers: { 'x-awm-agent-id': id } })).status,
    ).toBe(200);
    expect(
      (await s.req(`/api/agents/${id}/heartbeat`, { method: 'POST', headers: { 'x-awm-agent-secret': 'bad' } })).status,
    ).toBe(200);
    expect(
      (await s.req(`/api/agents/${id}/heartbeat`, { method: 'POST', headers: { 'x-awm-agent-secret': secret } }))
        .status,
    ).toBe(200);
    expect(s.lines).toHaveLength(2);
    expect(s.lines[0]).toMatchObject({ outcome: 'missing', agentId: id });
    expect(s.lines[1]).toMatchObject({ outcome: 'mismatch', agentId: id });
    const metrics = await (await s.req('/metrics')).text();
    expect(metrics).toContain('awm_agent_auth_total{outcome="missing"} 1');
    expect(metrics).toContain('awm_agent_auth_total{outcome="mismatch"} 1');
    expect(metrics).toContain('awm_agent_auth_total{outcome="ok"} 1');
    expect(metrics).toContain('awm_agent_auth_total{outcome="legacy"} 0');
  });

  it('off: nothing is verified, logged or counted', async () => {
    const { s, task, id } = await setup('off');
    expect(
      (
        await s.req(`/api/tasks/${task.id}/claim`, {
          method: 'POST',
          headers: { 'x-awm-agent-id': id, 'x-awm-agent-secret': 'bad' },
        })
      ).status,
    ).toBe(200);
    expect(s.lines).toEqual([]);
    expect(await (await s.req('/metrics')).text()).toContain('awm_agent_auth_total{outcome="mismatch"} 0');
  });
});

describe('Bearer <token>.<agentId>.<secret>', () => {
  it('splits only a suffix of a nanoid id and a 22-char secret, from the right', () => {
    const secret = 'A'.repeat(22);
    expect(splitBearerAgentCredential(`tok.with.dots.agent_1.${secret}`)).toEqual({
      token: 'tok.with.dots',
      agentId: 'agent_1',
      secret,
    });
    expect(splitBearerAgentCredential(`tok.agent.${'A'.repeat(21)}`)).toBeNull();
    expect(splitBearerAgentCredential(`agent.${secret}`)).toBeNull();
    expect(splitBearerAgentCredential(TOKEN)).toBeNull();
  });

  it('authenticates the token part and presents the agent credential; a wrong token part stays 401', async () => {
    const s = makeApp('on', tokenAuth);
    const reg = await registerRest(s, 'bot', { authorization: `Bearer ${TOKEN}` });
    const task = s.services.tasks.create({ projectId: reg.projectId, title: 'T' });
    const ok = await s.req(`/api/tasks/${task.id}/claim`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}.${reg.agentCredential}`, 'x-awm-agent-id': reg.agentId },
    });
    expect(ok.status).toBe(200);
    expect(
      (
        await s.req('/api/projects', {
          headers: { authorization: `Bearer wrong-token-0123456789.${reg.agentCredential}` },
        })
      ).status,
    ).toBe(401);
    // a suffix for another agent does not verify this one
    const other = await registerRest(s, 'other', { authorization: `Bearer ${TOKEN}` });
    const res = await s.req(`/api/agents/${other.agentId}/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}.${reg.agentCredential}` },
    });
    expect(res.status).toBe(403);
  });

  it('a user token with a suffix identifies the user; a token that itself looks compound matches as a whole first', async () => {
    const dotted = `prefix.abcdefgh.${'B'.repeat(22)}`;
    const s = makeApp('on', { ...tokenAuth, token: dotted });
    expect((await s.req('/api/projects', { headers: { authorization: `Bearer ${dotted}` } })).status).toBe(200);
    const user = s.services.users.create({ name: 'Ola', role: 'member' });
    const reg = await registerRest(s, 'bot', { authorization: `Bearer ${dotted}` });
    const me = await s.req('/api/auth/me', {
      headers: { authorization: `Bearer ${user.token}.${reg.agentCredential}` },
    });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { name: string } | null }).user?.name).toBe('Ola');
    const beat = await s.req(`/api/agents/${reg.agentId}/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${user.token}.${reg.agentCredential}` },
    });
    expect(beat.status).toBe(200);
  });
});

describe('POST /api/agents/:id/secret', () => {
  it('the anonymous owner or an admin rotates; a member is refused; unknown agent 404', async () => {
    const s = makeApp('on');
    const reg = await registerRest(s);
    const res = await s.req(`/api/agents/${reg.agentId}/secret`, { method: 'POST' });
    expect(res.status).toBe(200);
    const rotated = (await res.json()) as RotateAgentSecretResult;
    expect(rotated.agentId).toBe(reg.agentId);
    expect(rotated.agentSecret).toMatch(AGENT_SECRET_RE);
    expect(rotated.agentCredential).toBe(`${reg.agentId}.${rotated.agentSecret}`);
    const beat = (secret: string) =>
      s.req(`/api/agents/${reg.agentId}/heartbeat`, { method: 'POST', headers: { 'x-awm-agent-secret': secret } });
    expect((await beat(reg.agentSecret!)).status).toBe(403);
    expect((await beat(rotated.agentSecret)).status).toBe(200);

    const member = s.services.users.create({ name: 'Mo', role: 'member' });
    const admin = s.services.users.create({ name: 'Ad', role: 'admin' });
    const denied = await s.req(`/api/agents/${reg.agentId}/secret`, {
      method: 'POST',
      headers: { authorization: `Bearer ${member.token}` },
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'Forbidden: only an admin can issue an agent secret' });
    expect(
      (
        await s.req(`/api/agents/${reg.agentId}/secret`, {
          method: 'POST',
          headers: { authorization: `Bearer ${admin.token}` },
        })
      ).status,
    ).toBe(200);
    expect((await s.req('/api/agents/nope/secret', { method: 'POST' })).status).toBe(404);
  });
});

describe('workers', () => {
  it('register issues the slot secret; worker routes verify it; a stopped slot gets a new one, a live one is withheld', async () => {
    const s = makeApp('on');
    const register = async () => {
      const res = await s.req('/api/workers/register', {
        body: { project: 'demo', host: 'box', slot: 1, version: '1.0.0' },
      });
      expect(res.status).toBe(200);
      return (await res.json()) as RegisterWorkerResult;
    };
    const w = await register();
    expect(w.credential).toBe('issued');
    expect(w.agentCredential).toBe(`${w.agentId}.${w.agentSecret}`);
    const task = s.services.tasks.create({ projectId: w.projectId, title: 'T' });
    s.services.tasks.claim(task.id, w.agentId);
    const run = (headers: Record<string, string>) =>
      s.req(`/api/workers/${w.agentId}/runs`, { body: { taskId: task.id }, headers });
    expect((await run({ 'x-awm-agent-id': w.agentId })).status).toBe(403);
    const opened = await run({ 'x-awm-agent-id': w.agentId, 'x-awm-agent-secret': w.agentSecret! });
    expect(opened.status).toBe(201);
    const runId = ((await opened.json()) as { id: string }).id;
    expect(
      (
        await s.req(`/api/worker-runs/${runId}`, {
          method: 'PATCH',
          body: { phase: 'agent' },
          headers: { 'x-awm-agent-id': w.agentId },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await s.req(`/api/worker-runs/${runId}`, {
          method: 'PATCH',
          body: { phase: 'agent' },
          headers: { 'x-awm-agent-id': w.agentCredential! },
        })
      ).status,
    ).toBe(200);

    expect((await register()).credential).toBe('withheld');
    const stopped = await s.req(`/api/workers/${w.agentId}/stopped`, {
      body: { reason: 'bye' },
      headers: { 'x-awm-agent-id': w.agentCredential! },
    });
    expect(stopped.status).toBe(204);
    const again = await register();
    expect(again.credential).toBe('issued');
    expect(again.agentSecret).not.toBe(w.agentSecret);
  });
});

describe('MCP', () => {
  function client(s: Setup, headers: Record<string, string> = {}) {
    const fetchViaApp = (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const h = new Headers(init?.headers);
      h.set('host', 'localhost:4000');
      return Promise.resolve(s.app.request(url, { ...init, headers: h }));
    };
    const transport = new StreamableHTTPClientTransport(new URL('http://localhost:4000/mcp'), {
      requestInit: { headers },
      fetch: fetchViaApp,
    });
    const c = new Client({ name: 'awm-agent-auth-test', version: '0.0.0' });
    cleanup.push(() => c.close());
    return { c, connect: () => c.connect(transport) };
  }
  const text = (r: CallToolResult) => (r.content[0] as { text: string }).text;

  it('register_agent issues; a compound agentId is stripped and verified; on rejects a plain one', async () => {
    const s = makeApp('on');
    const { c, connect } = client(s);
    await connect();
    const reg = (await c.callTool({
      name: 'register_agent',
      arguments: { name: 'mcp-bot', project: 'demo' },
    })) as CallToolResult;
    const result = reg.structuredContent as RegisterAgentResult;
    expect(result.credential).toBe('issued');
    const credential = result.agentCredential!;
    // a second register_agent without proof: withheld (the agent is live)
    const again = (await c.callTool({
      name: 'register_agent',
      arguments: { name: 'mcp-bot', project: 'demo' },
    })) as CallToolResult;
    expect((again.structuredContent as RegisterAgentResult).credential).toBe('withheld');

    const plain = (await c.callTool({
      name: 'list_tasks',
      arguments: { projectId: result.projectId, agentId: result.agentId },
    })) as CallToolResult;
    expect(plain.isError).toBe(true);
    expect(text(plain)).toBe(`Forbidden: agent credential required for ${result.agentId}: ${AGENT_AUTH_REMEDY}`);
    const bad = (await c.callTool({
      name: 'list_tasks',
      arguments: { projectId: result.projectId, agentId: `${result.agentId}.bad` },
    })) as CallToolResult;
    expect(text(bad)).toBe(`Forbidden: invalid agent credential for ${result.agentId}: ${AGENT_AUTH_REMEDY}`);

    const created = (await c.callTool({
      name: 'create_task',
      arguments: { projectId: result.projectId, agentId: credential, title: 'T', subtasks: [] },
    })) as CallToolResult;
    expect(created.isError).toBeFalsy();
    const task = created.structuredContent as { id: string; assignedAgentId: string };
    // services and results see the plain id
    expect(task.assignedAgentId).toBe(result.agentId);
    expect(s.services.tasks.mustGet(task.id).assignedAgentId).toBe(result.agentId);

    // toAgentId is only stripped: the message goes to the plain id
    const other = s.services.agents.register({ name: 'peer', project: 'demo' });
    const posted = (await c.callTool({
      name: 'post_message',
      arguments: {
        projectId: result.projectId,
        agentId: credential,
        toAgentId: `${other.agent.id}.${other.secret}`,
        text: 'hi',
      },
    })) as CallToolResult;
    expect(posted.isError).toBeFalsy();
    const id = (posted.structuredContent as { id: string }).id;
    expect(s.sqlite.prepare('SELECT to_agent_id FROM messages WHERE id = ?').pluck().get(id)).toBe(other.agent.id);
    // an unknown agent keeps its old answer (not found), not 403
    const unknown = (await c.callTool({
      name: 'get_task',
      arguments: { taskId: task.id, agentId: 'nobody' },
    })) as CallToolResult;
    expect(text(unknown)).not.toContain('Forbidden');
  });

  it('the x-awm-agent-secret header and a Bearer suffix verify the plain agentId on /mcp', async () => {
    const s = makeApp('on', tokenAuth);
    const reg = await registerRest(s, 'bot', { authorization: `Bearer ${TOKEN}` });
    for (const headers of [
      { authorization: `Bearer ${TOKEN}`, 'x-awm-agent-secret': reg.agentSecret! },
      { authorization: `Bearer ${TOKEN}.${reg.agentCredential}` },
    ]) {
      const { c, connect } = client(s, headers);
      await connect();
      const res = (await c.callTool({
        name: 'list_tasks',
        arguments: { projectId: reg.projectId, agentId: reg.agentId },
      })) as CallToolResult;
      expect(res.isError).toBeFalsy();
      // register_agent over MCP with the header secret keeps it
      const again = (await c.callTool({
        name: 'register_agent',
        arguments: { name: 'bot', project: 'demo' },
      })) as CallToolResult;
      expect((again.structuredContent as RegisterAgentResult).credential).toBe('kept');
    }
  });

  it('warn: a plain agentId works and is logged as missing via mcp <tool>', async () => {
    const s = makeApp('warn');
    const reg = await registerRest(s);
    const { c, connect } = client(s);
    await connect();
    const res = (await c.callTool({
      name: 'list_tasks',
      arguments: { projectId: reg.projectId, agentId: reg.agentId },
    })) as CallToolResult;
    expect(res.isError).toBeFalsy();
    expect(s.lines).toEqual([
      {
        msg: 'agent credential missing',
        agentId: reg.agentId,
        agentName: 'bot',
        outcome: 'missing',
        transport: 'mcp',
        route: 'list_tasks',
        ip: '192.0.2.5',
        user: null,
        mode: 'warn',
      },
    ]);
  });
});

describe('awm task client', () => {
  it('sends the compound --agent as is and AWM_AGENT_SECRET as x-awm-agent-secret', async () => {
    const seen: Headers[] = [];
    const ctx = {
      fetch: async (_url: string, init: RequestInit = {}) => {
        seen.push(new Headers(init.headers));
        return new Response('{}', { status: 200 });
      },
    } as unknown as CliContext;
    await apiCall(ctx, 'http://awm.test', { path: '/api/x', agentId: 'a1.sec', agentSecret: 'sec' });
    await apiCall(ctx, 'http://awm.test', { path: '/api/x', agentSecret: 'sec' });
    expect(seen[0]!.get('x-awm-agent-id')).toBe('a1.sec');
    expect(seen[0]!.get('x-awm-agent-secret')).toBe('sec');
    // no agent: no secret either
    expect(seen[1]!.get('x-awm-agent-secret')).toBeNull();
  });
});
