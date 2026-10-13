import type { ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startEmbeddingsWorker } from './embeddings-worker.js';
import type { EventListener } from './events.js';
import { Backoff, type EmbedMode } from './services/embeddings-client.js';
import type { EmbeddingsStatus } from './services/embeddings.js';

/** Fake embeddings service: `queue` docs are settled `batch` at a time; `up` drives probe / runOnce. */
class FakeEmbeddings {
  config: { mode: EmbedMode; model: string; url: string };
  enabled = true;
  up = true;
  queue = 0;
  lastError: string | null = null;
  probes = 0;
  runs = 0;
  sweeps = 0;
  marked: Array<Pick<ServerEvent, 'type' | 'projectId' | 'taskId'> | undefined> = [];
  constructor(mode: EmbedMode = 'auto') {
    this.config = { mode, model: 'fake-embed', url: 'http://fake:11434' };
  }
  status(): EmbeddingsStatus {
    return {
      enabled: this.enabled,
      mode: this.config.mode,
      model: this.config.model,
      dims: this.enabled ? 4 : null,
      ready: this.enabled && this.up,
      pending: this.queue,
      embedded: 0,
      lastError: this.lastError,
    };
  }
  async probe() {
    this.probes++;
    this.lastError = this.up ? null : 'connect ECONNREFUSED';
    return this.up;
  }
  async runOnce(limit = 32) {
    this.runs++;
    if (!this.up) throw new Error('connect ECONNREFUSED');
    const n = Math.min(limit, this.queue);
    this.queue -= n;
    return n;
  }
  markDirty(event?: Pick<ServerEvent, 'type' | 'projectId' | 'taskId'>) {
    this.marked.push(event);
  }
  async sweep() {
    this.sweeps++;
    return { dirty: 0, pruned: 0 };
  }
}

class FakeBus {
  listeners = new Set<EventListener>();
  subscribe(listener: EventListener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  emit(event: ServerEvent) {
    for (const l of this.listeners) l(event);
  }
}

/**
 * Advances the fake clock, then lets the worker's yields between batches (real `setImmediate`, not faked) run.
 */
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 50; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

const taskChanged = (taskId = 't1'): ServerEvent => ({ type: 'task.changed', projectId: 'p1', taskId });

let svc: FakeEmbeddings;
let bus: FakeBus;
let logs: string[];
let warns: string[];
let worker: { stop(): void } | undefined;

function start(opts: Parameters<typeof startEmbeddingsWorker>[2] = {}) {
  worker = startEmbeddingsWorker(svc, bus, {
    debounceMs: 500,
    pollMs: 5000,
    sweepMs: 60_000,
    batchSize: 10,
    // random 0.5 = no jitter: 1 s, 2 s, 4 s ...
    backoff: new Backoff(() => 0.5),
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
    now: () => Date.now(),
    ...opts,
  });
  return worker;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  svc = new FakeEmbeddings();
  bus = new FakeBus();
  logs = [];
  warns = [];
  worker = undefined;
});

afterEach(() => {
  worker?.stop();
  vi.useRealTimers();
});

