import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetLogger } from '../log.js';
import { captureLogs } from '../testing/log-capture.js';

afterEach(() => resetLogger());

import {
  type CreateWebhookInput as CreateInput,
  CreateWebhookInput,
  type ServerEvent,
  type UpdateWebhookInput as UpdateInput,
  UpdateWebhookInput,
  WEBHOOK_LIMITS,
  WEBHOOK_RETRY_DELAYS_MS,
  WebhookDeliveryDetailSchema,
  WebhookSchema,
} from '@awm/shared';
import { openDb } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, runAsUser, type Services, type WebhooksConfig } from './index.js';
import { AUTO_DISABLE_REASON, CANCELLED_ERROR, QUEUE_FULL_ERROR } from './webhooks.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];
let config: WebhooksConfig;

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  config = { publicUrl: 'http://awm.test', selfPort: 4000, random: () => 0.5 };
  svc = createServices(opened.db, bus, { webhooks: config });
});

afterEach(() => sqlite.close());

const URL = 'https://hooks.example.com/services/T000/B000/secretTokenXYZ1';
const create = (projectId: string, input: Partial<CreateInput> = {}) =>
  svc.webhooks.create(
    projectId,
    CreateWebhookInput.parse({ name: 'hook', url: URL, events: ['task.status_changed'], ...input }),
  );
const update = (id: string, input: UpdateInput) => svc.webhooks.update(id, UpdateWebhookInput.parse(input));

const deliveryRows = () =>
  sqlite.prepare('SELECT * FROM webhook_deliveries ORDER BY rowid').all() as Array<{
    id: string;
    webhook_id: string;
    status: string;
    event: string;
    attempts: number;
    next_attempt_at: string | null;
    error: string | null;
    activity_id: string | null;
    envelope: string;
  }>;

function setup() {
  const project = svc.projects.create({ name: 'demo' });
  const task = svc.tasks.create({ projectId: project.id, title: 'Fix login' });
  return { project, task };
}

