import type { AddressInfo } from 'node:net';
import { AWM_PROTOCOL_VERSION } from '@awm/shared';
import { type ServerType, serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { startServer } from '../server.js';
import { createServices, type Services } from '../services/index.js';
import {
  createRateLimiter,
  DEFAULT_LIMITS,
  importBodyMax,
  isImportRequest,
  type LimitsConfig,
  limitsLogLine,
  loadLimits,
  MAX_RATE_KEYS,
} from './limits.js';

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
  vi.unstubAllEnvs();
});

const REMOTE = '203.0.113.7';

interface Harness {
  app: Hono;
  services: Services;
  clock: { t: number };
}

/** createApp with explicit limits, an injected clock and client IP; Host defaults to localhost:4000. */
function makeApp(limits: Partial<LimitsConfig> = {}, opts: { ip?: string | (() => string) } = {}): Harness {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  const services = createServices(db, bus);
  const mcp = createMcpHandler(services);
  const clock = { t: 1_000_000 };
  const ip = opts.ip ?? REMOTE;
  const app = createApp({
    services,
    bus,
    mcp,
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    limits: { ...DEFAULT_LIMITS, ...limits },
    now: () => clock.t,
    clientIp: typeof ip === 'function' ? ip : () => ip,
  });
  const raw = app.request.bind(app) as (input: string, init?: RequestInit) => Response | Promise<Response>;
  app.request = ((input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has('host')) headers.set('host', 'localhost:4000');
    return raw(input, { ...init, headers });
  }) as typeof app.request;
  cleanup.push(async () => {
    await mcp.close();
    sqlite.close();
  });
  return { app, services, clock };
}

const json = { 'content-type': 'application/json' };
const mcpHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const createProject = (app: Hono, name: string) =>
  app.request('/api/projects', { method: 'POST', headers: json, body: JSON.stringify({ name }) });

/** A JSON body of exactly `bytes` bytes: `{"name":"xxx..."}`. */
const bodyOfSize = (bytes: number) => JSON.stringify({ name: 'x'.repeat(bytes - '{"name":""}'.length) });

/** A ReadableStream (no Content-Length, i.e. chunked) of `text` in `chunk`-byte pieces. */
function streamOf(text: string, chunk = 512): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(i, i + chunk));
      i += chunk;
    },
  });
}

const streamInit = (text: string, headers: Record<string, string>) =>
  ({ method: 'POST', headers, body: streamOf(text), duplex: 'half' }) as RequestInit;

