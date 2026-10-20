import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PushConfigSchema, PushPayloadSchema, PushSubscriptionInfoSchema, type ServerEvent } from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import type { PushRuntime } from '../http/routes/push.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type PushTarget, runAsUser, type Services } from '../services/index.js';
import { createPushSender, type PushSendFn, pushChannelAdapter, webPushSend } from './sender.js';
import { defaultVapidFile, loadOrCreateVapid } from './vapid.js';

let bus: EventBus;
let services: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  bus = new EventBus();
  services = createServices(opened.db, bus);
});

afterEach(() => sqlite.close());

const sub = (n = 1, kinds: string[] = ['needsInput', 'done']) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/endpoint-${n}`,
  keys: { p256dh: `p256dh-${n}`, auth: `auth-${n}` },
  kinds: kinds as never,
});

function makeApp(push?: PushRuntime): Hono {
  const a = createApp({
    services,
    bus,
    mcp: createMcpHandler(services),
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    ...(push ? { push } : {}),
  });
  const raw = a.request.bind(a) as (input: string, init?: RequestInit) => Response | Promise<Response>;
  a.request = ((input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has('host')) headers.set('host', 'localhost:4000');
    return raw(input, { ...init, headers });
  }) as typeof a.request;
  return a;
}

const post = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** A fake transport recording every send; `fail` maps an endpoint to the error it rejects with. */
function fakeSend(fail: Record<string, unknown> = {}) {
  const sent: { endpoint: string; payload: unknown; urgency: string }[] = [];
  const send: PushSendFn = async (target, payload, opts) => {
    sent.push({ endpoint: target.endpoint, payload: JSON.parse(payload), urgency: opts.urgency });
    if (target.endpoint in fail) throw fail[target.endpoint];
    return { statusCode: 201 };
  };
  return { send, sent };
}

describe('push service', () => {
  it('upserts by endpoint, dedupes kinds and never returns the keys', () => {
    const first = services.push.subscribe(sub(1, ['done', 'done']));
    expect(PushSubscriptionInfoSchema.parse(first)).toMatchObject({ kinds: ['done'], lastError: null });
    expect(first).not.toHaveProperty('p256dh');
    const again = services.push.subscribe({ ...sub(1, ['blocked']), keys: { p256dh: 'new', auth: 'new' } });
    expect(again.id).toBe(first.id);
    expect(services.push.target(sub(1).endpoint)).toMatchObject({ p256dh: 'new', kinds: ['blocked'] });
  });

  it('selects recipients by kind', () => {
    services.push.subscribe(sub(1, ['done']));
    services.push.subscribe(sub(2, ['blocked', 'done']));
    services.push.subscribe(sub(3, ['blocked']));
    expect(
      services.push
        .recipients('done')
        .map((t) => t.endpoint)
        .sort(),
    ).toEqual([sub(1).endpoint, sub(2).endpoint]);
    expect(services.push.recipients('needsInput')).toEqual([]);
  });

  it('records failures and deletes gone subscriptions', () => {
    const { id } = services.push.subscribe(sub(1));
    services.push.recordFailure(id, 'HTTP 500: boom', false);
    services.push.recordFailure(id, 'HTTP 500: boom', false);
    expect(services.push.target(sub(1).endpoint)).toMatchObject({
      lastError: 'HTTP 500: boom',
      consecutiveFailures: 2,
    });
    services.push.recordSuccess(id);
    expect(services.push.target(sub(1).endpoint)).toMatchObject({ lastError: null, consecutiveFailures: 0 });
    expect(services.push.target(sub(1).endpoint).lastSuccessAt).not.toBeNull();
    services.push.recordFailure(id, 'HTTP 410: gone', true);
    expect(services.push.get(sub(1).endpoint)).toBeNull();
  });
});

describe('push sender', () => {
  const event = (over: Partial<NonNullable<ServerEvent['activity']>> = {}): ServerEvent => ({
    type: 'activity.added',
    projectId: 'p1',
    taskId: 't1',
    activity: {
      id: 'a1',
      type: 'task.status_changed',
      status: 'done',
      title: 'Fix login',
      agentName: 'claude',
      ...over,
    },
  });

  it('sends classified events to the subscriptions of that kind', async () => {
    services.push.subscribe(sub(1, ['done']));
    services.push.subscribe(sub(2, ['needsInput']));
    const { send, sent } = fakeSend();
    const sender = createPushSender(services.push, bus, { send, projectName: () => 'Demo' });
    sender.start();
    bus.emit(event());
    bus.emit(event({ id: 'a2', type: 'question.asked', status: undefined, question: 'Which DB?' }));
    bus.emit(event({ id: 'a3', agentName: null })); // UI change: never notifies
    bus.emit(event({ id: 'a4', status: 'todo' })); // not a notified status
    await sender.idle();
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ endpoint: sub(1).endpoint, urgency: 'normal' });
    expect(PushPayloadSchema.parse(sent[0]!.payload)).toEqual({
      kind: 'done',
      title: 'Task done',
      body: 'Fix login\nby claude · Demo',
      tag: 'awm-a1',
      url: '/projects/p1/tasks/t1',
    });
    expect(sent[1]).toMatchObject({ endpoint: sub(2).endpoint, urgency: 'high', payload: { kind: 'needsInput' } });
    expect(services.push.target(sub(1).endpoint).lastSuccessAt).not.toBeNull();
    await sender.stop();
    bus.emit(event({ id: 'a5' }));
    await sender.idle();
    expect(sent).toHaveLength(2);
  });

  it('deletes a subscription the push service reports gone and keeps others with the error', async () => {
    services.push.subscribe(sub(1, ['done']));
    services.push.subscribe(sub(2, ['done']));
    const { send } = fakeSend({
      [sub(1).endpoint]: Object.assign(new Error('Received unexpected response code'), { statusCode: 410 }),
      [sub(2).endpoint]: Object.assign(new Error('Received unexpected response code'), { statusCode: 500 }),
    });
    const sender = createPushSender(services.push, bus, { send });
    sender.start();
    bus.emit(event());
    await sender.idle();
    expect(services.push.get(sub(1).endpoint)).toBeNull();
    expect(services.push.get(sub(2).endpoint)?.lastError).toBe('HTTP 500: Received unexpected response code');
    await sender.stop();
  });

  it('canReceive limits the recipients per project (Project access)', async () => {
    services.push.subscribe(sub(1, ['done']));
    services.push.subscribe(sub(2, ['done']));
    const { send, sent } = fakeSend();
    const seen: string[] = [];
    const sender = createPushSender(services.push, bus, {
      send,
      canReceive: (t, projectId) => {
        seen.push(projectId);
        return t.endpoint === sub(2).endpoint;
      },
    });
    sender.start();
    bus.emit(event());
    await sender.idle();
    expect(sent.map((x) => x.endpoint)).toEqual([sub(2).endpoint]);
    expect(seen).toEqual(['p1', 'p1']);
    await sender.stop();
  });

  it('notifies on a real status change made by an agent', async () => {
    services.push.subscribe(sub(1, ['blocked']));
    const { send, sent } = fakeSend();
    const sender = createPushSender(services.push, bus, { send, projectName: (id) => services.projects.get(id)?.name });
    sender.start();
    const { agent, project } = services.agents.register({ name: 'alice', project: 'demo' });
    const task = services.tasks.create({ projectId: project.id, title: 'Ship it' }, { agentId: agent.id });
    services.tasks.update(task.id, { status: 'blocked' }, { agentId: agent.id });
    await sender.idle();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.payload).toMatchObject({
      kind: 'blocked',
      title: 'Task blocked',
      url: `/projects/${project.id}/tasks/${task.id}`,
    });
    await sender.stop();
  });
});

describe('push through the notification router', () => {
  it('user subscriptions get routed notifications after commit; their kinds are ignored; anonymous ones keep kinds', async () => {
    const ola = services.users.create({ name: 'Ola', role: 'member' }).user;
    const olaU = { id: ola.id, name: ola.name, role: 'member' as const };
    runAsUser(olaU, () => services.push.subscribe(sub(1, ['done']))); // kinds ignored for a user subscription
    services.push.subscribe(sub(2, ['blocked'])); // anonymous: legacy path
    expect(services.push.recipients('blocked').map((t) => t.endpoint)).toEqual([sub(2).endpoint]);
    expect(services.push.forUser(ola.id).map((t) => t.endpoint)).toEqual([sub(1).endpoint]);

    const { send, sent } = fakeSend();
    const sender = createPushSender(services.push, bus, { send, projectName: (id) => services.projects.get(id)?.name });
    sender.start();
    services.notifications.registerChannel(pushChannelAdapter(sender, services.notifications.afterCommit));
    const { agent, project } = services.agents.register({ name: 'alice', project: 'demo' });
    const task = services.tasks.create({ projectId: project.id, title: 'Ship it' }, { agentId: agent.id });
    runAsUser(olaU, () => services.watchers.watch(task.id));
    services.tasks.update(task.id, { status: 'blocked' }, { agentId: agent.id });
    await sender.idle();
    expect(sent.map((s) => s.endpoint).sort()).toEqual([sub(1).endpoint, sub(2).endpoint].sort());
    const routed = sent.find((s) => s.endpoint === sub(1).endpoint)!;
    expect(PushPayloadSchema.parse(routed.payload)).toMatchObject({
      kind: 'blocked',
      url: `/projects/${project.id}/tasks/${task.id}`,
    });

    await sender.stop();
  });
});

describe('/api/push', () => {
  it('reports push as off without a runtime', async () => {
    const app = makeApp();
    const res = await app.request('/api/push');
    expect(PushConfigSchema.parse(await res.json())).toEqual({ enabled: false, publicKey: null });
    expect((await app.request('/api/push/subscriptions', post(sub(1)))).status).toBe(503);
  });

  it('subscribes, tests and unsubscribes', async () => {
    const sendTest = vi.fn(async (_t: PushTarget) => {});
    const app = makeApp({ publicKey: 'BPUBLIC', sender: { sendTest } });
    expect(await (await app.request('/api/push')).json()).toEqual({ enabled: true, publicKey: 'BPUBLIC' });

    const created = await app.request('/api/push/subscriptions', post(sub(1)));
    expect(created.status).toBe(200);
    expect(PushSubscriptionInfoSchema.parse(await created.json()).kinds).toEqual(['needsInput', 'done']);

    const tested = await app.request('/api/push/test', post({ endpoint: sub(1).endpoint }));
    expect(tested.status).toBe(200);
    expect(sendTest).toHaveBeenCalledWith(expect.objectContaining({ endpoint: sub(1).endpoint, p256dh: 'p256dh-1' }));
    expect((await app.request('/api/push/test', post({ endpoint: sub(9).endpoint }))).status).toBe(404);

    expect((await app.request('/api/push/unsubscribe', post({ endpoint: sub(1).endpoint }))).status).toBe(204);
    expect(services.push.get(sub(1).endpoint)).toBeNull();
    expect((await app.request('/api/push/unsubscribe', post({ endpoint: sub(1).endpoint }))).status).toBe(204);
  });

  it('answers 502 when the push service rejects the test message', async () => {
    const sendTest = vi.fn(async () => {
      throw Object.assign(new Error('Received unexpected response code'), { statusCode: 403 });
    });
    const app = makeApp({ publicKey: 'BPUBLIC', sender: { sendTest } });
    await app.request('/api/push/subscriptions', post(sub(1)));
    const res = await app.request('/api/push/test', post({ endpoint: sub(1).endpoint }));
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toContain('HTTP 403');
  });

  it('rejects non-https, private and invalid endpoints', async () => {
    const app = makeApp({ publicKey: 'BPUBLIC', sender: { sendTest: async () => {} } });
    for (const endpoint of [
      'http://fcm.googleapis.com/x',
      'https://127.0.0.1/x',
      'https://localhost/x',
      'https://10.0.0.5/x',
      'https://u:p@push.example/x',
    ]) {
      const res = await app.request('/api/push/subscriptions', post({ ...sub(1), endpoint }));
      expect(res.status, endpoint).toBe(400);
    }
    const res = await app.request('/api/push/subscriptions', post({ ...sub(1), kinds: ['nope'] }));
    expect(res.status).toBe(400);
  });
});

describe('VAPID keys', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'awm-vapid-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('generates the file once (0600) and reads it afterwards', () => {
    const file = defaultVapidFile(path.join(dir, 'awm.db'));
    expect(file).toBe(path.join(dir, 'vapid.json'));
    const first = loadOrCreateVapid(file, {});
    expect(first.publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/);
    expect(first.subject).toBe('mailto:awm@localhost');
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const second = loadOrCreateVapid(file, { AWM_VAPID_SUBJECT: 'mailto:me@example.com' });
    expect(second).toEqual({ ...first, subject: 'mailto:me@example.com' });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      publicKey: first.publicKey,
      privateKey: first.privateKey,
    });
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });

  it('prefers the env keys and touches no file', () => {
    const file = path.join(dir, 'vapid.json');
    expect(loadOrCreateVapid(file, { AWM_VAPID_PUBLIC_KEY: 'pub', AWM_VAPID_PRIVATE_KEY: 'priv' })).toEqual({
      publicKey: 'pub',
      privateKey: 'priv',
      subject: 'mailto:awm@localhost',
    });
    expect(existsSync(file)).toBe(false);
  });
});

describe('webPushSend', () => {
  it('refuses private and loopback IP endpoints before any request', async () => {
    const send = webPushSend({ publicKey: 'x', privateKey: 'y', subject: 'mailto:a@b.c' });
    const target = (endpoint: string) => ({
      ...services.push.target(services.push.subscribe(sub(1)).endpoint),
      endpoint,
    });
    await expect(send(target('https://127.0.0.1/push'), '{}', { urgency: 'normal' })).rejects.toThrow(
      /blocked|private|loopback/i,
    );
    await expect(send(target('https://169.254.169.254/push'), '{}', { urgency: 'normal' })).rejects.toThrow();
  });
});

describe('service worker file', () => {
  it('is served with Cache-Control: no-cache', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'awm-static-'));
    try {
      writeFileSync(path.join(dir, 'index.html'), '<!doctype html>');
      writeFileSync(path.join(dir, 'sw.js'), '// sw');
      const app = createApp({ services, bus, mcp: createMcpHandler(services), port: 4000, staticDir: dir });
      const res = await app.request('/sw.js', { headers: { host: 'localhost:4000' } });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-cache');
      expect(await res.text()).toBe('// sw');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
