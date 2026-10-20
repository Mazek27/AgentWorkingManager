import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { WebhookEnvelope } from '@awm/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DeliveryJob } from '../services/index.js';
import {
  buildRequest,
  classifyError,
  classifyResponse,
  httpSend,
  InvalidRequestError,
  parseRetryAfter,
  signatureFor,
  TimeoutError,
} from './send.js';
import { BlockedAddressError, type LookupAll, type WebhookPolicy } from './ssrf.js';

const envelope: WebhookEnvelope = {
  version: 1,
  event: 'note.added',
  activityId: 'a1',
  occurredAt: '2026-10-08T12:00:00.000Z',
  project: { id: 'p1', name: 'demo' },
  task: { id: 't1', title: 'Task', status: 'todo' },
  subtask: null,
  agent: null,
  data: { text: 'hi' },
  url: null,
};

const job = (over: Partial<DeliveryJob['webhook']> = {}): DeliveryJob => ({
  delivery: {
    id: 'd1',
    webhookId: 'w1',
    projectId: 'p1',
    activityId: 'a1',
    event: 'note.added',
    status: 'sending',
    attempts: 0,
    nextAttemptAt: null,
    lastAttemptAt: null,
    responseStatus: null,
    responseSnippet: null,
    error: null,
    durationMs: null,
    createdAt: '2026-10-08T12:00:00.000Z',
    updatedAt: '2026-10-08T12:00:00.000Z',
    envelope,
  },
  webhook: { id: 'w1', url: 'https://example.com/hook', format: 'json', secret: null, headers: null, ...over },
});

describe('buildRequest', () => {
  it('signs "<timestamp>.<body>" with HMAC-SHA256 and sets the AWM headers', () => {
    const secret = 'super-secret-value';
    const req = buildRequest(job({ secret, headers: { Authorization: 'Bearer x' } }), {
      nowMs: 1_760_000_000_500,
      userAgent: 'AWM-Webhook/test',
    });
    const expected = createHmac('sha256', secret).update(`1760000000.${req.body}`).digest('hex');
    expect(req.headers).toMatchObject({
      'Content-Type': 'application/json',
      'User-Agent': 'AWM-Webhook/test',
      'X-AWM-Event': 'note.added',
      'X-AWM-Delivery': 'd1',
      'X-AWM-Timestamp': '1760000000',
      'X-AWM-Signature': `sha256=${expected}`,
      Authorization: 'Bearer x',
    });
    expect(signatureFor(secret, 1760000000, req.body)).toBe(`sha256=${expected}`);
    expect(JSON.parse(req.body)).toEqual(envelope);
  });

  it('omits the signature without a secret and adds ntfy headers', () => {
    const req = buildRequest(job({ format: 'ntfy' }), { nowMs: 0, userAgent: 'ua' });
    expect(req.headers['X-AWM-Signature']).toBeUndefined();
    expect(req.headers).toMatchObject({
      'Content-Type': 'text/plain; charset=utf-8',
      Title: 'AWM: demo',
      Tags: 'memo',
    });
  });

  it('rejects CR/LF in header values and reserved header names', () => {
    expect(() => buildRequest(job({ headers: { 'X-Evil': 'a\r\nHost: x' } }), { nowMs: 0, userAgent: 'ua' })).toThrow(
      InvalidRequestError,
    );
    expect(() => buildRequest(job({ headers: { 'X-AWM-Signature': 'x' } }), { nowMs: 0, userAgent: 'ua' })).toThrow(
      InvalidRequestError,
    );
  });
});

describe('classify', () => {
  const res = (status: number, retryAfter: string | null = null) => ({ status, retryAfter, snippet: '' });
  it('maps statuses to ok / retryable / final', () => {
    expect(classifyResponse(res(204), 5, 0)).toMatchObject({ ok: true, responseStatus: 204, durationMs: 5 });
    expect(classifyResponse(res(302), 5, 0)).toMatchObject({
      ok: false,
      retryable: false,
      error: 'redirect not followed',
    });
    expect(classifyResponse(res(404), 5, 0)).toMatchObject({ ok: false, retryable: false, error: 'HTTP 404' });
    for (const s of [408, 425, 429, 500, 502, 503]) expect(classifyResponse(res(s), 5, 0).retryable).toBe(true);
    expect(classifyResponse(res(429, '120'), 5, 0).retryAfterMs).toBe(120_000);
    expect(
      classifyResponse(res(503, 'Wed, 08 Oct 2026 12:01:00 GMT'), 5, Date.parse('2026-10-08T12:00:00Z')).retryAfterMs,
    ).toBe(60_000);
    expect(classifyResponse(res(500, '120'), 5, 0).retryAfterMs).toBeUndefined();
  });

  it('treats blocked addresses and invalid requests as final, network errors as retryable', () => {
    expect(classifyError(new BlockedAddressError('blocked address 10.0.0.1'), 1)).toMatchObject({
      retryable: false,
      error: 'blocked address 10.0.0.1',
    });
    expect(classifyError(new InvalidRequestError('bad'), 1).retryable).toBe(false);
    expect(classifyError(Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }), 1)).toMatchObject({
      retryable: true,
      error: 'ECONNREFUSED: connect refused',
    });
    expect(classifyError(new TimeoutError(100), 1)).toMatchObject({ retryable: true, error: 'timeout after 100 ms' });
  });

  it('parses Retry-After', () => {
    expect(parseRetryAfter(null, 0)).toBeUndefined();
    expect(parseRetryAfter('7', 0)).toBe(7000);
    expect(parseRetryAfter('soon', 0)).toBeUndefined();
  });
});