describe('webhook config', () => {
  it('create validates URL scheme, credentials and blocked IP literals', () => {
    const { project } = setup();
    expect(CreateWebhookInput.safeParse({ name: 'x', url: 'ftp://example.com/', events: ['note.added'] }).success).toBe(
      false,
    );
    expect(() => create(project.id, { url: 'https://user:pw@example.com/' })).toThrow(InvalidInputError);
    expect(() => create(project.id, { url: 'http://127.0.0.1:9/' })).toThrow(/private/);
    expect(() => create(project.id, { url: 'http://169.254.169.254/latest' })).toThrow(/blocked address/);
    expect(() => create(project.id, { url: 'http://[::ffff:10.0.0.1]/' })).toThrow(/blocked address/);
    expect(() => create(project.id, { url: 'http://localhost:8080/' })).toThrow(/private/);
    config.allowPrivate = true;
    expect(create(project.id, { url: 'http://127.0.0.1:9/' }).urlHost).toBe('127.0.0.1:9');
    expect(() => create(project.id, { url: 'http://127.0.0.1:4000/api' })).toThrow(/own port/);
    expect(() => create(project.id, { url: 'http://169.254.169.254/' })).toThrow(InvalidInputError);
  });

  it('stores secret / headers / URL but the Webhook shape exposes only hasSecret / headerNames / urlDisplay', () => {
    const { project } = setup();
    const w = create(project.id, { secret: 's'.repeat(20), headers: { Authorization: 'Bearer tok' }, format: 'ntfy' });
    expect(WebhookSchema.parse(w)).toEqual(w);
    expect(w).toMatchObject({
      urlDisplay: 'https://hooks.example.com/services/…XYZ1',
      urlHost: 'hooks.example.com',
      hasSecret: true,
      headerNames: ['Authorization'],
      format: 'ntfy',
      enabled: true,
      consecutiveFailures: 0,
      lastDelivery: null,
    });
    const text = JSON.stringify([w, svc.webhooks.list(project.id), svc.webhooks.mustGet(w.id)]);
    expect(text).not.toContain('secretToken');
    expect(text).not.toContain('Bearer');
    expect(text).not.toContain('ssssssss');
  });

  it('create enforces 20 per project (ConflictError) and 404 for an unknown project', () => {
    const { project } = setup();
    for (let i = 0; i < WEBHOOK_LIMITS.maxPerProject; i++) create(project.id, { name: `h${i}` });
    expect(() => create(project.id)).toThrow(ConflictError);
    expect(() => create('nope')).toThrow(NotFoundError);
    expect(() => svc.webhooks.list('nope')).toThrow(NotFoundError);
  });

  it('create / update / delete record webhook.* activity without URL or secret values; no-op update records nothing', () => {
    const { project } = setup();
    const w = create(project.id, { secret: 'x'.repeat(16) });
    update(w.id, {
      url: 'https://other.example.com/hook/abcdefgh',
      secret: 'y'.repeat(16),
      headers: { 'X-Token': 'v' },
    });
    update(w.id, { name: 'hook', events: ['task.status_changed'], url: 'https://other.example.com/hook/abcdefgh' });
    svc.webhooks.delete(w.id);
    const rows = svc.activity.listForProject(project.id, 20).filter((a) => a.type.startsWith('webhook.'));
    expect(rows.map((a) => a.type)).toEqual(['webhook.deleted', 'webhook.updated', 'webhook.created']);
    expect(rows[2]!.payload).toEqual({
      name: 'hook',
      host: 'hooks.example.com',
      events: ['task.status_changed'],
      format: 'json',
    });
    expect(rows[1]!.payload).toEqual({ name: 'hook', changed: ['url', 'secret', 'headers'] });
    expect(rows[0]!.payload).toEqual({ name: 'hook', host: 'other.example.com' });
    const all = JSON.stringify(rows);
    expect(all).not.toContain('xxxxxxxx');
    expect(all).not.toContain('abcdefgh');
    expect(() => svc.webhooks.mustGet(w.id)).toThrow(NotFoundError);
    expect(events.filter((e) => e.type === 'webhook.changed').every((e) => e.webhookId === w.id)).toBe(true);
  });

  it('update with headers null / secret null clears them; re-enabling resets the failure state', () => {
    const { project } = setup();
    const w = create(project.id, { secret: 'x'.repeat(16), headers: { A: '1' } });
    const cleared = update(w.id, { secret: null, headers: null });
    expect(cleared).toMatchObject({ hasSecret: false, headerNames: [] });
    sqlite
      .prepare("UPDATE webhooks SET enabled = 0, consecutive_failures = 10, disabled_reason = 'x' WHERE id = ?")
      .run(w.id);
    expect(update(w.id, { enabled: true })).toMatchObject({
      enabled: true,
      consecutiveFailures: 0,
      disabledReason: null,
    });
  });
});

