import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices } from '../services/index.js';

const TOKEN = 'server-token-abcdefghijklmnop';
let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

function stack() {
  const { sqlite, db } = openDb(':memory:');
  const services = createServices(db, new EventBus());
  const mcp = createMcpHandler(services);
  const app = createApp({
    services,
    bus: new EventBus(),
    mcp,
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    auth: { token: TOKEN, source: 'flag', requireLoopback: false },
    isLoopbackPeer: () => false,
  });
  cleanup.push(async () => {
    app.ws.hub.dispose();
    await mcp.close();
    sqlite.close();
  });
  const call = (method: string, body?: unknown) =>
    Promise.resolve(
      app.request('/api/config', {
        method,
        headers: { host: 'localhost:4000', authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return { services, call };
}

const fieldValue = (j: { fields: { key: string; value: unknown }[] }, key: string) =>
  j.fields.find((f) => f.key === key)?.value;

describe('/api/config', () => {
  it('GET returns the contract shape with the defaults', async () => {
    const { call } = stack();
    const j = await (await call('GET')).json();
    expect(j.service).toBe('awm');
    expect(fieldValue(j, 'staleAfterMin')).toBe(15);
    expect(fieldValue(j, 'archiveAfterDays')).toBe(14);
  });

  it('PATCH applies to the services and persists; unknown key / invalid value is a 400 that changes nothing', async () => {
    const { call, services } = stack();
    const ok = await call('PATCH', { staleAfterMin: 30 });
    expect(ok.status).toBe(200);
    expect(fieldValue(await ok.json(), 'staleAfterMin')).toBe(30);
    expect(services.agents.staleAfterMs).toBe(30 * 60_000);
    expect(services.serverSettings.archiveAfterDays()).toBe(14);

    for (const bad of [{ nope: 1 }, { staleAfterMin: -1 }, { staleAfterMin: 5, archiveAfterDays: 'x' }]) {
      const r = await call('PATCH', bad);
      expect(r.status).toBe(400);
      expect(typeof (await r.json()).error).toBe('string');
    }
    expect(services.serverSettings.get()).toEqual({ staleAfterMin: 30, archiveAfterDays: 14 });
  });
});
