import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Activity, LEASE_WAITER_TTL_SECONDS, type ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

const NAME = 'merge-deploy';
/** Long-poll re-check interval in these tests (long, so the bus and the expiry timer are what wake a waiter). */
const POLL_MS = 30_000;

let svc: Services;
let bus: EventBus;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];
/** Start of the leases service's clock: real now, since agent staleness compares it with real `lastSeenAt` times. */
let START: number;
/** The leases service's clock (ms). */
let t: number;

beforeEach(() => {
  START = Date.now();
  t = START;
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus, { leases: { now: () => t, pollMs: POLL_MS } });
});

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
});

const agent = (name: string, project = 'demo') => svc.agents.register({ name, project }).agent;

const leaseActivity = (projectId: string): Activity[] =>
  svc.activity
    .listForProject(projectId, 200)
    .filter((a) => a.type.startsWith('lease.'))
    .reverse();

const leaseEvents = () => events.filter((e) => e.type === 'lease.changed');

const waiterCount = () => (sqlite.prepare('SELECT count(*) AS n FROM project_lease_waiters').get() as { n: number }).n;

describe('leases: acquire', () => {
  it('a free lease is acquired: holder, lease.acquired activity, lease.changed with the name', async () => {
    const a = agent('alice');
    events.length = 0;
    const r = await svc.leases.acquire(a.id, { name: NAME });
    expect(r.acquired).toBe(true);
    expect(r.position).toBeNull();
    expect(r.state.holder).toMatchObject({
      agentId: a.id,
      agent: { id: a.id, name: 'alice', staleAt: null },
      ttlSeconds: 1800,
      acquiredAt: new Date(START).toISOString(),
      expiresAt: new Date(START + 1800_000).toISOString(),
      taskId: null,
      taskKey: null,
    });
    expect(r.state.queue).toEqual([]);
    expect(leaseEvents()).toEqual([{ type: 'lease.changed', projectId: a.projectId, name: NAME }]);
    expect(events.some((e) => e.type === 'activity.added')).toBe(true);
    const [row] = leaseActivity(a.projectId);
    expect(row).toMatchObject({
      type: 'lease.acquired',
      agentId: a.id,
      payload: {
        name: NAME,
        ttlSeconds: 1800,
        expiresAt: new Date(START + 1800_000).toISOString(),
        waitedSeconds: null,
      },
    });
  });

  it('a held lease is not acquired without wait: no queue entry, the holder stays', async () => {
    const a = agent('alice');
    const b = agent('bob');
    await svc.leases.acquire(a.id, { name: NAME });
    const r = await svc.leases.acquire(b.id, { name: NAME });
    expect(r).toMatchObject({ acquired: false, position: null });
    expect(r.state.holder?.agentId).toBe(a.id);
    expect(r.state.queue).toEqual([]);
    expect(waiterCount()).toBe(0);
  });

  it('re-acquiring by the holder renews it (idempotent, one lease.acquired row)', async () => {
    const a = agent('alice');
    await svc.leases.acquire(a.id, { name: NAME, ttlSeconds: 60 });
    t += 30_000;
    const r = await svc.leases.acquire(a.id, { name: NAME, ttlSeconds: 120, note: 'deploying' });
    expect(r.acquired).toBe(true);
    expect(r.state.holder).toMatchObject({
      acquiredAt: new Date(START).toISOString(),
      renewedAt: new Date(START + 30_000).toISOString(),
      expiresAt: new Date(START + 150_000).toISOString(),
      ttlSeconds: 120,
      note: 'deploying',
    });
    expect(leaseActivity(a.projectId).map((x) => x.type)).toEqual(['lease.acquired']);
  });

  it('accepts a task key or id of the agent project; another project task is NotFound', async () => {
    const a = agent('alice');
    const task = svc.tasks.create({ projectId: a.projectId, title: 'Ship it' });
    const key = svc.tasks.mustGet(task.id).key!;
    const r = await svc.leases.acquire(a.id, { name: NAME, taskId: key.toLowerCase() });
    expect(r.state.holder).toMatchObject({ taskId: task.id, taskKey: key });
    expect(leaseActivity(a.projectId)[0]!.taskId).toBe(task.id);

    const other = agent('olga', 'other');
    const foreign = svc.tasks.create({ projectId: other.projectId, title: 'Elsewhere' });
    await expect(svc.leases.acquire(a.id, { name: 'x', taskId: foreign.id })).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.leases.acquire(a.id, { name: 'x', taskId: 'NOPE-9' })).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.leases.acquire('missing', { name: 'x' })).rejects.toBeInstanceOf(NotFoundError);
  });

  it('leases are scoped per project', async () => {
    const a = agent('alice');
    const o = agent('olga', 'other');
    expect((await svc.leases.acquire(a.id, { name: NAME })).acquired).toBe(true);
    expect((await svc.leases.acquire(o.id, { name: NAME })).acquired).toBe(true);
  });
});