describe('outbox', () => {
  it('a status change enqueues one pending delivery per matching enabled webhook in the same transaction', () => {
    const { project, task } = setup();
    const a = create(project.id, { name: 'a' });
    const b = create(project.id, { name: 'b', events: ['task.status_changed', 'note.added'] });
    create(project.id, { name: 'c', events: ['note.added'] });
    events.length = 0;
    svc.tasks.update(task.id, { status: 'in_progress' });
    const rows = deliveryRows();
    expect(rows.map((r) => [r.webhook_id, r.status, r.event])).toEqual([
      [a.id, 'pending', 'task.status_changed'],
      [b.id, 'pending', 'task.status_changed'],
    ]);
    const activityId = svc.activity.listForTask(task.id, 5).find((x) => x.type === 'task.status_changed')!.id;
    expect(rows.every((r) => r.activity_id === activityId)).toBe(true);
    const detail = svc.webhooks.getDelivery(rows[0]!.id);
    expect(WebhookDeliveryDetailSchema.parse(detail)).toEqual(detail);
    expect(detail.envelope).toMatchObject({
      version: 1,
      event: 'task.status_changed',
      activityId,
      project: { id: project.id, name: 'demo' },
      task: { id: task.id, title: 'Fix login', status: 'in_progress' },
      subtask: null,
      agent: null,
      data: { from: 'todo', to: 'in_progress' },
      url: `http://awm.test/projects/${project.id}/tasks/${task.id}`,
    });
    // One webhook.changed per webhook (not merged), alongside the task events.
    expect(events.filter((e) => e.type === 'webhook.changed').map((e) => e.webhookId)).toEqual([a.id, b.id]);
    expect(svc.webhooks.mustGet(a.id).lastDelivery).toMatchObject({ status: 'pending', responseStatus: null });
  });

  it('toStatuses filters task.status_changed and subtask.status_changed by payload.to', () => {
    const { project, task } = setup();
    create(project.id, { events: ['task.status_changed', 'subtask.status_changed'], toStatuses: ['done', 'blocked'] });
    const [sub] = svc.subtasks.add(task.id, { titles: ['step'] });
    svc.subtasks.update(sub!.id, { status: 'in_progress' });
    svc.tasks.update(task.id, { status: 'blocked' });
    svc.subtasks.update(sub!.id, { status: 'done' });
    const envs = deliveryRows().map((r) => JSON.parse(r.envelope) as { event: string; data: { to: string } });
    expect(envs.map((e) => `${e.event}:${e.data.to}`)).toEqual([
      'task.status_changed:blocked',
      'subtask.status_changed:done',
    ]);
  });

  it('disabled webhooks and unsubscribed types enqueue nothing; webhook.* types never enqueue', () => {
    const { project, task } = setup();
    const w = create(project.id, { events: ['note.added'] });
    const off = create(project.id, { events: ['task.status_changed'], enabled: false });
    svc.tasks.update(task.id, { status: 'in_progress' });
    expect(deliveryRows()).toHaveLength(0);
    // Config changes record webhook.* activity but never deliver it.
    update(off.id, { name: 'renamed' });
    update(w.id, { name: 'renamed too' });
    expect(deliveryRows()).toHaveLength(0);
    svc.tasks.addNote(task.id, { text: 'hello' });
    expect(deliveryRows().map((r) => r.event)).toEqual(['note.added']);
  });

  it('task.relations_changed delivers once per action: the mirror row on the other task is not enqueued', () => {
    const { project, task } = setup();
    const other = svc.tasks.create({ projectId: project.id, title: 'Login is broken' });
    create(project.id, { events: ['task.relations_changed'] });
    svc.relations.link(other.id, { kind: 'duplicates', targets: [task.id] });
    const rows = deliveryRows();
    expect(rows.map((r) => r.event)).toEqual(['task.relations_changed']);
    const env = JSON.parse(rows[0]!.envelope) as { task: { id: string }; data: Record<string, unknown> };
    expect(env.task.id).toBe(other.id);
    expect(env.data).toEqual({ added: [{ taskId: task.id, title: 'Fix login', relation: 'duplicates' }], removed: [] });
    // Both histories still show the change.
    expect(
      svc.activity.listForTask(task.id, 5).find((a) => a.type === 'task.relations_changed')?.payload,
    ).toMatchObject({ mirror: true });
  });

  it('a rolled-back mutation leaves no delivery rows', () => {
    const { project, task } = setup();
    create(project.id);
    const ctxMutate = () =>
      sqlite.transaction(() => {
        svc.tasks.update(task.id, { status: 'done' });
        throw new Error('boom');
      })();
    expect(ctxMutate).toThrow('boom');
    expect(deliveryRows()).toHaveLength(0);
    expect(svc.tasks.get(task.id)?.status).toBe('todo');
  });

  it('an enqueue failure is swallowed and the domain write commits', () => {
    const { project, task } = setup();
    create(project.id);
    const logs = captureLogs();
    sqlite.exec('DROP TABLE webhook_deliveries');
    svc.tasks.update(task.id, { status: 'done' });
    expect(svc.tasks.get(task.id)?.status).toBe('done');
    expect(logs.records.find((r) => String(r.msg).includes('webhook enqueue failed'))).toMatchObject({
      level: 'error',
      subsystem: 'webhooks',
    });
  });

  it('the envelope of task.deleted uses the payload title and a null status', () => {
    const { project, task } = setup();
    create(project.id, { events: ['task.deleted'] });
    svc.tasks.delete(task.id);
    const [row] = deliveryRows();
    expect(JSON.parse(row!.envelope)).toMatchObject({
      event: 'task.deleted',
      task: { id: task.id, title: 'Fix login', status: null },
    });
  });

  it('agent changes are attributed to the agent in the envelope', () => {
    const { project, task } = setup();
    create(project.id, { events: ['note.added'] });
    const reg = svc.agents.register({ name: 'claude-code', project: 'demo' });
    svc.tasks.addNote(task.id, { text: 'x'.repeat(5000) }, { agentId: reg.agent.id });
    const env = JSON.parse(deliveryRows()[0]!.envelope) as { agent: unknown; data: { text: string } };
    expect(env.agent).toEqual({ id: reg.agent.id, name: 'claude-code' });
    expect(env.data.text).toHaveLength(WEBHOOK_LIMITS.envelopeStringMax);
    expect(env.data.text.endsWith('…')).toBe(true);
    void project;
  });

  it('beyond 500 pending deliveries new ones are stored as failed (queue full)', () => {
    const { project, task } = setup();
    const w = create(project.id, { events: ['note.added'] });
    const insert = sqlite.prepare(
      "INSERT INTO webhook_deliveries (id, webhook_id, project_id, event, envelope, status, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, 'note.added', '{}', 'pending', ?, ?, ?)",
    );
    const ts = new Date().toISOString();
    for (let i = 0; i < WEBHOOK_LIMITS.maxPending; i++) insert.run(`d${i}`, w.id, project.id, ts, ts, ts);
    svc.tasks.addNote(task.id, { text: 'one more' });
    const last = deliveryRows().at(-1)!;
    expect(last).toMatchObject({ status: 'failed', error: QUEUE_FULL_ERROR });
  });
});