describe('embeddings worker', () => {
  it('probes at start, sweeps once and backfills in batches until nothing is dirty', async () => {
    svc.queue = 95;
    start();
    expect(svc.probes).toBe(0);
    await advance(0);
    expect(svc.probes).toBe(1);
    expect(svc.sweeps).toBe(1);
    expect(svc.queue).toBe(0);
    // 10 batches of 10 (the last one 5), then one empty run.
    expect(svc.runs).toBe(11);
    expect(logs.some((m) => /backfill of 95 doc\(s\) started/.test(m))).toBe(true);
    expect(logs.some((m) => /backfill done, 95 doc\(s\)/.test(m))).toBe(true);
    expect(warns).toEqual([]);
  });

  it('polls every pollMs once idle and sweeps again only after sweepMs; no backfill log for a few docs', async () => {
    svc.queue = 3;
    start();
    await advance(0);
    expect(svc.runs).toBe(2);
    await advance(4999);
    expect(svc.runs).toBe(2);
    await advance(1);
    expect(svc.runs).toBe(3);
    expect(svc.probes).toBe(1); // ready: no new probe per poll
    expect(svc.sweeps).toBe(1);
    await advance(60_000);
    expect(svc.sweeps).toBe(2);
    expect(logs.filter((m) => m.includes('backfill'))).toEqual([]);
  });

  it('batches bus events into one run debounceMs after the first one and ignores unrelated event types', async () => {
    start();
    await advance(0);
    const runs = svc.runs;
    bus.emit(taskChanged('a'));
    await advance(200);
    // Later events join the pending run (no postponing: a busy board still gets embedded within debounceMs).
    bus.emit(taskChanged('b'));
    bus.emit({ type: 'agent.changed', projectId: 'p1' });
    bus.emit({ type: 'message.changed', projectId: 'p1' });
    expect(svc.marked.map((e) => e?.type)).toEqual(['task.changed', 'task.changed', 'message.changed']);
    await advance(299);
    expect(svc.runs).toBe(runs);
    svc.queue = 2;
    await advance(1);
    expect(svc.runs).toBe(runs + 2); // one batch + the empty run that ends the drain
    expect(svc.queue).toBe(0);
    // The poll stays the next timer: no second run for the same burst.
    await advance(4999);
    expect(svc.runs).toBe(runs + 2);
  });

  it('backs off while the model is down, logs it once and recovers when it answers again', async () => {
    svc.up = false;
    svc.queue = 4;
    start();
    await advance(0);
    expect(svc.probes).toBe(1);
    expect(svc.runs).toBe(0);
    expect(logs.filter((m) => m.includes('unavailable'))).toHaveLength(1);
    expect(logs[0]).toContain('connect ECONNREFUSED');
    // Events while down only mark: no run before the backoff timer.
    bus.emit(taskChanged());
    await advance(999);
    expect(svc.probes).toBe(1);
    await advance(1);
    expect(svc.probes).toBe(2);
    await advance(1999);
    expect(svc.probes).toBe(2);
    await advance(1);
    expect(svc.probes).toBe(3);
    expect(logs.filter((m) => m.includes('unavailable'))).toHaveLength(1); // once per state change
    svc.up = true;
    await advance(4000);
    expect(svc.probes).toBe(4);
    expect(svc.queue).toBe(0);
    expect(logs.some((m) => m.includes('is back'))).toBe(true);
    expect(warns).toEqual([]); // mode auto logs on the info sink
  });

  it('a model failure during a run backs off and probes again before the next run', async () => {
    start();
    await advance(0);
    expect(svc.probes).toBe(1);
    svc.up = false;
    bus.emit(taskChanged());
    await advance(500);
    const runs = svc.runs;
    expect(logs.filter((m) => m.includes('unavailable'))).toHaveLength(1);
    // Backoff 1 s, then a probe (still down): no run.
    await advance(1000);
    expect(svc.probes).toBe(2);
    expect(svc.runs).toBe(runs);
    svc.up = true;
    svc.queue = 1;
    await advance(2000);
    expect(svc.probes).toBe(3);
    expect(svc.queue).toBe(0);
  });

  it('mode on reports state changes on the warning sink', async () => {
    svc = new FakeEmbeddings('on');
    svc.up = false;
    start();
    await advance(0);
    expect(warns.filter((m) => m.includes('unavailable'))).toHaveLength(1);
    svc.up = true;
    await advance(1000);
    expect(warns.some((m) => m.includes('is back'))).toBe(true);
  });

  it('stop() clears the timers and unsubscribes; nothing runs afterwards', async () => {
    start();
    await advance(0);
    expect(vi.getTimerCount()).toBe(1); // the poll
    expect(bus.listeners.size).toBe(1);
    worker!.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(bus.listeners.size).toBe(0);
    const { probes, runs } = svc;
    bus.emit(taskChanged());
    await advance(600_000);
    expect(svc.probes).toBe(probes);
    expect(svc.runs).toBe(runs);
    expect(svc.marked).toEqual([]);
  });

  it('stop() during a backoff wait leaves no timer behind', async () => {
    svc.up = false;
    start();
    await advance(0);
    expect(vi.getTimerCount()).toBe(1);
    worker!.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('mode off never starts: no probe, no subscription, no timer', async () => {
    svc = new FakeEmbeddings('off');
    start();
    await advance(600_000);
    expect(svc.probes).toBe(0);
    expect(svc.runs).toBe(0);
    expect(bus.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(logs).toEqual([]);
  });

  it('without sqlite-vec it logs once and never starts', async () => {
    svc.enabled = false;
    start();
    await advance(600_000);
    expect(svc.probes).toBe(0);
    expect(bus.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(logs).toEqual(['[awm] embeddings: sqlite-vec is not loaded, semantic search off (FTS only)']);
  });
});