describe('leases: FIFO queue', () => {
  it('three waiters get the lease in enqueue order; lease.queued rows carry the position', async () => {
    const [a, b, c, d] = ['alice', 'bob', 'carol', 'dave'].map((n) => agent(n));
    await svc.leases.acquire(a!.id, { name: NAME });
    const qb = await svc.leases.acquire(b!.id, { name: NAME, wait: true });
    t += 1000;
    const qc = await svc.leases.acquire(c!.id, { name: NAME, wait: true });
    t += 1000;
    const qd = await svc.leases.acquire(d!.id, { name: NAME, wait: true });
    expect([qb.position, qc.position, qd.position]).toEqual([1, 2, 3]);
    expect(qd.state.queue.map((w) => w.agentId)).toEqual([b!.id, c!.id, d!.id]);

    t += 1000;
    expect(svc.leases.release(a!.id, { name: NAME })).toMatchObject({ released: true, left: false });
    // The lease is free, but only the queue head may take it.
    expect(await svc.leases.acquire(d!.id, { name: NAME, wait: true })).toMatchObject({ acquired: false, position: 3 });
    expect(await svc.leases.acquire(c!.id, { name: NAME, wait: true })).toMatchObject({ acquired: false, position: 2 });
    const gb = await svc.leases.acquire(b!.id, { name: NAME, wait: true });
    expect(gb).toMatchObject({ acquired: true, position: null });
    expect(gb.state.queue.map((w) => [w.agentId, w.position])).toEqual([
      [c!.id, 1],
      [d!.id, 2],
    ]);

    svc.leases.release(b!.id, { name: NAME });
    expect((await svc.leases.acquire(d!.id, { name: NAME, wait: true })).acquired).toBe(false);
    expect((await svc.leases.acquire(c!.id, { name: NAME, wait: true })).acquired).toBe(true);
    svc.leases.release(c!.id, { name: NAME });
    expect((await svc.leases.acquire(d!.id, { name: NAME, wait: true })).acquired).toBe(true);

    const rows = leaseActivity(a!.projectId);
    expect(rows.filter((x) => x.type === 'lease.queued').map((x) => [x.agentId, x.payload.position])).toEqual([
      [b!.id, 1],
      [c!.id, 2],
      [d!.id, 3],
    ]);
    const acquired = rows.filter((x) => x.type === 'lease.acquired');
    expect(acquired.map((x) => x.agentId)).toEqual([a!.id, b!.id, c!.id, d!.id]);
    expect(acquired[1]!.payload.waitedSeconds).toBe(3);
  });

  it('a non-waiting caller never jumps the queue; a queued caller asking without wait keeps its place', async () => {
    const [a, b, e] = ['alice', 'bob', 'eve'].map((n) => agent(n));
    await svc.leases.acquire(a!.id, { name: NAME });
    await svc.leases.acquire(b!.id, { name: NAME, wait: true });
    svc.leases.release(a!.id, { name: NAME });
    expect(await svc.leases.acquire(e!.id, { name: NAME })).toMatchObject({ acquired: false, position: null });
    expect(await svc.leases.acquire(e!.id, { name: NAME, timeoutSec: 30 })).toMatchObject({
      acquired: false,
      position: null,
    });
    expect(waiterCount()).toBe(1);
    // bob asks without wait: still first, so it takes the free lease.
    expect((await svc.leases.acquire(b!.id, { name: NAME })).acquired).toBe(true);
  });

  it('a waiter that stops calling leaves the queue after the waiter TTL; a dead head is skipped', async () => {
    const [a, b, c] = ['alice', 'bob', 'carol'].map((n) => agent(n));
    await svc.leases.acquire(a!.id, { name: NAME });
    await svc.leases.acquire(b!.id, { name: NAME, wait: true });
    t += 60_000;
    await svc.leases.acquire(c!.id, { name: NAME, wait: true });
    t += (LEASE_WAITER_TTL_SECONDS - 60) * 1000 + 1;
    // bob has not called for longer than the waiter TTL: hidden on read, dropped on the next write.
    expect(svc.leases.get(a!.projectId, NAME).queue.map((w) => w.agentId)).toEqual([c!.id]);
    svc.leases.release(a!.id, { name: NAME });
    expect(waiterCount()).toBe(1);
    expect((await svc.leases.acquire(c!.id, { name: NAME, wait: true })).acquired).toBe(true);
  });

  it('a removed or stale agent is not the queue head', async () => {
    const [a, b, c] = ['alice', 'bob', 'carol'].map((n) => agent(n));
    await svc.leases.acquire(a!.id, { name: NAME });
    await svc.leases.acquire(b!.id, { name: NAME, wait: true });
    await svc.leases.acquire(c!.id, { name: NAME, wait: true });
    sqlite.prepare('UPDATE agents SET removed_at = ? WHERE id = ?').run(new Date(START).toISOString(), b!.id);
    svc.leases.release(a!.id, { name: NAME });
    expect((await svc.leases.acquire(c!.id, { name: NAME, wait: true })).acquired).toBe(true);
  });
});