describe('delivery state', () => {
  const T0 = Date.parse('2026-10-08T12:00:00.000Z');

  function queued(n = 1) {
    const { project, task } = setup();
    const w = create(project.id, { events: ['note.added'] });
    for (let i = 0; i < n; i++) svc.tasks.addNote(task.id, { text: `n${i}` });
    return { project, task, w };
  }

  it('claimDue returns at most one job per webhook and sets the lease; a concurrent claim gets none', () => {
    const { project, task, w } = queued(2);
    const w2 = create(project.id, { name: 'two', events: ['note.added'] });
    svc.tasks.addNote(task.id, { text: 'n2' });
    const now = Date.now() + 1000;
    const jobs = svc.webhooks.claimDue(now, 10, 30_000);
    expect(jobs.map((j) => j.webhook.id).sort()).toEqual([w.id, w2.id].sort());
    expect(jobs[0]!.webhook.url).toBe(URL);
    const rows = deliveryRows().filter((r) => r.status === 'sending');
    expect(rows).toHaveLength(2);
    expect(svc.webhooks.claimDue(now, 10, 30_000)).toEqual([]);
    expect(svc.webhooks.claimDue(now, 0, 30_000)).toEqual([]);
  });

  it('recordAttempt: success resets consecutiveFailures', () => {
    const { w } = queued(1);
    sqlite.prepare('UPDATE webhooks SET consecutive_failures = 3 WHERE id = ?').run(w.id);
    const [job] = svc.webhooks.claimDue(Date.now() + 1000, 4, 30_000);
    svc.webhooks.recordAttempt(job!.delivery.id, {
      ok: true,
      responseStatus: 200,
      snippet: 'ok',
      durationMs: 12,
      retryable: false,
    });
    expect(svc.webhooks.getDeliverySummary(job!.delivery.id)).toMatchObject({
      status: 'success',
      attempts: 1,
      responseStatus: 200,
      responseSnippet: 'ok',
      durationMs: 12,
      error: null,
      nextAttemptAt: null,
    });
    expect(svc.webhooks.mustGet(w.id)).toMatchObject({
      consecutiveFailures: 0,
      lastDelivery: { status: 'success', responseStatus: 200 },
    });
  });

  it('recordAttempt: a retryable failure schedules backoff; the 6th failure marks it failed', () => {
    const { w } = queued(1);
    const [id] = deliveryRows().map((r) => r.id);
    let now = T0;
    const delays: number[] = [];
    for (let attempt = 1; attempt <= WEBHOOK_LIMITS.maxAttempts; attempt++) {
      const claimed = svc.webhooks.claimById(id!, now, 30_000);
      expect(claimed).not.toBeNull();
      svc.webhooks.recordAttempt(
        id!,
        { ok: false, responseStatus: 500, error: 'HTTP 500', durationMs: 5, retryable: true },
        now,
      );
      const d = svc.webhooks.getDeliverySummary(id!);
      expect(d.attempts).toBe(attempt);
      if (attempt < WEBHOOK_LIMITS.maxAttempts) {
        expect(d.status).toBe('pending');
        const next = Date.parse(d.nextAttemptAt!);
        delays.push(next - now);
        now = next;
      } else {
        expect(d).toMatchObject({ status: 'failed', nextAttemptAt: null, error: 'HTTP 500' });
      }
    }
    // random() = 0.5 -> no jitter.
    expect(delays).toEqual([...WEBHOOK_RETRY_DELAYS_MS]);
    expect(svc.webhooks.mustGet(w.id).consecutiveFailures).toBe(1);
  });

  it('jitter stays within +-20 %', () => {
    config.random = () => 0;
    expect(svc.webhooks.retryDelayMs(1)).toBe(8_000);
    config.random = () => 1;
    expect(svc.webhooks.retryDelayMs(1)).toBe(12_000);
    expect(svc.webhooks.retryDelayMs(9)).toBe(Math.round(WEBHOOK_RETRY_DELAYS_MS.at(-1)! * 1.2));
  });

  it('recordAttempt: Retry-After is honoured and clamped to [1 s, 30 min]', () => {
    queued(1);
    const [id] = deliveryRows().map((r) => r.id);
    const attempt = (retryAfterMs: number) => {
      svc.webhooks.claimById(id!, T0, 30_000);
      svc.webhooks.recordAttempt(
        id!,
        { ok: false, responseStatus: 429, durationMs: 1, retryable: true, retryAfterMs },
        T0,
      );
      return Date.parse(svc.webhooks.getDeliverySummary(id!).nextAttemptAt!) - T0;
    };
    expect(attempt(42_000)).toBe(42_000);
    expect(attempt(10)).toBe(1_000);
    expect(attempt(5 * 3600_000)).toBe(30 * 60_000);
  });

  it('a non-retryable failure fails at once', () => {
    queued(1);
    const [id] = deliveryRows().map((r) => r.id);
    svc.webhooks.claimById(id!, T0, 30_000);
    svc.webhooks.recordAttempt(
      id!,
      { ok: false, responseStatus: 404, error: 'HTTP 404', durationMs: 1, retryable: false },
      T0,
    );
    expect(svc.webhooks.getDeliverySummary(id!)).toMatchObject({ status: 'failed', attempts: 1 });
  });

  it('10 consecutive failures auto-disable, cancel pending and record webhook.disabled', () => {
    const { project, w } = queued(12);
    const ids = deliveryRows().map((r) => r.id);
    for (const id of ids.slice(0, WEBHOOK_LIMITS.autoDisableAfter)) {
      svc.webhooks.claimById(id, T0, 30_000);
      svc.webhooks.recordAttempt(
        id,
        { ok: false, responseStatus: 410, error: 'HTTP 410', durationMs: 1, retryable: false },
        T0,
      );
    }
    expect(svc.webhooks.mustGet(w.id)).toMatchObject({
      enabled: false,
      consecutiveFailures: WEBHOOK_LIMITS.autoDisableAfter,
      disabledReason: AUTO_DISABLE_REASON,
    });
    expect(
      deliveryRows()
        .slice(10)
        .map((r) => [r.status, r.error]),
    ).toEqual([
      ['failed', CANCELLED_ERROR],
      ['failed', CANCELLED_ERROR],
    ]);
    const disabled = svc.activity.listForProject(project.id, 50).find((a) => a.type === 'webhook.disabled');
    expect(disabled).toMatchObject({ agentId: null, payload: { name: 'hook', reason: AUTO_DISABLE_REASON } });
    // Disabled: nothing new is queued, nothing is claimed.
    const before = deliveryRows().length;
    svc.tasks.addNote(svc.tasks.list(project.id)[0]!.id, { text: 'later' });
    expect(deliveryRows()).toHaveLength(before);
  });

  it('manual disable cancels pending deliveries', () => {
    const { w } = queued(2);
    update(w.id, { enabled: false });
    expect(deliveryRows().map((r) => [r.status, r.error])).toEqual([
      ['failed', CANCELLED_ERROR],
      ['failed', CANCELLED_ERROR],
    ]);
  });

  it('retryDelivery only from failed (409 otherwise, and while the webhook is disabled)', () => {
    const { w } = queued(1);
    const [id] = deliveryRows().map((r) => r.id);
    expect(() => svc.webhooks.retryDelivery(id!)).toThrow(ConflictError);
    svc.webhooks.claimById(id!, T0, 30_000);
    svc.webhooks.recordAttempt(
      id!,
      { ok: false, responseStatus: 400, error: 'HTTP 400', durationMs: 1, retryable: false },
      T0,
    );
    const retried = svc.webhooks.retryDelivery(id!);
    expect(retried).toMatchObject({ status: 'pending', attempts: 0, error: null, responseStatus: null });
    svc.webhooks.claimById(id!, T0, 30_000);
    svc.webhooks.recordAttempt(id!, { ok: true, responseStatus: 200, durationMs: 1, retryable: false }, T0);
    expect(() => svc.webhooks.retryDelivery(id!)).toThrow(/Only failed deliveries/);
    expect(() => svc.webhooks.retryDelivery('nope')).toThrow(NotFoundError);
    update(w.id, { enabled: false });
    sqlite.prepare("UPDATE webhook_deliveries SET status = 'failed'").run();
    expect(() => svc.webhooks.retryDelivery(id!)).toThrow('Webhook is disabled');
  });

  it('queueCounts: pending includes sending, failed counted apart', () => {
    const { w } = queued(0);
    expect(svc.webhooks.queueCounts()).toEqual({ pending: 0, failed: 0 });
    const ping = svc.webhooks.enqueueTest(w.id);
    expect(svc.webhooks.queueCounts()).toEqual({ pending: 1, failed: 0 });
    sqlite.prepare("UPDATE webhook_deliveries SET status = 'sending' WHERE id = ?").run(ping.id);
    expect(svc.webhooks.queueCounts()).toEqual({ pending: 1, failed: 0 });
    sqlite.prepare("UPDATE webhook_deliveries SET status = 'failed' WHERE id = ?").run(ping.id);
    expect(svc.webhooks.queueCounts()).toEqual({ pending: 0, failed: 1 });
  });

  it('test deliveries (ping) work while disabled, are tried once and never count as failures', () => {
    const { w } = queued(0);
    update(w.id, { enabled: false });
    const ping = svc.webhooks.enqueueTest(w.id);
    expect(ping).toMatchObject({ event: 'ping', status: 'pending', activityId: null });
    expect(svc.webhooks.getDelivery(ping.id).envelope).toMatchObject({
      event: 'ping',
      data: { message: 'AWM test' },
      task: null,
    });
    const [job] = svc.webhooks.claimDue(Date.now() + 1000, 4, 30_000);
    expect(job?.delivery.id).toBe(ping.id);
    svc.webhooks.recordAttempt(ping.id, {
      ok: false,
      responseStatus: 500,
      durationMs: 1,
      retryable: true,
      error: 'HTTP 500',
    });
    expect(svc.webhooks.getDeliverySummary(ping.id)).toMatchObject({ status: 'failed', attempts: 1 });
    expect(svc.webhooks.mustGet(w.id).consecutiveFailures).toBe(0);
    expect(() => svc.webhooks.enqueueTest('nope')).toThrow(NotFoundError);
  });

  it('recordAttempt for a deleted webhook is a no-op', () => {
    const { w } = queued(1);
    const [job] = svc.webhooks.claimDue(Date.now() + 1000, 4, 30_000);
    svc.webhooks.delete(w.id);
    expect(deliveryRows()).toHaveLength(0);
    expect(() =>
      svc.webhooks.recordAttempt(job!.delivery.id, { ok: true, durationMs: 1, retryable: false }),
    ).not.toThrow();
  });

  it('recoverExpiredLeases returns expired sending rows to pending; nextWakeAt reports due work', () => {
    queued(1);
    const now = Date.now() + 1000;
    const [job] = svc.webhooks.claimDue(now, 4, 30_000);
    expect(svc.webhooks.nextWakeAt()).toBe(now + 30_000);
    expect(svc.webhooks.recoverExpiredLeases(now + 10_000)).toBe(0);
    expect(svc.webhooks.recoverExpiredLeases(now + 31_000)).toBe(1);
    expect(svc.webhooks.getDeliverySummary(job!.delivery.id)).toMatchObject({ status: 'pending', attempts: 0 });
    expect(svc.webhooks.nextWakeAt()).toBeLessThanOrEqual(now);
  });

  it('prune keeps the newest 200 finished per webhook and drops those older than 7 days', () => {
    const { project, w } = queued(0);
    const insert = sqlite.prepare(
      "INSERT INTO webhook_deliveries (id, webhook_id, project_id, event, envelope, status, created_at, updated_at) VALUES (?, ?, ?, 'note.added', '{}', ?, ?, ?)",
    );
    const now = T0;
    const at = (msAgo: number) => new Date(now - msAgo).toISOString();
    for (let i = 0; i < 250; i++)
      insert.run(`r${String(i).padStart(3, '0')}`, w.id, project.id, 'success', at(250_000 - i * 1000), at(0));
    insert.run('old', w.id, project.id, 'failed', at(8 * 86_400_000), at(0));
    insert.run('oldPending', w.id, project.id, 'pending', at(8 * 86_400_000), at(0));
    expect(svc.webhooks.prune(now)).toBe(51);
    const left = (sqlite.prepare('SELECT id FROM webhook_deliveries ORDER BY id').pluck().all() as string[]).filter(
      (x) => x.startsWith('r'),
    );
    expect(left).toHaveLength(WEBHOOK_LIMITS.keepPerWebhook);
    expect(left[0]).toBe('r050');
    expect(sqlite.prepare("SELECT COUNT(*) FROM webhook_deliveries WHERE id = 'oldPending'").pluck().get()).toBe(1);
  });

  it('listDeliveries is newest first, filters by status and 404s for an unknown webhook', () => {
    const { w } = queued(3);
    const list = svc.webhooks.listDeliveries(w.id, { limit: 2 });
    expect(list).toHaveLength(2);
    const all = deliveryRows();
    expect(list.map((d) => d.id)).toEqual([all[2]!.id, all[1]!.id]);
    expect(svc.webhooks.listDeliveries(w.id, { limit: 50, status: 'success' })).toEqual([]);
    expect(() => svc.webhooks.listDeliveries('nope', { limit: 5 })).toThrow(NotFoundError);
    expect(JSON.stringify(list)).not.toContain('envelope');
  });
});

