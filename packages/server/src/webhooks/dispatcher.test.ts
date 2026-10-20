import { type CreateWebhookInput as CreateInput, CreateWebhookInput, WEBHOOK_LIMITS } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from '../services/index.js';
import { createWebhookDispatcher, type WebhookDispatcher } from './dispatcher.js';
import type { OutgoingRequest, SendFn, TransportResponse } from './send.js';
import { BlockedAddressError } from './ssrf.js';

let svc: Services;
let bus: EventBus;
let sqlite: ReturnType<typeof openDb>['sqlite'];
let dispatcher: WebhookDispatcher | undefined;
let clock: number;

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  bus = new EventBus();
  svc = createServices(opened.db, bus, { webhooks: { random: () => 0.5 } });
  // Ahead of the real clock: deliveries are queued with the wall-clock time and must be due at `clock`.
  clock = Date.now() + 60_000;
});

afterEach(async () => {
  await dispatcher?.stop();
  dispatcher = undefined;
  sqlite.close();
});

/** Fake transport: records requests; `reply` decides the outcome per request. */
function fakeSend(reply: (req: OutgoingRequest, n: number) => Promise<TransportResponse> | TransportResponse) {
  const calls: OutgoingRequest[] = [];
  const send: SendFn = async (req) => {
    calls.push(req);
    return reply(req, calls.length);
  };
  return { send, calls };
}

