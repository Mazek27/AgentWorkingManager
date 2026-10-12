import { mkdtempSync, rmSync } from 'node:fs';
import { type AddressInfo, connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { AWM_WS_PROTOCOL, type Meta, type RegisterAgentResult, type TaskDetail, WS_CLOSE_SERVICE_RESTART } from '@awm/shared';
import { msFromEnv, startServer, type RunningServer, type StartServerOptions } from './server.js';

const dirs: string[] = [];
const servers: RunningServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'awm-server-'));
  dirs.push(dir);
  return dir;
}

/** A free port: the Host allowlist is built from the configured port, so `port: 0` would answer 403. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function start(opts: StartServerOptions = {}, dir = tempDir()): Promise<RunningServer> {
  const server = await startServer({
    port: await freePort(),
    staticDir: join(dir, 'no-ui'),
    dbPath: join(dir, 'awm.db'),
    awmHome: dir,
    quiet: true,
    handleSignals: false,
    webhooks: false,
    archiveAfterDays: 0,
    ...opts,
  });
  servers.push(server);
  return server;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('msFromEnv', () => {
  it('parses whole ms >= 0 and falls back (with a warning) otherwise', () => {
    expect(msFromEnv('X', undefined, 7)).toBe(7);
    expect(msFromEnv('X', ' ', 7)).toBe(7);
    expect(msFromEnv('X', '0', 7)).toBe(0);
    expect(msFromEnv('X', '3000', 7)).toBe(3000);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(msFromEnv('X', '-1', 7)).toBe(7);
    expect(msFromEnv('X', '1.5', 7)).toBe(7);
    expect(msFromEnv('X', 'soon', 7)).toBe(7);
    expect(warn).toHaveBeenCalledTimes(3);
  });
});

describe('graceful shutdown', () => {
  it('close() with the default options is fast and idempotent', async () => {
    const server = await start();
    expect((await fetch(`${server.url}/api/health`)).status).toBe(200);
    const t0 = Date.now();
    const first = server.close();
    expect(server.close()).toBe(first);
    await first;
    expect(Date.now() - t0).toBeLessThan(1000);
    await expect(fetch(`${server.url}/api/health`)).rejects.toThrow();
  });

  it('answers readiness 503 draining during the drain delay; plain health and other requests stay 200', async () => {
    const server = await start({ drainDelayMs: 300 });
    const ok = await fetch(`${server.url}/api/health`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'ok', name: 'awm' });
    const ready = await fetch(`${server.url}/api/health?ready=1`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ status: 'ok' });

    const closing = server.close();
    const draining = await fetch(`${server.url}/api/health?ready=1`);
    expect(draining.status).toBe(503);
    expect(draining.headers.get('cache-control')).toBe('no-store');
    expect(draining.headers.get('connection')).toBe('close');
    expect(await draining.json()).toMatchObject({ status: 'draining', name: 'awm', protocolVersion: expect.any(Number) });
    const health = await fetch(`${server.url}/api/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok', name: 'awm' });
    const meta = await fetch(`${server.url}/api/meta`);
    expect(meta.status).toBe(200);
    expect(await fetch(`${server.url}/api/projects`).then((r) => r.status)).toBe(200);

    await closing;
    await expect(fetch(`${server.url}/api/health`)).rejects.toThrow();
  });

  it('closes open WebSockets with 1012 on drain and counts them in the report', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const server = await start({ quiet: false });
    const ws = new WebSocket(`ws://localhost:${server.port}/api/ws`, [AWM_WS_PROTOCOL]);
    ws.on('error', () => {});
    await new Promise<void>((resolve) => ws.once('message', () => resolve())); // hello
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    await server.close();
    expect(await closed).toBe(WS_CLOSE_SERVICE_RESTART);
    expect(log.mock.calls.map((c) => String(c[0]))).toContain('[awm] drained (0 in-flight request(s) finished, 1 WebSocket(s) closed)');
  });

  it('reports features.ws in /api/meta and refuses the upgrade with ws: false (AWM_WS=off)', async () => {
    const on = await start();
    expect(((await (await fetch(`${on.url}/api/meta`)).json()) as Meta).features).toEqual({ ws: true, wsReads: true });

    const off = await start({ ws: false });
    expect(((await (await fetch(`${off.url}/api/meta`)).json()) as Meta).features).toEqual({ ws: false, wsReads: false });
    const ws = new WebSocket(`ws://localhost:${off.port}/api/ws`, [AWM_WS_PROTOCOL]);
    ws.on('error', () => {});
    const status = await new Promise<number>((resolve) => ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0)));
    expect(status).toBe(404);
    ws.terminate();
  });

  it('ends open SSE streams cleanly', async () => {
    const server = await start();
    const res = await fetch(`${server.url}/api/events`);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const hello = new TextDecoder().decode((await reader.read()).value);
    expect(hello).toContain('event: hello');

    const t0 = Date.now();
    await server.close();
    let done = false;
    while (!done) ({ done } = await reader.read());
    expect(done).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('returns an in-flight wait_for_answer early as timed out, then closes', async () => {
    const server = await start();
    const client = new Client({ name: 'awm-test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`)));
    const call = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      if (res.isError) throw new Error(`${name} failed: ${JSON.stringify(res.content)}`);
      return res.structuredContent as T;
    };
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', { name: 'drain', project: 'drain' });
    const task = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Drain' });
    const asked = await call<{ questionId: string }>('ask_human', { taskId: task.id, question: 'Go?', agentId });

    const t0 = Date.now();
    const waiting = call('wait_for_answer', { questionId: asked.questionId, timeoutSec: 60, agentId });
    await sleep(100);
    const closing = server.close();
    await expect(waiting).resolves.toMatchObject({ questionId: asked.questionId, status: 'open', timedOut: true });
    await closing;
    expect(Date.now() - t0).toBeLessThan(5000);
    await client.close().catch(() => {});
  });

  it('cuts requests still in flight after drainTimeoutMs', async () => {
    const server = await start({ drainTimeoutMs: 200 });
    const { port } = server;
    // A request whose body never arrives stays in flight.
    const socket = connect(port, '127.0.0.1');
    const ended = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    socket.on('error', () => {});
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    socket.write(
      `POST /api/projects HTTP/1.1\r\nHost: localhost:${port}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"name":`,
    );
    await sleep(100);

    const t0 = Date.now();
    await server.close();
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(190);
    expect(elapsed).toBeLessThan(2000);
    await ended;
  });
});

describe('leader lease in startServer', () => {
  it('only one of two servers on one DB leads; closing it hands the lease to the other', async () => {
    const dir = tempDir();
    const leaderLease = { renewMs: 50 };
    const a = await start({ leaderLease }, dir);
    const b = await start({ leaderLease }, dir);
    const probe = new Database(join(dir, 'awm.db'), { readonly: true });
    try {
      const holder = () => probe.prepare("SELECT holder FROM leases WHERE name = 'leader'").pluck().get() as string | undefined;
      const first = holder();
      expect(first).toEqual(expect.stringContaining(`:${process.pid}:`));
      await sleep(150); // b keeps trying, a keeps renewing
      expect(holder()).toBe(first);

      await a.close();
      await sleep(150);
      const second = holder();
      expect(second).toEqual(expect.any(String));
      expect(second).not.toBe(first);
      await b.close();
      expect(holder()).toBeUndefined(); // released on close
    } finally {
      probe.close();
    }
  });
});

describe('startup on a database migrated by a newer release', () => {
  it('warns about unknown migrations and keeps running', async () => {
    const dir = tempDir();
    const first = await start({}, dir);
    await first.close();
    const raw = new Database(join(dir, 'awm.db'));
    raw.prepare('INSERT INTO _migrations (id, applied_at) VALUES (?, ?)').run('9999_future', new Date().toISOString());
    raw.close();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const server = await start({}, dir);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('9999_future'));
    expect((await fetch(`${server.url}/api/health`)).status).toBe(200);
  });
});