describe('leases: expiry', () => {
  it('an expired lease is taken over and released with reason expired', async () => {
    const a = agent('alice');
    const b = agent('bob');
    await svc.leases.acquire(a.id, { name: NAME, ttlSeconds: 10 });
    t += 9_000;
    expect((await svc.leases.acquire(b.id, { name: NAME })).acquired).toBe(false);
    t += 2_000;
    expect(svc.leases.get(a.projectId, NAME).holder).toBeNull(); // a read shows it free
    const r = await svc.leases.acquire(b.id, { name: NAME });
    expect(r.acquired).toBe(true);
    const rows = leaseActivity(a.projectId);
    expect(rows.map((x) => [x.type, x.agentId])).toEqual([
      ['lease.acquired', a.id],
      ['lease.released', a.id],
      ['lease.acquired', b.id],
    ]);
    expect(rows[1]!.payload).toEqual({ name: NAME, reason: 'expired', heldSeconds: 11 });
  });

  it('sweepExpired releases expired leases and drops dead waiters; an idle sweep writes nothing', async () => {
    const a = agent('alice');
    const b = agent('bob');
    await svc.leases.acquire(a.id, { name: NAME, ttlSeconds: 10 });
    await svc.leases.acquire(b.id, { name: 'other', ttlSeconds: 3600 });
    await svc.leases.acquire(a.id, { name: 'other', wait: true });
    events.length = 0;
    expect(svc.leases.sweepExpired()).toEqual({ released: [], droppedWaiters: 0 });
    expect(events).toEqual([]);

    t += LEASE_WAITER_TTL_SECONDS * 1000 + 1;
    expect(svc.leases.sweepExpired()).toEqual({ released: [`${a.projectId}/${NAME}`], droppedWaiters: 1 });
    expect(
      leaseEvents()
        .map((e) => e.name)
        .sort(),
    ).toEqual([NAME, 'other']);
    expect(svc.leases.list(a.projectId).leases.map((l) => [l.name, l.holder?.agentId, l.queue.length])).toEqual([
      ['other', b.id, 0],
    ]);
    const released = leaseActivity(a.projectId).find((x) => x.type === 'lease.released')!;
    expect(released.payload).toMatchObject({ name: NAME, reason: 'expired' });
  });

  it('the stale sweep releases a stale agent leases (reason stale) and drops its waiter rows', async () => {
    const a = agent('alice');
    const b = agent('bob');
    await svc.leases.acquire(a.id, { name: NAME });
    await svc.leases.acquire(b.id, { name: 'other' });
    await svc.leases.acquire(a.id, { name: 'other', wait: true });
    sqlite.prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', a.id);
    events.length = 0;
    expect(svc.agents.sweepStale(60_000).agentIds).toEqual([a.id]);
    expect(svc.leases.get(a.projectId, NAME).holder).toBeNull();
    expect(waiterCount()).toBe(0);
    const released = leaseActivity(a.projectId).find((x) => x.type === 'lease.released')!;
    expect(released).toMatchObject({ agentId: a.id, payload: { name: NAME, reason: 'stale' } });
    expect(
      leaseEvents()
        .map((e) => e.name)
        .sort(),
    ).toEqual([NAME, 'other']);
  });
});