/** Polls until `cond` holds (state, not a fixed sleep: slow CI / parallel packages stretch timings). */
async function waitFor(cond: () => boolean, what: string, timeoutMs = 5_000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const ok = (): TransportResponse => ({ status: 200, retryAfter: null, snippet: 'ok' });

function start(send: SendFn, concurrency = 4) {
  dispatcher = createWebhookDispatcher(svc.webhooks, bus, {
    policy: { allowPrivate: false, selfPort: null },
    send,
    concurrency,
    now: () => clock,
    onError: (err) => {
      throw err;
    },
  });
  dispatcher.start();
  return dispatcher;
}

function setup(webhooks: Array<Partial<CreateInput>> = [{}]) {
  const project = svc.projects.create({ name: 'demo' });
  const task = svc.tasks.create({ projectId: project.id, title: 'Fix login' });
  const hooks = webhooks.map((w, i) =>
    svc.webhooks.create(
      project.id,
      CreateWebhookInput.parse({ name: `h${i}`, url: `https://example.com/hook/${i}`, events: ['note.added'], ...w }),
    ),
  );
  return { project, task, hooks };
}

const deliveries = () =>
  sqlite
    .prepare('SELECT id, webhook_id, status, attempts, next_attempt_at, error FROM webhook_deliveries ORDER BY rowid')
    .all() as Array<{
    id: string;
    webhook_id: string;
    status: string;
    attempts: number;
    next_attempt_at: string | null;
    error: string | null;
  }>;

describe('webhook dispatcher', () => {
  it('delivers after an activity.added kick, with the rendered request', async () => {
    const { task, hooks } = setup([{ secret: 'k'.repeat(16) }]);
    const fake = fakeSend(ok);
    const d = start(fake.send);
    svc.tasks.addNote(task.id, { text: 'hello' });
    await d.idle();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.url).toBe('https://example.com/hook/0');
    expect(fake.calls[0]!.headers['X-AWM-Event']).toBe('note.added');
    expect(fake.calls[0]!.headers['X-AWM-Signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(JSON.parse(fake.calls[0]!.body)).toMatchObject({ event: 'note.added', data: { text: 'hello' } });
    expect(deliveries()).toEqual([expect.objectContaining({ status: 'success', attempts: 1 })]);
    expect(svc.webhooks.mustGet(hooks[0]!.id).lastDelivery).toMatchObject({ status: 'success', responseStatus: 200 });
  });

  it('retries a 500 on the backoff schedule, then succeeds', async () => {
    const { task } = setup();
    const fake = fakeSend((_r, n) => (n === 1 ? { status: 500, retryAfter: null, snippet: 'down' } : ok()));
    const d = start(fake.send);
    svc.tasks.addNote(task.id, { text: 'x' });
    await d.idle();
    const [first] = deliveries();
    expect(first).toMatchObject({ status: 'pending', attempts: 1, error: 'HTTP 500' });
    expect(Date.parse(first!.next_attempt_at!) - clock).toBe(10_000);
    // Not due yet.
    d.kick();
    await d.idle();
    expect(fake.calls).toHaveLength(1);
    clock += 10_000;
    d.kick();
    await d.idle();
    expect(fake.calls).toHaveLength(2);
    expect(deliveries()[0]).toMatchObject({ status: 'success', attempts: 2, error: null });
  });

  it('honours Retry-After on 429', async () => {
    const { task } = setup();
    const d = start(fakeSend(() => ({ status: 429, retryAfter: '120', snippet: '' })).send);
    svc.tasks.addNote(task.id, { text: 'x' });
    await d.idle();
    expect(Date.parse(deliveries()[0]!.next_attempt_at!) - clock).toBe(120_000);
  });

  it('a final failure after max attempts counts towards auto-disable', async () => {
    const { task, hooks } = setup();
    const fake = fakeSend(() => ({ status: 503, retryAfter: null, snippet: '' }));
    const d = start(fake.send);
    svc.tasks.addNote(task.id, { text: 'x' });
    for (let i = 0; i < WEBHOOK_LIMITS.maxAttempts; i++) {
      await d.idle();
      clock += 3_600_000;
      d.kick();
    }
    await d.idle();
    expect(fake.calls).toHaveLength(WEBHOOK_LIMITS.maxAttempts);
    expect(deliveries()[0]).toMatchObject({ status: 'failed', attempts: WEBHOOK_LIMITS.maxAttempts });
    expect(svc.webhooks.mustGet(hooks[0]!.id).consecutiveFailures).toBe(1);
  });

  it('auto-disables after 10 consecutive non-retryable failures', async () => {
    const { project, task, hooks } = setup();
    const fake = fakeSend(() => ({ status: 404, retryAfter: null, snippet: 'gone' }));
    const d = start(fake.send);
    for (let i = 0; i < WEBHOOK_LIMITS.autoDisableAfter + 2; i++) svc.tasks.addNote(task.id, { text: `n${i}` });
    await d.idle();
    expect(fake.calls).toHaveLength(WEBHOOK_LIMITS.autoDisableAfter);
    expect(svc.webhooks.mustGet(hooks[0]!.id)).toMatchObject({
      enabled: false,
      disabledReason: expect.stringContaining('consecutive'),
    });
    expect(deliveries().filter((r) => r.error === 'cancelled: webhook disabled')).toHaveLength(2);
    expect(svc.activity.listForProject(project.id, 50).some((a) => a.type === 'webhook.disabled')).toBe(true);
  });

  it('a blocked address fails at once without retry', async () => {
    const { task } = setup();
    const fake = fakeSend(() =>
      Promise.reject(new BlockedAddressError('blocked address 10.0.0.1 (resolved from x.nip.io)')),
    );
    const d = start(fake.send);
    svc.tasks.addNote(task.id, { text: 'x' });
    await d.idle();
    expect(deliveries()[0]).toMatchObject({
      status: 'failed',
      attempts: 1,
      error: 'blocked address 10.0.0.1 (resolved from x.nip.io)',
    });
  });

  it('sends serially per webhook and in parallel across webhooks', async () => {
    const { task } = setup([{}, {}]);
    const gates: Array<() => void> = [];
    const fake = fakeSend(() => new Promise<TransportResponse>((resolve) => gates.push(() => resolve(ok()))));
    const d = start(fake.send);
    svc.tasks.addNote(task.id, { text: 'a' });
    svc.tasks.addNote(task.id, { text: 'b' });
    await waitFor(() => fake.calls.length >= 2, '2 requests in flight');
    await new Promise((r) => setTimeout(r, 20)); // grace: a wrongly parallel 3rd request would show up
    // One per webhook in flight: hook 0 and hook 1, first note each.
    expect(
      fake.calls.map((c) => [c.url.slice(-1), (JSON.parse(c.body) as { data: { text: string } }).data.text]),
    ).toEqual([
      ['0', 'a'],
      ['1', 'a'],
    ]);
    gates.shift()!();
    await waitFor(() => fake.calls.length >= 3, 'the 3rd request');
    expect(fake.calls).toHaveLength(3);
    expect(fake.calls[2]!.url.endsWith('/0')).toBe(true);
    while (gates.length) {
      const before = deliveries().filter((r) => r.status === 'success').length;
      gates.shift()!();
      await waitFor(() => deliveries().filter((r) => r.status === 'success').length > before, 'a delivery to complete');
    }
    await d.idle();
    expect(deliveries().every((r) => r.status === 'success')).toBe(true);
  });

  it('respects the global concurrency cap', async () => {
    const { task } = setup([{}, {}, {}]);
    const gates: Array<() => void> = [];
    const fake = fakeSend(() => new Promise<TransportResponse>((resolve) => gates.push(() => resolve(ok()))));
    const d = start(fake.send, 2);
    svc.tasks.addNote(task.id, { text: 'a' });
    await waitFor(() => fake.calls.length >= 2, '2 requests in flight');
    await new Promise((r) => setTimeout(r, 20)); // grace: a 3rd request would exceed the cap
    expect(fake.calls).toHaveLength(2);
    gates.shift()!();
    await waitFor(() => fake.calls.length >= 3, 'the 3rd request');
    expect(fake.calls).toHaveLength(3);
    while (gates.length) gates.shift()!();
    await d.idle();
  });

  it('stop() aborts in-flight requests and leaves the lease to expire', async () => {
    const { task } = setup();
    const send: SendFn = (_req, opts) =>
      new Promise((_resolve, reject) => opts.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    const d = start(send);
    svc.tasks.addNote(task.id, { text: 'x' });
    await waitFor(() => deliveries()[0]?.status === 'sending', 'the delivery to be leased');
    await d.stop();
    expect(deliveries()[0]).toMatchObject({ status: 'sending', attempts: 0 });
    expect(svc.webhooks.recoverExpiredLeases(clock + 31_000)).toBe(1);
  });

  it('deliverNow sends a test ping at once and returns the result (also for a disabled webhook)', async () => {
    const { hooks } = setup([{ enabled: false }]);
    const fake = fakeSend(() => ({ status: 204, retryAfter: null, snippet: '' }));
    const d = start(fake.send);
    const ping = svc.webhooks.enqueueTest(hooks[0]!.id);
    const result = await d.deliverNow(ping.id);
    expect(result).toMatchObject({ id: ping.id, event: 'ping', status: 'success', responseStatus: 204, attempts: 1 });
    expect(fake.calls[0]!.headers['X-AWM-Event']).toBe('ping');
  });

  it('deliverNow without a running dispatcher returns the pending delivery', async () => {
    const { hooks } = setup();
    const d = createWebhookDispatcher(svc.webhooks, bus, {
      policy: { allowPrivate: false, selfPort: null },
      send: fakeSend(ok).send,
    });
    const ping = svc.webhooks.enqueueTest(hooks[0]!.id);
    expect(await d.deliverNow(ping.id)).toMatchObject({ status: 'pending', attempts: 0 });
  });
});
