import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebhookDeliverySchema, WebhookSchema } from '@awm/shared';
import { afterAll, beforeAll } from 'vitest';
import { idOf, mkProject, st } from './rest-a-util.js';
import { parity, useTarget } from './scenario.js';

// Private (loopback) webhook targets are refused by default; this file points them at a receiver in this process.
const target = useTarget({ AWM_WEBHOOK_ALLOW_PRIVATE: '1' });

interface Hit {
  method: string;
  path: string;
  contentType: string | undefined;
  event: string | undefined;
  signed: boolean;
  bodyKeys: string[];
}
const hits: Hit[] = [];
let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let keys: string[] = [];
      try {
        keys = Object.keys(JSON.parse(Buffer.concat(chunks).toString())).sort();
      } catch {
        /* a non-JSON body (a chat format) has no keys */
      }
      hits.push({
        method: req.method ?? '',
        path: req.url ?? '',
        contentType: req.headers['content-type']?.split(';')[0],
        event: req.headers['x-awm-event'] as string | undefined,
        signed: typeof req.headers['x-awm-signature'] === 'string',
        bodyKeys: keys,
      });
      res.statusCode = req.url?.startsWith('/fail') ? 500 : 200;
      res.end('ok');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

// The receiver's port is random and sits in `url`; the rest of the record is fixed.
const volatile = ['url', 'urlDisplay', 'urlHost'];

parity(
  target,
  [
    'GET /api/projects/:id/webhooks',
    'POST /api/projects/:id/webhooks',
    'GET /api/webhooks/:id',
    'PATCH /api/webhooks/:id',
    'DELETE /api/webhooks/:id',
    'POST /api/webhooks/:id/test',
    'GET /api/webhooks/:id/deliveries',
    'GET /api/webhook-deliveries/:id',
    'POST /api/webhook-deliveries/:id/retry',
  ],
  'webhooks create test deliveries retry delete',
  async (s) => {
    hits.length = 0;
    const p = await mkProject(s, 'Webhooks Project');
    st(await s.rest('GET', `/api/projects/${p}/webhooks`), 200);
    st(await s.rest('POST', `/api/projects/${p}/webhooks`, {}), 400);
    st(await s.rest('POST', `/api/projects/${p}/webhooks`, { name: 'No events', url: `${base}/ok` }), 400);
    st(
      await s.rest('POST', `/api/projects/${p}/webhooks`, {
        name: 'Bad url',
        url: 'ftp://example.com',
        events: ['task.created'],
      }),
      400,
    );
    st(
      await s.rest('POST', `/api/projects/${p}/webhooks`, {
        name: 'Bad event',
        url: `${base}/ok`,
        events: ['nothing.happened'],
      }),
      400,
    );
    const ok = idOf(
      st(
        await s.rest(
          'POST',
          `/api/projects/${p}/webhooks`,
          {
            name: 'Receiver',
            url: `${base}/ok`,
            events: ['task.created', 'task.status_changed'],
            secret: 'shh-shh-shh-shh-shh',
            headers: { 'X-Token': 'abc' },
            toStatuses: ['done'],
          },
          { schema: WebhookSchema },
        ),
        201,
      ),
    );
    const fail = idOf(
      st(
        await s.rest('POST', `/api/projects/${p}/webhooks`, {
          name: 'Failing',
          url: `${base}/fail`,
          events: ['task.created'],
        }),
        201,
      ),
    );
    const chat = idOf(
      st(
        await s.rest('POST', `/api/projects/${p}/webhooks`, {
          name: 'Chat',
          url: `${base}/chat`,
          format: 'slack',
          events: ['task.created'],
        }),
        201,
      ),
    );
    st(await s.rest('GET', `/api/projects/${p}/webhooks`), 200);
    st(await s.rest('GET', `/api/webhooks/${ok}`, undefined, { schema: WebhookSchema }), 200);
    st(await s.rest('GET', '/api/webhooks/nosuchhook'), 404);
    st(
      await s.rest(
        'PATCH',
        `/api/webhooks/${ok}`,
        { name: 'Receiver 2', enabled: false, secret: null, headers: null, toStatuses: null },
        { schema: WebhookSchema },
      ),
      200,
    );
    st(await s.rest('PATCH', `/api/webhooks/${ok}`, { enabled: true, events: [] }), 400);
    st(await s.rest('PATCH', `/api/webhooks/${ok}`, { url: 'nope' }), 400);
    st(await s.rest('PATCH', '/api/webhooks/nosuchhook', { name: 'x' }), 404);

    const test = st(
      await s.rest('POST', `/api/webhooks/${ok}/test`, undefined, { schema: WebhookDeliverySchema }),
      200,
    );
    const delivery = idOf(test);
    const failed = idOf(st(await s.rest('POST', `/api/webhooks/${fail}/test`), 200));
    st(await s.rest('POST', `/api/webhooks/${chat}/test`), 200);
    st(await s.rest('POST', '/api/webhooks/nosuchhook/test'), 404);
    s.record(
      'requests the receiver got',
      hits.map((h) => ({ ...h })).sort((a, b) => a.path.localeCompare(b.path)),
    );

    st(await s.rest('GET', `/api/webhooks/${ok}/deliveries`), 200);
    st(await s.rest('GET', `/api/webhooks/${fail}/deliveries?status=failed`), 200);
    st(await s.rest('GET', `/api/webhooks/${ok}/deliveries?limit=1&status=success`), 200);
    st(await s.rest('GET', `/api/webhooks/${ok}/deliveries?limit=0`), 400);
    st(await s.rest('GET', `/api/webhooks/${ok}/deliveries?status=bogus`), 400);
    st(await s.rest('GET', '/api/webhooks/nosuchhook/deliveries'), 404);
    st(await s.rest('GET', `/api/webhook-deliveries/${delivery}`, undefined, { schema: WebhookDeliverySchema }), 200);
    st(await s.rest('GET', `/api/webhook-deliveries/${failed}`), 200);
    st(await s.rest('GET', '/api/webhook-deliveries/nosuchdelivery'), 404);
    st(await s.rest('POST', `/api/webhook-deliveries/${delivery}/retry`), 409);
    st(await s.rest('POST', `/api/webhook-deliveries/${failed}/retry`), 200);
    // The retry is delivered asynchronously (Node and Rust alike): wait, unrecorded, until it settles so the later list is not a race.
    for (let i = 0; i < 100; i++) {
      const d = await s.target.rest('GET', `/api/webhook-deliveries/${failed}`);
      if (!['pending', 'sending'].includes((d.body as { status?: string }).status ?? '')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    st(await s.rest('POST', '/api/webhook-deliveries/nosuchdelivery/retry'), 404);

    st(await s.rest('DELETE', `/api/webhooks/${chat}`), 204);
    st(await s.rest('DELETE', `/api/webhooks/${chat}`), 404);
    st(await s.rest('GET', `/api/projects/${p}/webhooks`), 200);
    st(await s.rest('GET', '/api/projects/nosuchproject/webhooks'), 404);
    st(
      await s.rest('POST', '/api/projects/nosuchproject/webhooks', {
        name: 'x',
        url: `${base}/ok`,
        events: ['task.created'],
      }),
      404,
    );
  },
  { volatile },
);