describe('loadLimits', () => {
  it('uses the defaults when the env is empty', () => {
    expect(loadLimits({})).toEqual({
      maxBodyBytes: 1_048_576,
      importMaxBytes: 10 * 1024 * 1024,
      rateLimit: 600,
      rateWindowMs: 60_000,
      rateLimitLoopback: false,
    });
    expect(loadLimits({ AWM_RATE_LIMIT: '  ', AWM_MAX_BODY_BYTES: '' })).toEqual(DEFAULT_LIMITS);
  });

  it('reads valid values and accepts 0 to disable', () => {
    expect(
      loadLimits({
        AWM_MAX_BODY_BYTES: '0',
        AWM_IMPORT_MAX_BYTES: '0',
        AWM_RATE_LIMIT: '0',
        AWM_RATE_WINDOW_MS: '1000',
        AWM_RATE_LIMIT_LOOPBACK: '1',
      }),
    ).toEqual({
      maxBodyBytes: 0,
      importMaxBytes: 0,
      rateLimit: 0,
      rateWindowMs: 1000,
      rateLimitLoopback: true,
    });
    expect(loadLimits({ AWM_RATE_LIMIT: ' 25 ' }).rateLimit).toBe(25);
  });

  it('rejects invalid values naming the variable', () => {
    for (const [name, value] of [
      ['AWM_RATE_LIMIT', 'abc'],
      ['AWM_RATE_LIMIT', '-1'],
      ['AWM_MAX_BODY_BYTES', '1.5'],
      ['AWM_MAX_BODY_BYTES', '1e6'],
      ['AWM_IMPORT_MAX_BYTES', '-5'],
      ['AWM_IMPORT_MAX_BYTES', '10MB'],
      ['AWM_RATE_WINDOW_MS', '999'],
      ['AWM_RATE_WINDOW_MS', '0'],
    ] as const) {
      expect(() => loadLimits({ [name]: value })).toThrow(name);
    }
  });

  it('describes the limits in one log line', () => {
    expect(limitsLogLine(DEFAULT_LIMITS)).toBe(
      'limits: body <= 1048576 bytes (import <= 10485760 bytes), 600 requests / 60 s per IP for /api and /mcp each (loopback exempt)',
    );
    expect(limitsLogLine({ ...DEFAULT_LIMITS, maxBodyBytes: 0, rateLimit: 0 })).toBe(
      'limits: body unlimited, rate unlimited',
    );
    expect(limitsLogLine({ ...DEFAULT_LIMITS, importMaxBytes: 0, rateLimit: 0 })).toBe(
      'limits: body <= 1048576 bytes (import unlimited), rate unlimited',
    );
    expect(limitsLogLine({ ...DEFAULT_LIMITS, importMaxBytes: 1000, rateLimit: 0 })).toBe(
      'limits: body <= 1048576 bytes, rate unlimited',
    );
  });

  it('importBodyMax: the larger cap for the import path, 0 when either is off', () => {
    expect(importBodyMax({ maxBodyBytes: 1000, importMaxBytes: 5000 })).toBe(5000);
    expect(importBodyMax({ maxBodyBytes: 9000, importMaxBytes: 5000 })).toBe(9000);
    expect(importBodyMax({ maxBodyBytes: 1000, importMaxBytes: 0 })).toBe(0);
    expect(importBodyMax({ maxBodyBytes: 0, importMaxBytes: 5000 })).toBe(0);
    expect(isImportRequest('POST', '/api/projects/abc/import')).toBe(true);
    expect(isImportRequest('POST', '/api/projects/abc/import/')).toBe(true);
    expect(isImportRequest('GET', '/api/projects/abc/import')).toBe(false);
    expect(isImportRequest('POST', '/api/projects/abc/imports')).toBe(false);
    expect(isImportRequest('POST', '/api/import')).toBe(false);
  });

  it('startServer rejects an invalid env value before opening the database', async () => {
    vi.stubEnv('AWM_RATE_LIMIT', 'abc');
    await expect(
      startServer({ dbPath: ':memory:', port: 0, quiet: true, handleSignals: false, webhooks: false }),
    ).rejects.toThrow('Invalid AWM_RATE_LIMIT="abc"');
  });
});

describe('body limit (REST)', () => {
  it('rejects a Content-Length over the cap with 413 JSON', async () => {
    const { app, services } = makeApp({ maxBodyBytes: 1000 });
    const res = await createProject(app, 'x'.repeat(2000));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'Payload too large', details: { maxBytes: 1000 } });
    expect(services.projects.list()).toHaveLength(0);
  });

  it('accepts a body exactly at the cap', async () => {
    const { app } = makeApp({ maxBodyBytes: 1000 });
    const body = bodyOfSize(1000);
    expect(new TextEncoder().encode(body).length).toBe(1000);
    const res = await app.request('/api/projects', { method: 'POST', headers: json, body });
    expect(res.status).toBe(400); // reached the route: zod rejects the 989-char name, not the size guard
    const ok = await createProject(app, 'fits');
    expect(ok.status).toBe(201);
  });

  it('rejects a chunked body over the cap without side effects', async () => {
    const { app, services } = makeApp({ maxBodyBytes: 1000 });
    const res = await app.request('/api/projects', streamInit(bodyOfSize(5000), json));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'Payload too large', details: { maxBytes: 1000 } });
    expect(services.projects.list()).toHaveLength(0);
    // a chunked body under the cap still parses
    const ok = await app.request('/api/projects', streamInit(JSON.stringify({ name: 'chunked' }), json));
    expect(ok.status).toBe(201);
  });

  it('ignores GET and lets empty POSTs (claim / restore) through', async () => {
    const { app } = makeApp({ maxBodyBytes: 10 });
    expect((await app.request('/api/projects')).status).toBe(200);
    // no body, no content type: reaches the route (404 for the unknown task, not 413 / 415)
    const res = await app.request('/api/tasks/nope/restore', { method: 'POST' });
    expect(res.status).toBe(404);
  });

  it('is off with maxBodyBytes 0', async () => {
    const { app } = makeApp({ maxBodyBytes: 0 });
    expect((await createProject(app, 'x'.repeat(150))).status).toBe(201);
  });
});