describe('httpSend (local server)', () => {
  let server: http.Server;
  let port: number;
  const hits: Array<{ url: string; headers: http.IncomingHttpHeaders; body: string }> = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        hits.push({ url: req.url ?? '', headers: req.headers, body });
        if (req.url === '/ok') res.writeHead(200, { 'content-type': 'text/plain' }).end('fine');
        else if (req.url === '/big') res.writeHead(500).end('x'.repeat(100_000));
        else if (req.url === '/redirect') res.writeHead(302, { location: '/ok' }).end();
        else if (req.url === '/slow') setTimeout(() => res.writeHead(200).end('late'), 2000);
        else res.writeHead(404).end('nope');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const lan = (): WebhookPolicy => ({ allowPrivate: true, selfPort: 1 });
  // Names resolve through this fake instead of real DNS: a getaddrinfo call queues behind fs work in libuv's
  // thread pool and, under a loaded parallel run, could outlast the request deadline (TimeoutError, not Blocked).
  const resolve: LookupAll = (_host, _opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
  const send = (path: string, policy = lan(), timeoutMs = 2000, host = '127.0.0.1') =>
    httpSend(
      {
        url: `http://${host}:${port}${path}`,
        headers: { 'Content-Type': 'application/json', 'X-AWM-Delivery': 'd1' },
        body: '{"a":1}',
      },
      { timeoutMs, policy, resolve },
    );

  it('posts the body and headers and reads the response', async () => {
    const res = await send('/ok');
    expect(res).toEqual({ status: 200, retryAfter: null, snippet: 'fine' });
    const hit = hits.at(-1)!;
    expect(hit).toMatchObject({ url: '/ok', body: '{"a":1}' });
    expect(hit.headers['x-awm-delivery']).toBe('d1');
    expect(hit.headers['content-length']).toBe('7');
  });

  it('reads at most 1 KiB of the response', async () => {
    const res = await send('/big');
    expect(res.status).toBe(500);
    expect(res.snippet.length).toBeLessThanOrEqual(1024);
  });

  it('does not follow redirects', async () => {
    const before = hits.length;
    const res = await send('/redirect');
    expect(res.status).toBe(302);
    await new Promise((r) => setTimeout(r, 50));
    expect(hits.slice(before).map((h) => h.url)).toEqual(['/redirect']);
  });

  it('times out a slow target', async () => {
    await expect(send('/slow', lan(), 150)).rejects.toBeInstanceOf(TimeoutError);
  });

  it('blocks private literals and names by default, and AWM own port always', async () => {
    const before = hits.length;
    await expect(send('/ok', { allowPrivate: false, selfPort: null })).rejects.toBeInstanceOf(BlockedAddressError);
    await expect(send('/ok', { allowPrivate: false, selfPort: null }, 2000, 'localhost')).rejects.toBeInstanceOf(
      BlockedAddressError,
    );
    await expect(send('/ok', { allowPrivate: true, selfPort: port })).rejects.toThrow(/own port/);
    expect(hits.length).toBe(before);
  });

  it('connects to the address a name resolved to (pinned lookup)', async () => {
    const res = await send('/ok', lan(), 2000, 'hook.test');
    expect(res.status).toBe(200);
    expect(hits.at(-1)!.headers.host).toBe(`hook.test:${port}`);
  });

  it('aborts on signal', async () => {
    const c = new AbortController();
    const p = httpSend(
      { url: `http://127.0.0.1:${port}/slow`, headers: {}, body: '' },
      { timeoutMs: 5000, policy: lan(), signal: c.signal },
    );
    setTimeout(() => c.abort(new Error('stop')), 20);
    await expect(p).rejects.toThrow('stop');
  });
});
