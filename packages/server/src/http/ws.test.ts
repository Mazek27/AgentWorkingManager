import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AUTH_COOKIE,
  AWM_WS_PROTOCOL,
  type ServerEvent,
  WS_CLOSE_PROTOCOL_ERROR,
  WS_CLOSE_TOO_MANY,
  WS_CLOSE_UNAUTHORIZED,
  type WsServerMessage,
  WsServerMessageSchema,
} from '@awm/shared';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { type AwmApp, createApp } from '../app.js';
import { AUTH_OFF, type AuthConfig } from '../auth/config.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';
import { rpcPath, WS_CREDENTIALS_REVOKED, WsHub, type WsHubOptions } from './ws.js';

const TOKEN = 'test-token-abcdefghijklmnop';
const tokenAuth: AuthConfig = { token: TOKEN, source: 'flag', requireLoopback: true };

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

interface Stack {
  port: number;
  app: AwmApp;
  bus: EventBus;
  services: Services;
  sqlite: ReturnType<typeof openDb>['sqlite'];
}

/** createApp + serve() on an ephemeral port with the WebSocket upgrade injected. Host allowlist: localhost:4000. */
async function startStack(opts: { auth?: AuthConfig; ws?: WsHubOptions; ip?: string } = {}): Promise<Stack> {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  const services = createServices(db, bus);
  const mcp = createMcpHandler(services);
  const app = createApp({
    services,
    bus,
    mcp,
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    auth: opts.auth ?? AUTH_OFF,
    ...(opts.ws ? { ws: opts.ws } : {}),
    ...(opts.ip ? { clientIp: () => opts.ip! } : {}),
  });
  const { server, port } = await new Promise<{ server: Server; port: number }>((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) =>
      resolve({ server: s as Server, port: info.port }),
    );
  });
  app.ws.inject(server);
  cleanup.push(async () => {
    app.ws.hub.dispose();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await mcp.close();
    sqlite.close();
  });
  return { port, app, bus, services, sqlite };
}

interface Conn {
  ws: WebSocket;
  /** Next server message (parsed and validated with WsServerMessageSchema). */
  next(timeoutMs?: number): Promise<WsServerMessage>;
  /** Resolves with the close code. */
  closed: Promise<number>;
  /** Resolves with the close reason. */
  reason: Promise<string>;
  /** Resolves with the HTTP status when the handshake is refused. */
  refused: Promise<number>;
  send(msg: unknown): void;
}

function connect(port: number, opts: { protocols?: string[] | null; headers?: Record<string, string> } = {}): Conn {
  const protocols = opts.protocols === null ? [] : (opts.protocols ?? [AWM_WS_PROTOCOL]);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, protocols, {
    headers: { host: 'localhost:4000', ...opts.headers },
  });
  const queue: WsServerMessage[] = [];
  const waiters: Array<(m: WsServerMessage) => void> = [];
  ws.on('message', (data) => {
    const msg = WsServerMessageSchema.parse(JSON.parse(String(data)));
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  });
  ws.on('error', () => {});
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
  const reason = new Promise<string>((resolve) => ws.on('close', (_code, why) => resolve(String(why))));
  const refused = new Promise<number>((resolve) =>
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0)),
  );
  cleanup.push(() => ws.terminate());
  return {
    ws,
    closed,
    reason,
    refused,
    send: (msg) => ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)),
    next(timeoutMs = 2000) {
      const queued = queue.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise((resolve, reject) => {
        const waiter = (m: WsServerMessage) => {
          clearTimeout(timer);
          resolve(m);
        };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error('timeout waiting for a ws message'));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
  };
}

/** Asserts that no message arrives within `ms`. */
async function expectSilence(conn: Conn, ms = 100) {
  await expect(conn.next(ms)).rejects.toThrow('timeout');
}

const ev = (type: ServerEvent['type'], projectId: string, extra: Partial<ServerEvent> = {}): ServerEvent => ({
  type,
  projectId,
  ...extra,
});

