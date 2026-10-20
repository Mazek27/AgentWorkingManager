import {
  ServerEventSchema,
  WEBHOOK_LIMITS,
  WebhookDeliveryDetailSchema,
  WebhookDeliverySchema,
  WebhookSchema,
} from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type CreateAppOptions, createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';

let app: Hono;
let bus: EventBus;
let services: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

function makeApp(extra: Partial<CreateAppOptions> = {}): Hono {
  const a = createApp({
    services,
    bus,
    mcp: createMcpHandler(services),
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    ...extra,
  });
  // Hono's app.request() sets no Host header; default to the allowed one.
  const raw = a.request.bind(a) as (input: string, init?: RequestInit) => Response | Promise<Response>;
  a.request = ((input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has('host')) headers.set('host', 'localhost:4000');
    return raw(input, { ...init, headers });
  }) as typeof a.request;
  return a;
}

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  bus = new EventBus();
  services = createServices(opened.db, bus, { webhooks: { selfPort: 4000, publicUrl: 'http://localhost:4000' } });
  app = makeApp();
});

afterEach(() => sqlite.close());

const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function createProject(name = 'demo') {
  const res = await app.request('/api/projects', json('POST', { name }));
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

const hookBody = (over: Record<string, unknown> = {}) => ({
  name: 'Slack',
  url: 'https://hooks.slack.com/services/T000/B000/abcdefSECRET',
  format: 'slack',
  events: ['task.status_changed', 'question.asked'],
  toStatuses: ['done', 'blocked'],
  secret: 'a-very-long-signing-secret',
  headers: { 'X-Token': 'header-secret-value' },
  ...over,
});

describe('webhooks over REST', () => {
  it('CRUD round-trip with 400 / 404 / 409; responses never contain the secret, header values or full URL', async () => {
    const p = await createProject();
    const created = await app.request(`/api/projects/${p.id}/webhooks`, json('POST', hookBody()));
    expect(created.status).toBe(201);
    const hook = WebhookSchema.parse(await created.json());
    expect(hook).toMatchObject({
      name: 'Slack',
      format: 'slack',
      urlDisplay: 'https://hooks.slack.com/services/…CRET',
      urlHost: 'hooks.slack.com',
      hasSecret: true,
      headerNames: ['X-Token'],
      toStatuses: ['done', 'blocked'],
      enabled: true,
    });

    const list = await app.request(`/api/projects/${p.id}/webhooks`);
    const one = await app.request(`/api/webhooks/${hook.id}`);
    for (const t of [JSON.stringify(hook), await list.text(), await one.text()]) {
      expect(t).not.toContain('abcdefSECRET');
      expect(t).not.toContain('signing-secret');
      expect(t).not.toContain('header-secret-value');
    }

    const patched = await app.request(`/api/webhooks/${hook.id}`, json('PATCH', { enabled: false, secret: null }));
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ enabled: false, hasSecret: false });

    const post = (body: unknown) => app.request(`/api/projects/${p.id}/webhooks`, json('POST', body));
    expect((await post(hookBody({ events: [] }))).status).toBe(400);
    expect((await post(hookBody({ events: ['webhook.created'] }))).status).toBe(400);
    expect((await post(hookBody({ secret: 'short' }))).status).toBe(400);
    expect((await post(hookBody({ headers: { Host: 'x' } }))).status).toBe(400);
    expect((await post(hookBody({ headers: { 'X-AWM-Event': 'x' } }))).status).toBe(400);
    expect((await post(hookBody({ headers: { A: 'x\ny' } }))).status).toBe(400);
    expect((await post(hookBody({ headers: { A: '1', B: '2', C: '3', D: '4', E: '5', F: '6' } }))).status).toBe(400);
    expect((await post(hookBody({ url: 'ftp://example.com/' }))).status).toBe(400);
    const blocked = await post(hookBody({ url: 'http://169.254.169.254/latest' }));
    expect(blocked.status).toBe(400);
    expect(((await blocked.json()) as { error: string }).error).toMatch(/blocked address/);
    expect((await app.request(`/api/webhooks/${hook.id}`, json('PATCH', { url: 'http://10.0.0.1/' }))).status).toBe(
      400,
    );
    expect((await app.request('/api/projects/nope/webhooks', json('POST', hookBody()))).status).toBe(404);
    expect((await app.request('/api/projects/nope/webhooks')).status).toBe(404);
    expect((await app.request('/api/webhooks/nope')).status).toBe(404);
    expect((await app.request('/api/webhooks/nope', json('PATCH', { name: 'x' }))).status).toBe(404);
    for (let i = 1; i < WEBHOOK_LIMITS.maxPerProject; i++)
      expect((await post(hookBody({ name: `h${i}` }))).status).toBe(201);
    expect((await post(hookBody())).status).toBe(409);

    expect((await app.request(`/api/webhooks/${hook.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await app.request(`/api/webhooks/${hook.id}`, { method: 'DELETE' })).status).toBe(404);
    const activity = (await (await app.request(`/api/projects/${p.id}/activity?limit=100`)).json()) as Array<{
      type: string;
    }>;
    expect(activity.filter((a) => a.type === 'webhook.deleted')).toHaveLength(1);
    expect(activity.filter((a) => a.type === 'webhook.created')).toHaveLength(WEBHOOK_LIMITS.maxPerProject);
    expect(JSON.stringify(activity)).not.toContain('abcdefSECRET');
  });

  it('attributes config changes to the x-awm-agent-id agent', async () => {
    const reg = services.agents.register({ name: 'bot', project: 'demo' });
    const res = await app.request(`/api/projects/${reg.project.id}/webhooks`, {
      ...json('POST', hookBody()),
      headers: { 'content-type': 'application/json', 'x-awm-agent-id': reg.agent.id },
    });
    expect(res.status).toBe(201);
    const row = services.activity.listForProject(reg.project.id, 5).find((a) => a.type === 'webhook.created');
    expect(row).toMatchObject({ agentId: reg.agent.id, agentName: 'bot' });
  });

  it('deliveries list / detail / retry; retry 409 unless failed', async () => {
    const p = await createProject();
    const hook = WebhookSchema.parse(
      await (await app.request(`/api/projects/${p.id}/webhooks`, json('POST', hookBody({ toStatuses: null })))).json(),
    );
    const task = services.tasks.create({ projectId: p.id, title: 'Deliver me' });
    services.tasks.update(task.id, { status: 'in_progress' });
    const listRes = await app.request(`/api/webhooks/${hook.id}/deliveries?limit=5`);
    expect(listRes.status).toBe(200);
    const [d] = (await listRes.json()) as Array<{ id: string; status: string }>;
    expect(d).toMatchObject({ status: 'pending', event: 'task.status_changed' });
    const detail = WebhookDeliveryDetailSchema.parse(
      await (await app.request(`/api/webhook-deliveries/${d!.id}`)).json(),
    );
    expect(detail.envelope).toMatchObject({
      task: { title: 'Deliver me' },
      data: { to: 'in_progress' },
      url: `http://localhost:4000/projects/${p.id}/tasks/${task.id}`,
    });
    expect((await app.request(`/api/webhooks/${hook.id}/deliveries?limit=0`)).status).toBe(400);
    expect((await app.request(`/api/webhooks/${hook.id}/deliveries?status=bogus`)).status).toBe(400);
    expect(await (await app.request(`/api/webhooks/${hook.id}/deliveries?status=failed`)).json()).toEqual([]);
    expect((await app.request('/api/webhooks/nope/deliveries')).status).toBe(404);
    expect((await app.request('/api/webhook-deliveries/nope')).status).toBe(404);
    expect((await app.request('/api/webhook-deliveries/nope/retry', { method: 'POST' })).status).toBe(404);

    expect((await app.request(`/api/webhook-deliveries/${d!.id}/retry`, { method: 'POST' })).status).toBe(409);
    services.webhooks.claimById(d!.id, Date.now(), 30_000);
    services.webhooks.recordAttempt(d!.id, { ok: true, responseStatus: 200, durationMs: 3, retryable: false });
    expect((await app.request(`/api/webhook-deliveries/${d!.id}/retry`, { method: 'POST' })).status).toBe(409);
    sqlite.prepare("UPDATE webhook_deliveries SET status = 'failed' WHERE id = ?").run(d!.id);
    const retried = await app.request(`/api/webhook-deliveries/${d!.id}/retry`, { method: 'POST' });
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ status: 'pending', attempts: 0 });
  });

  it('POST /test returns the pending ping without a dispatcher, and the first attempt with one', async () => {
    const p = await createProject();
    const hook = WebhookSchema.parse(
      await (await app.request(`/api/projects/${p.id}/webhooks`, json('POST', hookBody()))).json(),
    );
    const res = await app.request(`/api/webhooks/${hook.id}/test`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(WebhookDeliverySchema.parse(await res.json())).toMatchObject({ event: 'ping', status: 'pending' });
    expect((await app.request('/api/webhooks/nope/test', { method: 'POST' })).status).toBe(404);

    const deliverNow = vi.fn(async (id: string) => {
      services.webhooks.claimById(id, Date.now(), 30_000);
      services.webhooks.recordAttempt(id, { ok: true, responseStatus: 204, durationMs: 7, retryable: false });
      return services.webhooks.getDeliverySummary(id);
    });
    const withDispatcher = makeApp({ dispatcher: { deliverNow } });
    const sent = await withDispatcher.request(`/api/webhooks/${hook.id}/test`, { method: 'POST' });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ event: 'ping', status: 'success', responseStatus: 204 });
    expect(deliverNow).toHaveBeenCalledOnce();
  });

  it('a foreign Origin cannot create a webhook (403)', async () => {
    const p = await createProject();
    const res = await app.request(`/api/projects/${p.id}/webhooks`, {
      ...json('POST', hookBody()),
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
    });
    expect(res.status).toBe(403);
    expect(services.webhooks.list(p.id)).toEqual([]);
  });

  it('emits webhook.changed with webhookId on the bus', async () => {
    const p = await createProject();
    const events: unknown[] = [];
    const off = bus.subscribe((e) => events.push(e));
    const hook = (await (await app.request(`/api/projects/${p.id}/webhooks`, json('POST', hookBody()))).json()) as {
      id: string;
    };
    off();
    const ev = events.map((e) => ServerEventSchema.parse(e)).find((e) => e.type === 'webhook.changed');
    expect(ev).toEqual({ type: 'webhook.changed', projectId: p.id, webhookId: hook.id });
  });
});

describe('personal webhooks over REST', () => {
  it('personal: true needs a signed-in user (409 anonymous) and stores the owner; no events needed', async () => {
    const p = await createProject();
    const anon = await app.request(
      `/api/projects/${p.id}/webhooks`,
      json('POST', { name: 'Mine', url: hookBody().url, personal: true }),
    );
    expect(anon.status).toBe(409);
    expect(
      (
        await app.request(
          `/api/projects/${p.id}/webhooks`,
          json('POST', { name: 'No events', url: hookBody().url, events: [] }),
        )
      ).status,
    ).toBe(400);
    const user = services.users.create({ name: 'Ola', role: 'member' });
    const init = json('POST', { name: 'Mine', url: hookBody().url, format: 'ntfy', personal: true });
    const res = await app.request(`/api/projects/${p.id}/webhooks`, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${user.token}` },
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ userId: user.user.id, userName: 'Ola', events: [] });
  });
});
