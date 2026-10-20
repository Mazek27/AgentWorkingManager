import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { configureLogger, createLogger, type LoggerConfig, resetLogger } from '../log.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices } from '../services/index.js';
import { onError } from './errors.js';
import { accessLog, getRequestId, REQUEST_ID_HEADER, requestId } from './request-id.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  resetLogger();
  for (const fn of cleanup.splice(0)) await fn();
});

function sink(level: LoggerConfig['level'] = 'debug') {
  const lines: string[] = [];
  const config: LoggerConfig = { level, format: 'json', stream: { write: (s: string) => lines.push(s) } };
  return { config, records: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

describe('requestId()', () => {
  const bare = () => {
    const app = new Hono();
    app.use('*', requestId());
    app.get('/id', (c) => c.text(getRequestId(c) ?? 'none'));
    app.get('/raw', () => new Response('raw'));
    return app;
  };

  it('keeps a sane incoming id and echoes it on the response', async () => {
    const res = await bare().request('/id', { headers: { [REQUEST_ID_HEADER]: 'abc-123_x.y' } });
    expect(res.headers.get(REQUEST_ID_HEADER)).toBe('abc-123_x.y');
    expect(await res.text()).toBe('abc-123_x.y');
  });

  it('replaces a missing, too long or odd id with a generated one', async () => {
    for (const incoming of [undefined, 'a'.repeat(129), 'has space', 'semi;colon', '']) {
      const res = await bare().request(
        '/id',
        incoming === undefined ? {} : { headers: { [REQUEST_ID_HEADER]: incoming } },
      );
      const id = res.headers.get(REQUEST_ID_HEADER);
      expect(id).toMatch(/^[A-Za-z0-9_-]{16}$/);
      expect(await res.text()).toBe(id);
    }
    const ok = 'b'.repeat(128);
    expect((await bare().request('/id', { headers: { [REQUEST_ID_HEADER]: ok } })).headers.get(REQUEST_ID_HEADER)).toBe(
      ok,
    );
  });

  it('also sets the header on a raw Response', async () => {
    const res = await bare().request('/raw', { headers: { [REQUEST_ID_HEADER]: 'r1' } });
    expect(res.headers.get(REQUEST_ID_HEADER)).toBe('r1');
    expect(await res.text()).toBe('raw');
  });
});

describe('accessLog()', () => {
  const withLog = (level: 'debug' | 'info', cfgLevel: LoggerConfig['level'] = 'debug') => {
    const s = sink(cfgLevel);
    configureLogger({ level: 'silent' }); // onError's own record goes to the global logger
    const app = new Hono();
    app.use('*', requestId());
    app.use('*', accessLog({ level, log: createLogger({ config: s.config, fields: { subsystem: 'http' } }) }));
    app.use('*', async (c, next) => {
      if (c.req.header('x-user')) c.set('userId', c.req.header('x-user')!);
      await next();
    });
    app.onError(onError);
    app.get('/api/health', (c) => c.json({ status: 'ok' }));
    app.get('/api/x', (c) => c.json({ ok: true }, 201));
    app.get('/api/boom', () => {
      throw new Error('kaboom');
    });
    return { app, records: s.records };
  };

  it('writes one record per request with method, path, status, ms, requestId, agentId and userId', async () => {
    const { app, records } = withLog('info');
    await app.request('/api/x?token=secret', {
      headers: { [REQUEST_ID_HEADER]: 'req-1', 'x-awm-agent-id': ' agent-7 ', 'x-user': 'u1' },
    });
    const [r] = records();
    expect(r).toMatchObject({
      level: 'info',
      subsystem: 'http',
      msg: 'request',
      method: 'GET',
      path: '/api/x',
      status: 201,
      requestId: 'req-1',
      agentId: 'agent-7',
      userId: 'u1',
    });
    expect(typeof r!.ms).toBe('number');
    expect(JSON.stringify(r)).not.toContain('secret');
  });

  it('leaves agentId / userId out when absent and logs the 500 status', async () => {
    const { app, records } = withLog('info');
    const res = await app.request('/api/boom');
    expect(res.status).toBe(500);
    const access = records().find((r) => r.msg === 'request')!;
    expect(access).toMatchObject({ status: 500, path: '/api/boom' });
    expect(access).not.toHaveProperty('agentId');
    expect(access).not.toHaveProperty('userId');
  });

  it('logs /api/health at debug only; the debug level is hidden under info', async () => {
    const a = withLog('info');
    await a.app.request('/api/health');
    expect(a.records()).toMatchObject([{ level: 'debug', path: '/api/health' }]);

    const b = withLog('debug', 'info');
    await b.app.request('/api/x');
    await b.app.request('/api/health');
    expect(b.records()).toEqual([]);
  });
});

describe('createApp wiring', () => {
  function makeApp() {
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
      auth: { token: 'tok-123', source: 'flag', requireLoopback: false },
      isLoopbackPeer: () => false,
    });
    cleanup.push(async () => {
      await mcp.close();
      sqlite.close();
    });
    return { app, services };
  }

  it('puts x-request-id on every answer, also the Host guard 403 and the 401', async () => {
    const { app } = makeApp();
    const forbidden = await app.request('/api/projects', { headers: { host: 'evil.example' } });
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get(REQUEST_ID_HEADER)).toMatch(/^[A-Za-z0-9_-]{16}$/);
    const unauthorized = await app.request('/api/projects', {
      headers: { host: 'localhost:4000', [REQUEST_ID_HEADER]: 'trace-1' },
    });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get(REQUEST_ID_HEADER)).toBe('trace-1');
    const notFound = await app.request('/nope', { headers: { host: 'localhost:4000' } });
    expect(notFound.headers.get(REQUEST_ID_HEADER)).toBeTruthy();
    // `/mcp` answers with a raw Response from the MCP transport.
    const mcp = await app.request('/mcp', {
      method: 'POST',
      headers: {
        host: 'localhost:4000',
        authorization: 'Bearer tok-123',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        [REQUEST_ID_HEADER]: 'mcp-1',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      }),
    });
    expect(mcp.status).toBe(200);
    expect(mcp.headers.get(REQUEST_ID_HEADER)).toBe('mcp-1');
    await mcp.body?.cancel();
  });

  it('exposes x-request-id to the dev UI origin (CORS)', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/health', {
      headers: { host: 'localhost:4000', origin: 'http://localhost:5173' },
    });
    expect(res.headers.get('access-control-expose-headers')).toContain('x-request-id');
  });

  it('logs the signed-in user id from the auth guard', async () => {
    const { app, services } = makeApp();
    const s = sink();
    configureLogger({ ...s.config });
    const issued = services.users.create({ name: 'Mo', role: 'member' });
    const res = await app.request('/api/projects', {
      headers: { host: 'localhost:4000', authorization: `Bearer ${issued.token}` },
    });
    expect(res.status).toBe(200);
    expect(s.records().find((r) => r.msg === 'request')).toMatchObject({
      path: '/api/projects',
      status: 200,
      userId: issued.user.id,
    });
  });
});

describe('onError', () => {
  it('logs an unexpected error through the http logger with the request id', async () => {
    const s = sink();
    configureLogger({ ...s.config });
    const app = new Hono();
    app.use('*', requestId());
    app.onError(onError);
    app.post('/api/fail', () => {
      throw new Error('kaboom');
    });
    const res = await app.request('/api/fail', { method: 'POST', headers: { [REQUEST_ID_HEADER]: 'err-1' } });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(s.records()).toMatchObject([
      {
        level: 'error',
        subsystem: 'http',
        msg: 'unhandled error',
        method: 'POST',
        path: '/api/fail',
        requestId: 'err-1',
        err: { name: 'Error', message: 'kaboom' },
      },
    ]);
  });
});
