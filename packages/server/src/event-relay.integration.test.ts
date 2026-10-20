import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AWM_WS_PROTOCOL } from '@awm/shared';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { cliBus } from './event-relay.js';
import { type RunningServer, startServer } from './server.js';

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
  delete process.env.AWM_EVENT_RELAY;
});

async function boot(dir: string): Promise<{ srv: RunningServer; port: number }> {
  const port = await freePort();
  const srv = await startServer({
    port,
    dbPath: join(dir, 'awm.db'),
    awmHome: dir,
    quiet: true,
    handleSignals: false,
    webhooks: false,
    noAuth: true,
    schedulerIntervalMs: 0,
  });
  cleanup.push(() => srv.close());
  return { srv, port };
}

type Msg = { type?: string; event?: unknown };

/** WebSocket client collecting every message except hello / pong. */
async function client(port: number): Promise<Msg[]> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, [AWM_WS_PROTOCOL]);
  const got: Msg[] = [];
  let hello = false;
  ws.on('message', (d) => {
    const m = JSON.parse(String(d)) as Msg;
    if (m.type === 'hello') hello = true;
    else if (m.type !== 'pong') got.push(m);
  });
  ws.on('error', () => {});
  cleanup.push(() => ws.terminate());
  await vi.waitFor(() => expect(hello).toBe(true), { timeout: 3000 });
  ws.send(JSON.stringify({ type: 'subscribe', projects: '*', hints: false }));
  return got;
}

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'awm-relay-int-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const count = (dir: string) => {
  const raw = new Database(join(dir, 'awm.db'), { readonly: true });
  try {
    return (raw.prepare('SELECT count(*) AS n FROM server_events').get() as { n: number }).n;
  } finally {
    raw.close();
  }
};

const post = (port: number, path: string, body: unknown) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => r.json() as Promise<{ id: string }>);

describe('event relay across two servers on one database', () => {
  it('a REST write on A reaches B exactly once, A exactly once, with one outbox row per emit', async () => {
    const dir = tmp();
    const a = await boot(dir);
    const b = await boot(dir);
    const onA = await client(a.port);
    const onB = await client(b.port);

    await post(a.port, '/api/projects', { name: 'Relay' });

    await vi.waitFor(() => expect(onB.length).toBeGreaterThan(0), { timeout: 3000 });
    // Wait past two more poll intervals: a duplicate (re-relay) would show up now.
    await new Promise((r) => setTimeout(r, 1200));
    expect(onA.length).toBeGreaterThan(0);
    expect(onB.map((m) => m.event)).toEqual(onA.map((m) => m.event));
    // Exactly one outbox row per emit: B never re-inserted the relayed events.
    expect(count(dir)).toBe(onA.length);
  }, 10_000);

  it('a CLI-style writer (cliBus on another handle) reaches the server clients once', async () => {
    const dir = tmp();
    const a = await boot(dir);
    const onA = await client(a.port);
    const raw = new Database(join(dir, 'awm.db'));
    cleanup.push(() => raw.close());
    const before = count(dir);
    cliBus(raw).emit({ type: 'task.changed', projectId: 'p1', taskId: 't1' } as never);

    await vi.waitFor(() => expect(onA.length).toBeGreaterThan(0), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 1200));
    expect(onA).toHaveLength(1);
    expect(count(dir)).toBe(before + 1);
  }, 10_000);

  it('AWM_EVENT_RELAY=off inserts no rows and relays nothing', async () => {
    process.env.AWM_EVENT_RELAY = 'off';
    const dir = tmp();
    const a = await boot(dir);
    const b = await boot(dir);
    const onB = await client(b.port);
    await post(a.port, '/api/projects', { name: 'No relay' });
    await new Promise((r) => setTimeout(r, 1200));
    expect(count(dir)).toBe(0);
    expect(onB).toHaveLength(0);
  }, 10_000);
});