describe('rate limit (REST)', () => {
  it('answers 429 with Retry-After after the limit, and the window resets', async () => {
    const { app, clock } = makeApp({ rateLimit: 3, rateWindowMs: 10_000 });
    for (let i = 0; i < 3; i++) expect((await app.request('/api/projects')).status).toBe(200);
    clock.t += 2_500;
    const res = await app.request('/api/projects');
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('8');
    expect(await res.json()).toEqual({ error: 'Too many requests', details: { retryAfterSec: 8 } });
    clock.t += 7_500; // window over
    expect((await app.request('/api/projects')).status).toBe(200);
  });

  it('sends RateLimit-* headers that decrease, also on errors', async () => {
    const { app, clock } = makeApp({ rateLimit: 5, rateWindowMs: 60_000 });
    const a = await app.request('/api/projects');
    expect([
      a.headers.get('ratelimit-limit'),
      a.headers.get('ratelimit-remaining'),
      a.headers.get('ratelimit-reset'),
    ]).toEqual(['5', '4', '60']);
    clock.t += 30_000;
    const b = await app.request('/api/tasks/nope');
    expect(b.status).toBe(404);
    expect([b.headers.get('ratelimit-remaining'), b.headers.get('ratelimit-reset')]).toEqual(['3', '30']);
  });

  it('GET /api/health is not counted and still answers when the budget is spent', async () => {
    const { app } = makeApp({ rateLimit: 2 });
    for (let i = 0; i < 5; i++) {
      const res = await app.request('/api/health');
      expect(res.status).toBe(200);
      expect(res.headers.get('ratelimit-limit')).toBeNull();
    }
    expect((await app.request('/api/projects')).headers.get('ratelimit-remaining')).toBe('1'); // health used none
    expect((await app.request('/api/projects')).status).toBe(200);
    expect((await app.request('/api/projects')).status).toBe(429);
    expect((await app.request('/api/health')).status).toBe(200);
  });

  it('counts /api and /mcp separately', async () => {
    const { app } = makeApp({ rateLimit: 2 });
    for (let i = 0; i < 2; i++) expect((await app.request('/mcp')).status).toBe(405); // 405 counts too
    const res = await app.request('/mcp');
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Rate limit exceeded; retry in 60s.' },
      id: null,
    });
    expect((await app.request('/api/projects')).status).toBe(200);
    expect((await app.request('/api/projects')).status).toBe(200);
    expect((await app.request('/api/projects')).status).toBe(429);
  });

  it('keys by client IP and exempts loopback peers unless AWM_RATE_LIMIT_LOOPBACK', async () => {
    let ip = REMOTE;
    const { app } = makeApp({ rateLimit: 1 }, { ip: () => ip });
    expect((await app.request('/api/projects')).status).toBe(200);
    expect((await app.request('/api/projects')).status).toBe(429);
    ip = '198.51.100.1';
    expect((await app.request('/api/projects')).status).toBe(200);
    ip = '127.0.0.1';
    for (let i = 0; i < 5; i++) {
      const res = await app.request('/api/projects');
      expect(res.status).toBe(200);
      expect(res.headers.get('ratelimit-limit')).toBeNull();
    }
    ip = '::1';
    expect((await app.request('/mcp')).status).toBe(405);
    expect((await app.request('/mcp')).status).toBe(405);

    const strict = makeApp({ rateLimit: 1, rateLimitLoopback: true }, { ip: '127.0.0.1' });
    expect((await strict.app.request('/api/projects')).status).toBe(200);
    expect((await strict.app.request('/api/projects')).status).toBe(429);
  });

  it('does not count or limit OPTIONS preflight', async () => {
    const { app } = makeApp({ rateLimit: 1 });
    for (let i = 0; i < 4; i++) {
      const res = await app.request('/api/projects', {
        method: 'OPTIONS',
        headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'POST' },
      });
      expect(res.status).toBe(204);
    }
    expect((await app.request('/api/projects')).status).toBe(200);
  });

  it('forbidden Host / Origin get 403 without consuming budget', async () => {
    const { app } = makeApp({ rateLimit: 1 });
    for (let i = 0; i < 3; i++) {
      expect((await app.request('/api/projects', { headers: { host: 'evil.example:4000' } })).status).toBe(403);
      expect(
        (
          await app.request('/api/projects', {
            method: 'POST',
            headers: { ...json, origin: 'http://evil.example' },
            body: '{}',
          })
        ).status,
      ).toBe(403);
    }
    expect((await app.request('/api/projects')).status).toBe(200);
  });

  it('is off with rateLimit 0 (no headers)', async () => {
    const { app } = makeApp({ rateLimit: 0 });
    for (let i = 0; i < 5; i++) {
      const res = await app.request('/api/projects');
      expect(res.status).toBe(200);
      expect(res.headers.get('ratelimit-limit')).toBeNull();
    }
  });

  it('keeps the client map bounded', async () => {
    let n = 0;
    const clock = { t: 0 };
    const limiter = createRateLimiter({
      limit: 5,
      windowMs: 60_000,
      group: 'api',
      now: () => clock.t,
      ipOf: () => `10.0.${n >> 8}.${n & 255}`,
    });
    const app = new Hono();
    app.use('*', limiter);
    app.get('/x', (c) => c.text('ok'));
    for (n = 0; n < MAX_RATE_KEYS + 500; n++) {
      const res = await app.request('/x');
      expect(res.status).toBe(200);
    }
    expect(limiter.size()).toBe(MAX_RATE_KEYS);
    clock.t += 60_000; // every window expired: the next sweep empties the map
    for (let i = 0; i < 1000; i++) await app.request('/x');
    expect(limiter.size()).toBeLessThan(1000);
  });
});