describe('GET /api/ws', () => {
  it('sends hello and answers app-level ping with pong', async () => {
    const { port, app } = await startStack();
    const c = connect(port);
    const hello = await c.next();
    expect(hello).toMatchObject({
      type: 'hello',
      v: 1,
      instanceId: app.ws.hub.instanceId,
      seq: 0,
      features: { reads: true },
    });
    expect(c.ws.protocol).toBe(AWM_WS_PROTOCOL);
    c.send({ type: 'ping' });
    expect(await c.next()).toEqual({ type: 'pong' });
  });

  it('answers an invalid message with error and keeps the socket open', async () => {
    const { port } = await startStack();
    const c = connect(port);
    await c.next();
    c.send('not json');
    expect(await c.next()).toMatchObject({ type: 'error', code: 'invalid_message' });
    c.send({ type: 'subscribe', projects: 5 });
    expect(await c.next()).toMatchObject({ type: 'error', code: 'invalid_message' });
    c.send({ type: 'ping' });
    expect(await c.next()).toEqual({ type: 'pong' });
  });

  it('closes 1002 without the awm.v1 subprotocol', async () => {
    const { port } = await startStack();
    expect(await connect(port, { protocols: ['awm.v2'] }).closed).toBe(WS_CLOSE_PROTOCOL_ERROR);
    expect(await connect(port, { protocols: null }).closed).toBe(WS_CLOSE_PROTOCOL_ERROR);
    // awm.v1 is picked when offered among others
    const c = connect(port, { protocols: ['awm.v2', AWM_WS_PROTOCOL] });
    expect((await c.next()).type).toBe('hello');
    expect(c.ws.protocol).toBe(AWM_WS_PROTOCOL);
  });

  it('refuses a cross-origin upgrade with a plain 403; an allowed or absent Origin passes', async () => {
    const { port } = await startStack();
    expect(await connect(port, { headers: { origin: 'https://evil.example' } }).refused).toBe(403);
    expect((await connect(port, { headers: { origin: 'http://localhost:4000' } }).next()).type).toBe('hello');
    expect((await connect(port, { headers: { origin: 'http://localhost:5173' } }).next()).type).toBe('hello');
    expect((await connect(port).next()).type).toBe('hello');
  });

  it('auth: bearer and cookie pass, no / wrong credential closes 4401', async () => {
    const { port } = await startStack({ auth: tokenAuth });
    expect(await connect(port).closed).toBe(WS_CLOSE_UNAUTHORIZED);
    expect(await connect(port, { headers: { authorization: 'Bearer wrong' } }).closed).toBe(WS_CLOSE_UNAUTHORIZED);
    expect((await connect(port, { headers: { authorization: `Bearer ${TOKEN}` } }).next()).type).toBe('hello');
    expect((await connect(port, { headers: { cookie: `${AUTH_COOKIE}=${TOKEN}` } }).next()).type).toBe('hello');
  });

  it('auth: a user token passes (and a cross-origin upgrade is refused before auth)', async () => {
    const { port, services } = await startStack({ auth: tokenAuth });
    const user = services.users.create({ name: 'Vic', role: 'viewer' });
    expect((await connect(port, { headers: { authorization: `Bearer ${user.token}` } }).next()).type).toBe('hello');
    expect(
      await connect(port, { headers: { origin: 'https://evil.example', authorization: `Bearer ${TOKEN}` } }).refused,
    ).toBe(403);
  });

  it('delivers nothing before subscribe; the filter passes subscribed projects, agent/project changes and hints', async () => {
    const { port, bus } = await startStack();
    const all = connect(port);
    const one = connect(port);
    const hinted = connect(port);
    for (const c of [all, one, hinted]) await c.next();
    bus.emit(ev('task.changed', 'p1'));
    await expectSilence(all);

    all.send({ type: 'subscribe', projects: '*', hints: false });
    one.send({ type: 'subscribe', projects: ['p1'], hints: false });
    hinted.send({ type: 'subscribe', projects: ['p1'], hints: true });
    // The first subscribe replays what happened since hello (seq 1) through the filter.
    expect(await all.next()).toEqual({ type: 'event', seq: 1, event: ev('task.changed', 'p1') });
    expect(await one.next()).toEqual({ type: 'event', seq: 1, event: ev('task.changed', 'p1') });
    expect(await hinted.next()).toEqual({ type: 'event', seq: 1, event: ev('task.changed', 'p1') });

    const hint = { id: 'a1', type: 'question.asked' as const, agentName: 'bot', question: 'why?' };
    bus.emit(ev('task.changed', 'p2')); // 2: only '*'
    bus.emit(ev('agent.changed', 'p2')); // 3: everyone
    bus.emit(ev('project.changed', 'p2')); // 4: everyone
    bus.emit(ev('activity.added', 'p2', { activity: hint })); // 5: '*' and hints
    bus.emit(ev('activity.added', 'p2')); // 6: only '*'

    const seqs = async (c: Conn, n: number) => {
      const out: number[] = [];
      for (let i = 0; i < n; i++) {
        const m = await c.next();
        if (m.type === 'event') out.push(m.seq);
      }
      return out;
    };
    expect(await seqs(all, 5)).toEqual([2, 3, 4, 5, 6]);
    expect(await seqs(one, 2)).toEqual([3, 4]);
    expect(await seqs(hinted, 3)).toEqual([3, 4, 5]);
    await expectSilence(one);
    await expectSilence(hinted);

    // A later subscribe changes the filter without a replay.
    one.send({ type: 'subscribe', projects: ['p2'], hints: false });
    one.send({ type: 'ping' });
    expect(await one.next()).toEqual({ type: 'pong' });
    bus.emit(ev('task.changed', 'p2'));
    expect(await one.next()).toMatchObject({ type: 'event', seq: 7 });
  });

  it('notification.changed reaches only its user, whatever the project filter; anonymous sockets never', async () => {
    const { port, bus, services, app } = await startStack({ auth: tokenAuth });
    const ola = services.users.create({ name: 'Ola', role: 'member' });
    const bo = services.users.create({ name: 'Bo', role: 'viewer' });
    const olaWs = connect(port, { headers: { authorization: `Bearer ${ola.token}` } });
    const boWs = connect(port, { headers: { authorization: `Bearer ${bo.token}` } });
    const server = connect(port, { headers: { authorization: `Bearer ${TOKEN}` } });
    for (const c of [olaWs, boWs, server]) {
      await c.next();
      c.send({ type: 'subscribe', projects: ['other'], hints: false });
    }
    server.send({ type: 'subscribe', projects: '*', hints: true });
    bus.emit(ev('notification.changed', 'p1', { userId: ola.user.id }));
    expect(await olaWs.next()).toEqual({
      type: 'event',
      seq: 1,
      event: ev('notification.changed', 'p1', { userId: ola.user.id }),
    });
    await expectSilence(boWs);
    await expectSilence(server);
    // The resume replay applies the same rule.
    for (const [token, gets] of [
      [ola.token, true],
      [bo.token, false],
    ] as const) {
      const again = connect(port, { headers: { authorization: `Bearer ${token}` } });
      await again.next();
      again.send({ type: 'resume', instanceId: app.ws.hub.instanceId, seq: 0 });
      again.send({ type: 'subscribe', projects: ['other'], hints: false });
      if (gets) expect(await again.next()).toMatchObject({ type: 'event', seq: 1 });
      else await expectSilence(again);
    }
  });

  it('resume replays the gap from the buffer; another instance or a dropped seq gets resync', async () => {
    const { port, bus, app } = await startStack({ ws: { bufferMax: 3 } });
    const first = connect(port);
    await first.next();
    first.send({ type: 'subscribe', projects: '*', hints: false });
    bus.emit(ev('task.changed', 'p1')); // 1
    expect(await first.next()).toMatchObject({ seq: 1 });
    first.ws.close();
    await first.closed;
    bus.emit(ev('task.changed', 'p1')); // 2
    bus.emit(ev('subtask.changed', 'p1')); // 3

    const resumed = connect(port);
    expect(await resumed.next()).toMatchObject({ type: 'hello', seq: 3 });
    resumed.send({ type: 'resume', instanceId: app.ws.hub.instanceId, seq: 1 });
    resumed.send({ type: 'subscribe', projects: '*', hints: false });
    expect(await resumed.next()).toEqual({ type: 'event', seq: 2, event: ev('task.changed', 'p1') });
    expect(await resumed.next()).toEqual({ type: 'event', seq: 3, event: ev('subtask.changed', 'p1') });
    bus.emit(ev('task.changed', 'p1')); // 4
    expect(await resumed.next()).toMatchObject({ type: 'event', seq: 4 });

    const other = connect(port);
    await other.next();
    other.send({ type: 'resume', instanceId: 'other-instance', seq: 1 });
    expect(await other.next()).toEqual({ type: 'resync', reason: 'instance_changed' });

    // buffer holds seq 2..4 (max 3): resuming after 0 misses seq 1
    const stale = connect(port);
    await stale.next();
    stale.send({ type: 'resume', instanceId: app.ws.hub.instanceId, seq: 0 });
    expect(await stale.next()).toEqual({ type: 'resync', reason: 'seq_out_of_buffer' });
    stale.send({ type: 'subscribe', projects: '*', hints: false });
    await expectSilence(stale);

    // resume from the future is a resync too; resume after subscribe is an error
    const future = connect(port);
    await future.next();
    future.send({ type: 'resume', instanceId: app.ws.hub.instanceId, seq: 99 });
    expect(await future.next()).toMatchObject({ type: 'resync' });
    future.send({ type: 'subscribe', projects: '*', hints: false });
    future.send({ type: 'resume', instanceId: app.ws.hub.instanceId, seq: 4 });
    expect(await future.next()).toMatchObject({ type: 'error', code: 'resume_after_subscribe' });
  });

  it('drops events older than the buffer age', async () => {
    let now = 1_000_000;
    const { port, bus, app } = await startStack({ ws: { bufferMs: 1000, now: () => now } });
    const c = connect(port);
    await c.next();
    bus.emit(ev('task.changed', 'p1')); // 1
    now += 5000;
    bus.emit(ev('task.changed', 'p1')); // 2 (prunes 1)
    const r = connect(port);
    await r.next();
    r.send({ type: 'resume', instanceId: app.ws.hub.instanceId, seq: 0 });
    expect(await r.next()).toEqual({ type: 'resync', reason: 'seq_out_of_buffer' });
  });

  it('caps sockets per client with 4429', async () => {
    const { port, app } = await startStack({ ws: { maxSocketsPerClient: 2 }, ip: '10.0.0.7' });
    const a = connect(port);
    const b = connect(port);
    await a.next();
    await b.next();
    expect(await connect(port).closed).toBe(WS_CLOSE_TOO_MANY);
    expect(app.ws.hub.size).toBe(2);
    a.ws.close();
    await a.closed;
    for (let i = 0; i < 50 && app.ws.hub.size !== 1; i++) await new Promise((r) => setTimeout(r, 10));
    expect((await connect(port).next()).type).toBe('hello');
  });

  it('pings every heartbeat and terminates a socket that misses two pongs', async () => {
    const { port, app } = await startStack({ ws: { heartbeatMs: 30 } });
    const alive = connect(port);
    await alive.next();
    let pings = 0;
    alive.ws.on('ping', () => pings++);
    const dead = connect(port);
    await dead.next();
    // ws answers pings automatically; make this client deaf to them
    (dead.ws as unknown as { pong: () => void }).pong = () => {};
    const code = await dead.closed;
    expect(code).toBe(1006);
    expect(pings).toBeGreaterThan(2);
    expect(alive.ws.readyState).toBe(WebSocket.OPEN);
    for (let i = 0; i < 50 && app.ws.hub.size !== 1; i++) await new Promise((r) => setTimeout(r, 10));
    expect(app.ws.hub.size).toBe(1);
  });

  it('closeAll closes every socket with the given code', async () => {
    const { port, app } = await startStack();
    const a = connect(port);
    await a.next();
    app.ws.hub.closeAll(1012, 'restart');
    expect(await a.closed).toBe(1012);
  });
});