describe('personal webhooks', () => {
  it('need a signed-in user, ignore events, are skipped by the activity outbox and get routed notifications', () => {
    const { project, task } = setup();
    const ola = svc.users.create({ name: 'Ola', role: 'member' }).user;
    const olaU = { id: ola.id, name: ola.name, role: 'member' as const };
    expect(() => create(project.id, { personal: true })).toThrow(ConflictError);
    expect(CreateWebhookInput.safeParse({ name: 'x', url: URL, events: [] }).success).toBe(false);
    expect(CreateWebhookInput.safeParse({ name: 'x', url: URL, personal: true }).success).toBe(true);

    const personal = runAsUser(olaU, () => create(project.id, { personal: true }));
    expect(WebhookSchema.parse(personal)).toMatchObject({
      userId: ola.id,
      userName: 'Ola',
      events: [],
      toStatuses: null,
    });
    const shared = create(project.id);
    expect(shared).toMatchObject({ userId: null, userName: null });

    const { agent } = svc.agents.register({ name: 'bot', project: 'demo' });
    svc.notifications.setGlobal(ola.id, { kinds: { blocked: { channels: ['webhook'] } } });
    runAsUser(olaU, () => svc.watchers.watch(task.id));
    sqlite.prepare('DELETE FROM webhook_deliveries').run();
    events.length = 0;
    svc.tasks.update(task.id, { status: 'blocked' }, { agentId: agent.id });

    const rows = deliveryRows();
    expect(rows.map((r) => [r.webhook_id, r.event]).sort()).toEqual(
      [
        [shared.id, 'task.status_changed'],
        [personal.id, 'notification'],
      ].sort(),
    );
    const notification = rows.find((r) => r.event === 'notification')!;
    expect(notification.status).toBe('pending');
    expect(JSON.parse(notification.envelope)).toMatchObject({
      event: 'notification',
      task: { id: task.id, title: 'Fix login', status: 'blocked' },
      agent: { id: agent.id, name: 'bot' },
      data: { kind: 'blocked', reason: 'watching', recipient: { id: ola.id, name: 'Ola' } },
      url: `http://awm.test/projects/${project.id}/tasks/${task.id}`,
    });
    expect(events).toContainEqual({ type: 'webhook.changed', projectId: project.id, webhookId: personal.id });
    // No in-app row: Ola's only channel for `blocked` is the webhook.
    expect(svc.notifications.feed(ola.id).notifications).toEqual([]);
  });
});