describe('leases: renew, release, forceRelease, list', () => {
  it('renew: holder only; an expired lease cannot be renewed', async () => {
    const a = agent('alice');
    const b = agent('bob');
    expect(() => svc.leases.renew(a.id, { name: NAME })).toThrow(ConflictError);
    await svc.leases.acquire(a.id, { name: NAME, ttlSeconds: 60 });
    expect(() => svc.leases.renew(b.id, { name: NAME })).toThrow(ConflictError);
    t += 50_000;
    events.length = 0;
    const r = svc.leases.renew(a.id, { name: NAME });
    expect(r.state.holder).toMatchObject({ expiresAt: new Date(t + 60_000).toISOString(), ttlSeconds: 60 });
    expect(svc.leases.renew(a.id, { name: NAME, ttlSeconds: 600 }).state.holder?.expiresAt).toBe(
      new Date(t + 600_000).toISOString(),
    );
    expect(leaseEvents()).toHaveLength(2);
    expect(leaseActivity(a.projectId).map((x) => x.type)).toEqual(['lease.acquired']);
    t += 601_000;
    expect(() => svc.leases.renew(a.id, { name: NAME })).toThrow(/expired/);
  });

  it('release: a waiter leaves the queue silently; neither holder nor waiter is a no-op', async () => {
    const a = agent('alice');
    const b = agent('bob');
    const c = agent('carol');
    await svc.leases.acquire(a.id, { name: NAME });
    await svc.leases.acquire(b.id, { name: NAME, wait: true });
    const before = leaseActivity(a.projectId).length;
    const r = svc.leases.release(b.id, { name: NAME });
    expect(r).toMatchObject({ released: false, left: true });
    expect(r.state.queue).toEqual([]);
    expect(leaseActivity(a.projectId)).toHaveLength(before);
    expect(svc.leases.release(c.id, { name: NAME })).toMatchObject({ released: false, left: false });
    const rel = svc.leases.release(a.id, { name: NAME });
    expect(rel).toMatchObject({ released: true, left: false, state: { holder: null } });
    expect(leaseActivity(a.projectId).at(-1)).toMatchObject({
      type: 'lease.released',
      payload: { reason: 'released' },
    });
  });

  it('forceRelease: reason forced; NotFound when nothing is held', async () => {
    const a = agent('alice');
    expect(() => svc.leases.forceRelease(a.projectId, NAME)).toThrow(NotFoundError);
    await svc.leases.acquire(a.id, { name: NAME });
    t += 5_000;
    expect(svc.leases.forceRelease(a.projectId, NAME).holder).toBeNull();
    expect(leaseActivity(a.projectId).at(-1)).toMatchObject({
      type: 'lease.released',
      agentId: null,
      payload: { name: NAME, reason: 'forced', heldSeconds: 5 },
    });
  });

  it('list: names with a live holder or live waiters, sorted', async () => {
    const a = agent('alice');
    const b = agent('bob');
    await svc.leases.acquire(a.id, { name: 'zeta' });
    await svc.leases.acquire(a.id, { name: 'alpha', ttlSeconds: 10 });
    await svc.leases.acquire(b.id, { name: 'zeta', wait: true });
    expect(svc.leases.list(a.projectId).leases.map((l) => l.name)).toEqual(['alpha', 'zeta']);
    t += 11_000;
    const { leases } = svc.leases.list(a.projectId);
    expect(leases.map((l) => l.name)).toEqual(['zeta']);
    expect(leases[0]!.queue).toMatchObject([{ agentId: b.id, agent: { name: 'bob' }, position: 1 }]);
  });
});