describe('credential re-check on open sockets', () => {
  /** Subscribes to everything; the pong confirms the server handled the subscribe. */
  const subscribeAll = async (c: Conn) => {
    c.send({ type: 'subscribe', projects: '*', hints: false });
    c.send({ type: 'ping' });
    expect(await c.next()).toEqual({ type: 'pong' });
  };

  it('deactivating a user closes its sockets with 4401 at once; other users, the server token and anonymous stay', async () => {
    const { port, app, bus, services } = await startStack({ auth: tokenAuth });
    const ola = services.users.create({ name: 'Ola', role: 'member' });
    const bo = services.users.create({ name: 'Bo', role: 'member' });
    const olaBearer = connect(port, { headers: { authorization: `Bearer ${ola.token}` } });
    const olaCookie = connect(port, { headers: { cookie: `${AUTH_COOKIE}=${ola.token}` } });
    const boWs = connect(port, { headers: { authorization: `Bearer ${bo.token}` } });
    const server = connect(port, { headers: { authorization: `Bearer ${TOKEN}` } });
    for (const c of [olaBearer, olaCookie, boWs, server]) {
      expect((await c.next()).type).toBe('hello');
      await subscribeAll(c);
    }
    services.users.update(ola.user.id, { active: false });
    expect(await olaBearer.closed).toBe(WS_CLOSE_UNAUTHORIZED);
    expect(await olaBearer.reason).toBe(WS_CREDENTIALS_REVOKED);
    expect(await olaCookie.closed).toBe(WS_CLOSE_UNAUTHORIZED);
    bus.emit(ev('agent.changed', 'p1')); // reaches every subscribed socket
    for (const c of [boWs, server]) {
      expect(await c.next()).toMatchObject({ type: 'event', event: { type: 'agent.changed' } });
      expect(c.ws.readyState).toBe(WebSocket.OPEN);
    }
    expect(app.ws.hub.size).toBe(2);
  });

  it('anonymous sockets (auth off) are never re-checked', async () => {
    const { port, services, app } = await startStack();
    const ola = services.users.create({ name: 'Ola', role: 'member' });
    const anon = connect(port);
    await anon.next();
    services.users.update(ola.user.id, { active: false });
    services.users.issueToken(ola.user.id);
    app.ws.hub.recheckAuth();
    anon.send({ type: 'ping' });
    expect(await anon.next()).toEqual({ type: 'pong' });
  });

  it('a role change keeps the socket open', async () => {
    const { port, bus, services } = await startStack({ auth: tokenAuth });
    const ola = services.users.create({ name: 'Ola', role: 'member' });
    const c = connect(port, { headers: { authorization: `Bearer ${ola.token}` } });
    await c.next();
    await subscribeAll(c);
    services.users.update(ola.user.id, { role: 'viewer', name: 'Ola K' });
    bus.emit(ev('agent.changed', 'p1'));
    expect(await c.next()).toMatchObject({ type: 'event', event: { type: 'agent.changed' } });
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('the heartbeat catches a change made directly in the DB (another process, no hook)', async () => {
    const { port, sqlite, services } = await startStack({ auth: tokenAuth, ws: { heartbeatMs: 30 } });
    const ola = services.users.create({ name: 'Ola', role: 'member' });
    const bo = services.users.create({ name: 'Bo', role: 'member' });
    const olaWs = connect(port, { headers: { authorization: `Bearer ${ola.token}` } });
    const boWs = connect(port, { headers: { authorization: `Bearer ${bo.token}` } });
    await olaWs.next();
    await boWs.next();
    sqlite.prepare('UPDATE users SET deactivated_at = ? WHERE id = ?').run(new Date().toISOString(), ola.user.id);
    expect(await olaWs.closed).toBe(WS_CLOSE_UNAUTHORIZED);
    await new Promise((r) => setTimeout(r, 100));
    expect(boWs.ws.readyState).toBe(WebSocket.OPEN);
    // lastSeenAt is not touched by the re-check (only by the upgrade's authentication)
    const seen = services.users.get(bo.user.id)?.lastSeenAt;
    await new Promise((r) => setTimeout(r, 100));
    expect(services.users.get(bo.user.id)?.lastSeenAt).toBe(seen);
  });

  it('recheckAuth: updates name / role and drops the cached visible set; another user behind the credential closes', () => {
    const bus = new EventBus();
    const sent: WsServerMessage[] = [];
    const closes: Array<[number, string]> = [];
    const ws = {
      readyState: 1,
      OPEN: 1,
      send: (d: string) => sent.push(JSON.parse(d)),
      on: () => {},
      close: (code: number, why: string) => closes.push([code, why]),
      ping: () => {},
      terminate: () => {},
    } as unknown as WebSocket;
    const holders = new Map<string, { id: string; name: string; role: 'admin' | 'member' | 'viewer' }>([
      ['cred', { id: 'u1', name: 'Ola', role: 'member' }],
    ]);
    const roles: string[] = [];
    const hub = new WsHub(bus, {
      authenticate: (cred) => holders.get(cred) ?? null,
      visibility: (u) => {
        roles.push(`${u?.name}:${u?.role}`);
        return '*';
      },
    });
    const client = hub.open(
      ws,
      'user:u1',
      undefined,
      { id: 'u1', name: 'Ola', role: 'member' },
      { credential: 'cred' },
    )!;
    hub.message(client, JSON.stringify({ type: 'subscribe', projects: '*', hints: false }));
    bus.emit({ type: 'task.changed', projectId: 'p1' });
    holders.set('cred', { id: 'u1', name: 'Ola K', role: 'viewer' });
    hub.recheckAuth();
    bus.emit({ type: 'task.changed', projectId: 'p1' });
    expect(roles).toEqual(['Ola:member', 'Ola K:viewer']);
    expect(closes).toEqual([]);
    holders.set('cred', { id: 'u2', name: 'Bo', role: 'admin' });
    hub.recheckAuth();
    expect(closes).toEqual([[WS_CLOSE_UNAUTHORIZED, WS_CREDENTIALS_REVOKED]]);
    expect(hub.size).toBe(0);
    hub.dispose();
  });

  it('makes a socket anonymous instead of closing it when its upgrade would also pass without the credential', () => {
    const bus = new EventBus();
    const closes: [number, string][] = [];
    const seen: (string | null)[] = [];
    const ws = {
      OPEN: 1,
      readyState: 1,
      send: () => {},
      on: () => {},
      close: (code: number, why: string) => closes.push([code, why]),
      ping: () => {},
      terminate: () => {},
    } as unknown as WebSocket;
    const holders = new Map<string, { id: string; name: string; role: 'admin' | 'member' | 'viewer' }>([
      ['cred', { id: 'u1', name: 'Ola', role: 'member' }],
    ]);
    const hub = new WsHub(bus, {
      authenticate: (cred) => holders.get(cred) ?? null,
      visibility: (u) => {
        seen.push(u?.id ?? null);
        return '*';
      },
    });
    const client = hub.open(
      ws,
      'user:u1',
      undefined,
      { id: 'u1', name: 'Ola', role: 'member' },
      { credential: 'cred', anonymousFallback: true },
    )!;
    hub.message(client, JSON.stringify({ type: 'subscribe', projects: '*', hints: false }));
    bus.emit({ type: 'task.changed', projectId: 'p1' });
    holders.delete('cred');
    hub.recheckAuth();
    bus.emit({ type: 'task.changed', projectId: 'p1' });
    expect(closes).toEqual([]);
    expect(hub.size).toBe(1);
    expect(seen).toEqual(['u1', null]);
    hub.dispose();
  });
});

describe('reads over the socket (req / res)', () => {
  /** Sends `req` and returns the matching `res` (other messages are skipped). */
  async function read(c: Conn, id: string, path: string, extra: Record<string, unknown> = {}) {
    c.send({ type: 'req', id, method: 'GET', path, ...extra });
    for (;;) {
      const msg = await c.next();
      if (msg.type === 'res' && msg.id === id) return msg;
    }
  }

  it('serves GET /api/meta and a project list with bearer auth, like REST', async () => {
    const { port, app, services } = await startStack({ auth: tokenAuth });
    services.projects.create({ name: 'Alpha' });
    const c = connect(port, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect((await c.next()).type).toBe('hello');
    const meta = await read(c, 'm1', '/api/meta');
    expect(meta).toMatchObject({
      type: 'res',
      id: 'm1',
      status: 200,
      body: { name: 'awm', features: { ws: true, wsReads: true } },
    });
    const projects = await read(c, 'p1', '/api/projects?limit=10');
    expect(projects.status).toBe(200);
    expect(JSON.stringify(projects.body)).toContain('Alpha');
    const rest = await app.request('/api/projects?limit=10', {
      headers: { host: 'localhost:4000', authorization: `Bearer ${TOKEN}` },
    });
    expect(projects.body).toEqual(await rest.json());
    // a missing resource keeps its REST status and error body
    expect(await read(c, 'nf', '/api/tasks/nope')).toMatchObject({ status: 404, body: { error: expect.any(String) } });
  });

  it('runs as the socket user: a revoked token closes the socket with 4401', async () => {
    const { port, services } = await startStack({ auth: tokenAuth });
    const { user, token } = services.users.create({ name: 'Vic', role: 'viewer' });
    const c = connect(port, { headers: { authorization: `Bearer ${token}` } });
    await c.next();
    expect(await read(c, 'me', '/api/auth/me')).toMatchObject({ status: 200, body: { user: { name: 'Vic' } } });
    services.users.issueToken(user.id);
    expect(await c.closed).toBe(WS_CLOSE_UNAUTHORIZED);
  });

  it('refuses non-GET (405), paths outside /api/ (400) and the socket, push and full-export endpoints (406)', async () => {
    const { port } = await startStack();
    const c = connect(port);
    await c.next();
    expect(await read(c, 'a', '/api/projects', { method: 'POST' })).toMatchObject({ status: 405 });
    expect(await read(c, 'b', '/index.html')).toMatchObject({ status: 400 });
    expect(await read(c, 'c', '/api/../index.html')).toMatchObject({ status: 400 });
    expect(await read(c, 'd', '/api/ws')).toMatchObject({ status: 406 });
    expect(await read(c, 'f', '/api/push/vapid')).toMatchObject({ status: 406 });
    expect(await read(c, 'g', '/api/projects/p1/export/tasks?format=json')).toMatchObject({ status: 406 });
    // the socket still works
    c.send({ type: 'ping' });
    expect(await c.next()).toEqual({ type: 'pong' });
  });

  it('answers an invalid req (missing id, path too long) and an oversized frame with error', async () => {
    const { port } = await startStack();
    const c = connect(port);
    await c.next();
    c.send({ type: 'req', method: 'GET', path: '/api/meta' });
    expect(await c.next()).toMatchObject({ type: 'error', code: 'invalid_message' });
    c.send({ type: 'req', id: 'x', method: 'GET', path: `/api/${'a'.repeat(3000)}` });
    expect(await c.next()).toMatchObject({ type: 'error', code: 'invalid_message' });
    c.send({ type: 'ping', pad: 'x'.repeat(70_000) });
    expect(await c.next()).toMatchObject({ type: 'error', code: 'invalid_message' });
  });

  it('caps the requests in flight per socket with res 429', async () => {
    const hub = new WsHub(new EventBus(), { maxInflight: 2 });
    const sent: WsServerMessage[] = [];
    const fake = {
      readyState: 1,
      OPEN: 1,
      send: (d: string) => sent.push(JSON.parse(d)),
      on: () => {},
      close: () => {},
      ping: () => {},
      terminate: () => {},
    };
    const release: Array<() => void> = [];
    const dispatch = () => new Promise<Response>((r) => release.push(() => r(Response.json({ ok: true }))));
    const client = hub.open(fake as unknown as WebSocket, 'k', dispatch)!;
    for (const id of ['1', '2', '3'])
      hub.message(client, JSON.stringify({ type: 'req', id, method: 'GET', path: '/api/meta' }));
    expect(sent.at(-1)).toMatchObject({ type: 'res', id: '3', status: 429 });
    release.forEach((r) => r());
    await new Promise((r) => setTimeout(r, 0));
    expect(
      sent
        .filter((m) => m.type === 'res' && m.status === 200)
        .map((m) => (m as { id: string }).id)
        .sort(),
    ).toEqual(['1', '2']);
    hub.message(client, JSON.stringify({ type: 'req', id: '4', method: 'GET', path: '/api/meta' }));
    expect(release).toHaveLength(3);
    hub.dispose();
  });

  it('rpcPath normalises and keeps the query string', () => {
    expect(rpcPath('/api/tasks?x=1&y=2')).toBe('/api/tasks?x=1&y=2');
    expect(rpcPath('/api/a/../b')).toBe('/api/b');
    expect(rpcPath('/api/../x')).toBeNull();
    expect(rpcPath('//evil.example/api/x')).toBeNull();
    expect(rpcPath('/api\\..\\x')).toBeNull();
  });
});

describe('live events per socket user (Project access)', () => {
  function fakeSocket() {
    const sent: WsServerMessage[] = [];
    const ws = {
      readyState: 1,
      OPEN: 1,
      send: (d: string) => sent.push(JSON.parse(d)),
      on: () => {},
      close: () => {},
      ping: () => {},
      terminate: () => {},
    };
    return { sent, ws: ws as unknown as WebSocket };
  }
  const user = (id: string, role: 'admin' | 'member' = 'member') => ({ id, name: id, role }) as never;
  const types = (sent: WsServerMessage[]) =>
    sent.filter((m) => m.type === 'event').map((m) => (m as { event: ServerEvent }).event.type);

  it('drops events of hidden projects, picks up membership changes via project.changed, honours the TTL', () => {
    const bus = new EventBus();
    let clock = 0;
    const members = new Map<string, Set<string>>([['alice', new Set()]]);
    const visibility = (u: { id: string } | null) =>
      u === null || u.id === 'root' ? '*' : new Set(members.get(u.id) ?? []);
    const hub = new WsHub(bus, { visibility: visibility as never, accessTtlMs: 1000, now: () => clock });
    const a = fakeSocket();
    const anon = fakeSocket();
    const root = fakeSocket();
    const ca = hub.open(a.ws, 'a', undefined, user('alice'))!;
    const cn = hub.open(anon.ws, 'n')!;
    const cr = hub.open(root.ws, 'r', undefined, user('root', 'admin'))!;
    for (const c of [ca, cn, cr]) hub.message(c, JSON.stringify({ type: 'subscribe', projects: '*', hints: true }));
    const task = { type: 'task.changed' as const, projectId: 'p1', taskId: 't1' };

    bus.emit(task);
    bus.emit({ type: 'activity.added', projectId: 'p1', activity: { type: 'task.created', agentName: null } } as never);
    expect(types(a.sent)).toEqual([]);
    expect(types(anon.sent)).toEqual(['task.changed', 'activity.added']);
    expect(types(root.sent)).toEqual(['task.changed', 'activity.added']);

    // direct change: not seen until project.changed clears the cache
    members.get('alice')!.add('p1');
    bus.emit(task);
    expect(types(a.sent)).toEqual([]);
    bus.emit({ type: 'project.changed', projectId: 'p1' });
    bus.emit(task);
    expect(types(a.sent)).toEqual(['project.changed', 'task.changed']);

    // removal: project.changed (passes everywhere) then nothing
    members.get('alice')!.delete('p1');
    bus.emit({ type: 'project.changed', projectId: 'p1' });
    bus.emit(task);
    expect(types(a.sent)).toEqual(['project.changed', 'task.changed', 'project.changed']);

    // TTL expiry picks up a silent change
    members.get('alice')!.add('p1');
    bus.emit(task);
    expect(types(a.sent)).toHaveLength(3);
    clock += 1000;
    bus.emit(task);
    expect(types(a.sent)).toHaveLength(4);
    hub.dispose();
  });

  it('applies the check to the replay on the first subscribe', () => {
    const bus = new EventBus();
    const hub = new WsHub(bus, { visibility: () => new Set(['p2']) });
    const s = fakeSocket();
    const c = hub.open(s.ws, 'k', undefined, user('bob'))!;
    bus.emit({ type: 'task.changed', projectId: 'p1' });
    bus.emit({ type: 'task.changed', projectId: 'p2' });
    hub.message(c, JSON.stringify({ type: 'subscribe', projects: '*', hints: false }));
    const events = s.sent.filter((m) => m.type === 'event') as { event: ServerEvent }[];
    expect(events.map((m) => m.event.projectId)).toEqual(['p2']);
    hub.dispose();
  });
});
