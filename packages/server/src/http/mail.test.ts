import { MailDeliveriesPageSchema, MailDeliverySchema, MailStatusSchema, type Meta } from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { AUTH_OFF } from '../auth/config.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import type { MailConfig } from '../mail/config.js';
import { createMailDispatcher } from '../mail/dispatcher.js';
import type { MailMessage } from '../mail/transport.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';
import { MAIL_OFF_ERROR } from './routes/mail.js';

const CFG: MailConfig = {
  host: 'smtp.example.com',
  port: 587,
  secure: false,
  user: 'u',
  pass: 'hunter2',
  from: 'AWM <awm@example.com>',
};

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

function makeApp(mailOn: boolean) {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  const services: Services = createServices(db, bus);
  const mcp = createMcpHandler(services);
  const sent: MailMessage[] = [];
  const dispatcher = createMailDispatcher(services.mail, {
    transport: {
      async send(msg) {
        sent.push(msg);
        return { messageId: '<x@test>' };
      },
      async verify() {},
    },
    publicUrl: () => 'http://localhost:4000',
  });
  if (mailOn) dispatcher.start();
  const app = createApp({
    services,
    bus,
    mcp,
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    auth: AUTH_OFF,
    ...(mailOn ? { mail: { config: CFG, dispatcher } } : {}),
  });
  cleanup.push(async () => {
    await dispatcher.stop();
    await mcp.close();
    sqlite.close();
  });
  const setEmail = (userId: string, email: string | null) =>
    sqlite.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, userId);
  return { app, services, sent, setEmail, sqlite };
}

const req = (app: Hono, path: string, init: { method?: string; body?: unknown; token?: string } = {}) => {
  const headers: Record<string, string> = { host: 'localhost:4000' };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  return app.request(path, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
};

describe('features.email', () => {
  it('is false without SMTP and true with it, in /api/meta and /api/health', async () => {
    const off = makeApp(false);
    expect(((await (await req(off.app, '/api/meta')).json()) as Meta).features?.email).toBe(false);
    expect(((await (await req(off.app, '/api/health')).json()) as Meta).features?.email).toBe(false);
    const on = makeApp(true);
    expect(((await (await req(on.app, '/api/meta')).json()) as Meta).features?.email).toBe(true);
    expect(((await (await req(on.app, '/api/health')).json()) as Meta).features?.email).toBe(true);
  });
});

describe('/api/mail (admin)', () => {
  it('status: off / on (never credentials); admin or anonymous owner only', async () => {
    const off = makeApp(false);
    expect(MailStatusSchema.parse(await (await req(off.app, '/api/mail')).json())).toMatchObject({
      enabled: false,
      host: null,
      pending: 0,
    });

    const { app, services } = makeApp(true);
    const res = await req(app, '/api/mail');
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain('hunter2');
    expect(JSON.parse(text)).toEqual({
      enabled: true,
      from: 'AWM <awm@example.com>',
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      pending: 0,
      failedLast24h: 0,
    });

    const admin = services.users.create({ name: 'Ada', role: 'admin' });
    const member = services.users.create({ name: 'Max', role: 'member' });
    const viewer = services.users.create({ name: 'Vic', role: 'viewer' });
    expect((await req(app, '/api/mail', { token: admin.token })).status).toBe(200);
    expect((await req(app, '/api/mail', { token: member.token })).status).toBe(403);
    expect((await req(app, '/api/mail/deliveries', { token: viewer.token })).status).toBe(403);
    expect((await req(app, '/api/mail/deliveries/x/retry', { method: 'POST', token: member.token })).status).toBe(403);
  });

  it('deliveries page and retry (404 unknown, 409 unless failed)', async () => {
    const { app, services, setEmail, sqlite } = makeApp(false);
    const { user } = services.users.create({ name: 'Ann', role: 'member' });
    setEmail(user.id, 'ann@example.com');
    const d = services.mail.enqueueNotification(user.id, {
      title: 'T',
      body: 'b',
      url: '/tasks/1',
      kind: 'done',
      reason: 'watching',
      projectName: null,
      actorName: null,
    })!;

    const page = MailDeliveriesPageSchema.parse(await (await req(app, '/api/mail/deliveries?limit=10')).json());
    expect(page).toMatchObject({
      nextBefore: null,
      deliveries: [{ id: d.id, userName: 'Ann', subject: 'AWM: T', status: 'pending' }],
    });
    expect((await req(app, '/api/mail/deliveries?status=bogus')).status).toBe(400);
    expect((await req(app, '/api/mail/deliveries?before=nope')).status).toBe(400);

    expect((await req(app, '/api/mail/deliveries/nope/retry', { method: 'POST' })).status).toBe(404);
    expect((await req(app, `/api/mail/deliveries/${d.id}/retry`, { method: 'POST' })).status).toBe(409);
    sqlite.prepare("UPDATE mail_deliveries SET status = 'failed', attempts = 5, error = '550' WHERE id = ?").run(d.id);
    const res = await req(app, `/api/mail/deliveries/${d.id}/retry`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(MailDeliverySchema.parse(await res.json())).toMatchObject({ status: 'pending', attempts: 0, error: null });
  });
});

describe('POST /api/me/email/test', () => {
  it('503 when mail is off', async () => {
    const { app } = makeApp(false);
    const res = await req(app, '/api/me/email/test', { method: 'POST' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: MAIL_OFF_ERROR });
  });

  it('409 anonymous / no address; viewers may send; 202 with the row after the attempt; 429 within the cooldown', async () => {
    const { app, services, sent, setEmail } = makeApp(true);
    expect((await req(app, '/api/me/email/test', { method: 'POST' })).status).toBe(409);
    const viewer = services.users.create({ name: 'Vic', role: 'viewer' });
    const noAddress = await req(app, '/api/me/email/test', { method: 'POST', token: viewer.token });
    expect(noAddress.status).toBe(409);
    expect(await noAddress.json()).toEqual({ error: 'Add an email address first' });

    setEmail(viewer.user.id, 'vic@example.com');
    const res = await req(app, '/api/me/email/test', { method: 'POST', token: viewer.token });
    expect(res.status).toBe(202);
    expect(MailDeliverySchema.parse(await res.json())).toMatchObject({
      kind: 'test',
      status: 'sent',
      toEmail: 'vic@example.com',
      attempts: 1,
    });
    expect(sent.map((m) => [m.to, m.subject])).toEqual([['vic@example.com', 'AWM: test mail']]);

    const again = await req(app, '/api/me/email/test', { method: 'POST', token: viewer.token });
    expect(again.status).toBe(429);
    expect(Number(again.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