describe('leases: long-poll', () => {
  it('resolves as soon as the holder releases; unsubscribes afterwards', async () => {
    const a = agent('alice');
    const b = agent('bob');
    await svc.leases.acquire(a.id, { name: NAME });
    const listeners = bus.listenerCount;
    const pending = svc.leases.acquire(b.id, { name: NAME, wait: true, timeoutSec: 60 });
    expect(bus.listenerCount).toBe(listeners + 1);
    svc.leases.release(a.id, { name: NAME });
    const r = await pending;
    expect(r).toMatchObject({ acquired: true, position: null });
    expect(r.state.holder?.agentId).toBe(b.id);
    expect(bus.listenerCount).toBe(listeners);
  });

  it('a change of another lease name does not hand this one over', async () => {
    vi.useFakeTimers();
    const a = agent('alice');
    const b = agent('bob');
    await svc.leases.acquire(a.id, { name: NAME });
    await svc.leases.acquire(a.id, { name: 'other' });
    const pending = svc.leases.acquire(b.id, { name: NAME, wait: true, timeoutSec: 5 });
    svc.leases.release(a.id, { name: 'other' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toMatchObject({ acquired: false, position: 1 });
  });

  it('times out with the not-acquired result and its queue position', async () => {
    vi.useFakeTimers();
    const a = agent('alice');
    const b = agent('bob');
    await svc.leases.acquire(a.id, { name: NAME });
    const listeners = bus.listenerCount;
    let done = false;
    const pending = svc.leases.acquire(b.id, { name: NAME, wait: true, timeoutSec: 10 }).finally(() => (done = true));
    await vi.advanceTimersByTimeAsync(9_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toMatchObject({ acquired: false, position: 1 });
    expect(bus.listenerCount).toBe(listeners);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('takes the lease when the holder TTL passes during the wait (expiry timer)', async () => {
    vi.useFakeTimers();
    const a = agent('alice');
    const b = agent('bob');
    await svc.leases.acquire(a.id, { name: NAME, ttlSeconds: 10 });
    const pending = svc.leases.acquire(b.id, { name: NAME, wait: true, timeoutSec: 60, ttlSeconds: 30 });
    t += 10_000;
    await vi.advanceTimersByTimeAsync(10_010);
    const r = await pending;
    expect(r.acquired).toBe(true);
    expect(r.state.holder).toMatchObject({ agentId: b.id, ttlSeconds: 30 });
    expect(leaseActivity(a.projectId).map((x) => [x.type, x.payload.reason ?? null])).toEqual([
      ['lease.acquired', null],
      ['lease.queued', null],
      ['lease.released', 'expired'],
      ['lease.acquired', null],
    ]);
  });

  it('the poll catches a release written by another process (no bus event)', async () => {
    vi.useFakeTimers();
    const a = agent('alice');
    const b = agent('bob');
    await svc.leases.acquire(a.id, { name: NAME });
    const pending = svc.leases.acquire(b.id, { name: NAME, wait: true, timeoutSec: 60 });
    sqlite.prepare('DELETE FROM project_leases WHERE name = ?').run(NAME);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await pending).toMatchObject({ acquired: true });
  });

  it('an abort signal ends the wait early with the not-acquired result', async () => {
    const a = agent('alice');
    const b = agent('bob');
    await svc.leases.acquire(a.id, { name: NAME });
    const controller = new AbortController();
    const pending = svc.leases.acquire(
      b.id,
      { name: NAME, wait: true, timeoutSec: 120 },
      { signal: controller.signal },
    );
    controller.abort();
    expect(await pending).toMatchObject({ acquired: false, position: 1 });
  });

  it('two long-polling waiters are served in queue order', async () => {
    const [a, b, c] = ['alice', 'bob', 'carol'].map((n) => agent(n));
    await svc.leases.acquire(a!.id, { name: NAME });
    const pb = svc.leases.acquire(b!.id, { name: NAME, wait: true, timeoutSec: 60 });
    t += 1;
    const pc = svc.leases.acquire(c!.id, { name: NAME, wait: true, timeoutSec: 60 });
    svc.leases.release(a!.id, { name: NAME });
    expect((await pb).acquired).toBe(true);
    svc.leases.release(b!.id, { name: NAME });
    expect((await pc).acquired).toBe(true);
  });
});

describe('leases: atomicity across processes', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('two server processes on one DB file hand the lease out strictly one after the other', async () => {
    dir = mkdtempSync(join(tmpdir(), 'awm-leases-'));
    const file = join(dir, 'awm.db');
    const one = openDb(file);
    const two = openDb(file);
    try {
      const s1 = createServices(one.db, new EventBus());
      const s2 = createServices(two.db, new EventBus());
      const a = s1.agents.register({ name: 'alice', project: 'demo' }).agent;
      const b = s2.agents.register({ name: 'bob', project: 'demo' }).agent;
      const results = await Promise.all([
        s1.leases.acquire(a.id, { name: NAME }),
        s2.leases.acquire(b.id, { name: NAME }),
      ]);
      expect(results.map((r) => r.acquired)).toEqual([true, false]);
      expect(s2.leases.get(b.projectId, NAME).holder?.agentId).toBe(a.id);
      // The primary key is the last guard against a second holder.
      expect(() =>
        two.sqlite
          .prepare(
            `INSERT INTO project_leases (project_id, name, holder_agent_id, ttl_seconds, acquired_at, renewed_at, expires_at)
             VALUES (?, ?, ?, 60, 'x', 'x', 'x')`,
          )
          .run(b.projectId, NAME, b.id),
      ).toThrow(/UNIQUE|PRIMARY/);
      s1.leases.release(a.id, { name: NAME });
      expect((await s2.leases.acquire(b.id, { name: NAME })).acquired).toBe(true);
    } finally {
      one.sqlite.close();
      two.sqlite.close();
    }
  });
});