describe('limits on /mcp', () => {
  it('oversize POST -> 413 JSON-RPC body, no side effects', async () => {
    const { app, services } = makeApp({ maxBodyBytes: 1000 });
    const call = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'register_agent',
        arguments: { name: 'a', project: 'big', rootPath: 'x'.repeat(2000), protocolVersion: AWM_PROTOCOL_VERSION },
      },
    };
    const res = await app.request('/mcp', { method: 'POST', headers: mcpHeaders, body: JSON.stringify(call) });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Payload too large (max 1000 bytes).' },
      id: null,
    });
    expect(services.projects.list()).toHaveLength(0);
  });

  it('GET /mcp still answers 405', async () => {
    const { app } = makeApp();
    const res = await app.request('/mcp');
    expect(res.status).toBe(405);
    expect(res.headers.get('ratelimit-remaining')).toBe('599');
  });
});

describe('limits over a real socket', () => {
  /** Serves createApp on 127.0.0.1 (port 0); the limiter sees the peer as `ip`. */
  async function realServer(limits: Partial<LimitsConfig>, ip = REMOTE) {
    const { sqlite, db } = openDb(':memory:');
    const services = createServices(db, new EventBus());
    const mcp = createMcpHandler(services);
    let app: Hono | undefined;
    let server: ServerType | undefined;
    const port = await new Promise<number>((resolve) => {
      server = serve(
        { fetch: (req, env) => app!.fetch(req, env), port: 0, hostname: '127.0.0.1' },
        (info: AddressInfo) => resolve(info.port),
      );
    });
    app = createApp({
      services,
      bus: new EventBus(),
      mcp,
      port,
      staticDir: '/nonexistent-awm-static-dir',
      limits: { ...DEFAULT_LIMITS, ...limits },
      clientIp: () => ip,
    });
    cleanup.push(async () => {
      await mcp.close();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      sqlite.close();
    });
    return { url: `http://127.0.0.1:${port}`, services };
  }

  it('a normal MCP client works under the default limits', async () => {
    const { url, services } = await realServer({});
    const client = new Client({ name: 'limits-test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
    cleanup.push(() => client.close());
    const reg = (await client.callTool({
      name: 'register_agent',
      arguments: {
        name: 'limits-agent',
        project: 'limits',
        rootPath: '/tmp/limits',
        protocolVersion: AWM_PROTOCOL_VERSION,
      },
    })) as CallToolResult;
    expect(reg.isError).toBeFalsy();
    const { agentId, projectId } = reg.structuredContent as { agentId: string; projectId: string };
    const created = (await client.callTool({
      name: 'create_task',
      arguments: {
        projectId,
        agentId,
        title: 'T',
        description: 'd'.repeat(10_000),
        subtasks: Array.from({ length: 50 }, (_, i) => `s${i}`),
      },
    })) as CallToolResult;
    expect(created.isError).toBeFalsy();
    expect(services.projects.list().map((p) => p.name)).toEqual(['limits']);
  });

  it('RateLimit-* headers reach the client on successful responses', async () => {
    const { url } = await realServer({ rateLimit: 5 });
    const a = await fetch(`${url}/api/projects`);
    expect(a.status).toBe(200);
    expect(a.headers.get('ratelimit-remaining')).toBe('4');
    const b = await fetch(`${url}/api/projects`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ name: 'p' }),
    });
    expect(b.status).toBe(201);
    expect([b.headers.get('ratelimit-limit'), b.headers.get('ratelimit-remaining')]).toEqual(['5', '3']);
    const m = await fetch(`${url}/mcp`);
    expect(m.status).toBe(405);
    expect(m.headers.get('ratelimit-remaining')).toBe('4');
  });

  it('rejects a chunked oversize MCP POST through the SDK transport path', async () => {
    const { url, services } = await realServer({ maxBodyBytes: 1000 });
    const call = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'register_agent',
        arguments: { name: 'a', project: 'big', rootPath: 'x'.repeat(5000), protocolVersion: AWM_PROTOCOL_VERSION },
      },
    };
    const res = await fetch(`${url}/mcp`, streamInit(JSON.stringify(call), mcpHeaders));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Payload too large (max 1000 bytes).' },
      id: null,
    });
    expect(services.projects.list()).toHaveLength(0);
  });

  it('rejects a chunked oversize REST POST', async () => {
    const { url, services } = await realServer({ maxBodyBytes: 1000 });
    const res = await fetch(`${url}/api/projects`, streamInit(bodyOfSize(4000), json));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'Payload too large', details: { maxBytes: 1000 } });
    expect(services.projects.list()).toHaveLength(0);
  });

  it('the default client IP is the socket peer, so a real loopback client is exempt', async () => {
    const { sqlite, db } = openDb(':memory:');
    const services = createServices(db, new EventBus());
    const mcp = createMcpHandler(services);
    let app: Hono | undefined;
    let server: ServerType | undefined;
    const port = await new Promise<number>((resolve) => {
      server = serve(
        { fetch: (req, env) => app!.fetch(req, env), port: 0, hostname: '127.0.0.1' },
        (info: AddressInfo) => resolve(info.port),
      );
    });
    app = createApp({
      services,
      bus: new EventBus(),
      mcp,
      port,
      staticDir: '/nonexistent-awm-static-dir',
      limits: { ...DEFAULT_LIMITS, rateLimit: 1 },
    });
    cleanup.push(async () => {
      await mcp.close();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      sqlite.close();
    });
    for (let i = 0; i < 3; i++) expect((await fetch(`http://127.0.0.1:${port}/api/projects`)).status).toBe(200);
  });
});
