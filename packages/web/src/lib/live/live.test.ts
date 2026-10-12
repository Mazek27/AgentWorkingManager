import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AWM_WS_PROTOCOL, WS_HEARTBEAT_MS } from '@awm/shared';
import type { ServerEvent, WsServerMessage } from '@awm/shared';
import {
  MAX_FAILED_UPGRADES,
  chooseTransport,
  createLiveConnection,
  readTransportOverride,
  resetSessionFallback,
  subscriptionFor,
} from './connection';
import { createSseTransport } from './sse';
import { createBackoff } from './transport';
import type { LiveStatus, LiveTransport, TransportHandlers } from './transport';
import { WS_SILENCE_MS, createWsTransport, wsUrlFor } from './ws';
import type { WebSocketLike } from './ws';

class FakeSocket implements WebSocketLike {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: unknown[] = [];
  closedWith: number | undefined | null = null;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number) {
    this.closedWith = code;
    this.readyState = 3;
  }
  // test drivers
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(msg: WsServerMessage | string) {
    this.onmessage?.({ data: typeof msg === 'string' ? msg : JSON.stringify(msg) });
  }
  serverClose(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  hello(instanceId: string, seq: number) {
    this.receive({ type: 'hello', v: 1, instanceId, seq, serverVersion: '1.0.0' });
  }
}

const last = () => FakeSocket.instances[FakeSocket.instances.length - 1]!;

const event = (taskId: string): ServerEvent => ({ type: 'task.changed', projectId: 'p1', taskId }) as ServerEvent;

function recorder() {
  const events: ServerEvent[] = [];
  const statuses: LiveStatus[] = [];
  let resyncs = 0;
  const handlers: TransportHandlers = {
    onEvent: (e) => void events.push(e),
    onStatus: (s) => void statuses.push(s),
    onResync: () => void resyncs++,
  };
  return { handlers, events, statuses, resyncs: () => resyncs };
}

function wsTransport(handlers: TransportHandlers, extra: Partial<Parameters<typeof createWsTransport>[1]> = {}) {
  const unauthorized = vi.fn();
  const failed = vi.fn();
  const t = createWsTransport(handlers, {
    url: 'ws://localhost/api/ws',
    WebSocketImpl: FakeSocket,
    random: () => 0.5,
    onUnauthorized: unauthorized,
    onUpgradeFailed: failed,
    ...extra,
  });
  return { t, unauthorized, failed };
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  resetSessionFallback();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('helpers', () => {
  it('backoff doubles from 1 s to 30 s with +-20 % jitter and resets', () => {
    const b = createBackoff(() => 0.5);
    expect([b.next(), b.next(), b.next(), b.next(), b.next(), b.next(), b.next()]).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000, 30000,
    ]);
    b.reset();
    expect(b.next()).toBe(1000);
    expect(createBackoff(() => 0).next()).toBe(800);
    expect(createBackoff(() => 1).next()).toBe(1200);
  });

  it('wsUrlFor follows the page protocol and host', () => {
    expect(wsUrlFor({ protocol: 'http:', host: 'localhost:4000' })).toBe('ws://localhost:4000/api/ws');
    expect(wsUrlFor({ protocol: 'https:', host: 'awm.example' })).toBe('wss://awm.example/api/ws');
  });

  it('chooseTransport: feature, session fallback, override', () => {
    const base = { override: null, wsFeature: true, wsFailed: false, hasWebSocket: true };
    expect(chooseTransport(base)).toBe('ws');
    expect(chooseTransport({ ...base, wsFeature: false })).toBe('sse');
    expect(chooseTransport({ ...base, wsFailed: true })).toBe('sse');
    expect(chooseTransport({ ...base, hasWebSocket: false })).toBe('sse');
    expect(chooseTransport({ ...base, override: 'sse' })).toBe('sse');
    expect(chooseTransport({ ...base, wsFeature: false, wsFailed: true, override: 'ws' })).toBe('ws');
  });

  it('readTransportOverride accepts ws / sse only and survives a throwing storage', () => {
    const storage = (v: string | null) => ({ getItem: () => v });
    expect(readTransportOverride(storage('ws'))).toBe('ws');
    expect(readTransportOverride(storage('sse'))).toBe('sse');
    expect(readTransportOverride(storage('auto'))).toBeNull();
    expect(readTransportOverride(storage(null))).toBeNull();
    expect(readTransportOverride(null)).toBeNull();
    expect(
      readTransportOverride({
        getItem: () => {
          throw new Error('SecurityError');
        },
      }),
    ).toBeNull();
  });

  it('subscriptionFor: a project page subscribes to its project, other pages to all', () => {
    expect(subscriptionFor('p1')).toEqual(['p1']);
    expect(subscriptionFor(null)).toBe('*');
  });
});

describe('createWsTransport', () => {
  it('offers awm.v1, subscribes on open with hints, goes open on hello and feeds events', () => {
    const r = recorder();
    const { t } = wsTransport(r.handlers);
    t.setSubscription(['p1']);
    t.connect();
    const ws = last();
    expect(ws.protocols).toEqual([AWM_WS_PROTOCOL]);
    expect(r.statuses).toEqual(['connecting']);
    ws.open();
    expect(ws.sent).toEqual([{ type: 'subscribe', projects: ['p1'], hints: true }]);
    ws.hello('i1', 5);
    expect(r.statuses).toEqual(['connecting', 'open']);
    ws.receive({ type: 'event', seq: 6, event: event('t1') });
    ws.receive('not json');
    ws.receive(JSON.stringify({ type: 'event', seq: 7, event: { type: 'bogus' } }));
    expect(r.events).toEqual([event('t1')]);
    expect(r.resyncs()).toBe(0);
  });

  it('reconnects with resume {instanceId, seq} before subscribe; same instance = no resync', () => {
    const r = recorder();
    const { t } = wsTransport(r.handlers);
    t.connect();
    const first = last();
    first.open();
    first.hello('i1', 5);
    first.receive({ type: 'event', seq: 6, event: event('t1') });
    first.serverClose(1006);
    expect(r.statuses.at(-1)).toBe('closed');
    vi.advanceTimersByTime(1000);
    const second = last();
    expect(second).not.toBe(first);
    second.open();
    expect(second.sent).toEqual([
      { type: 'resume', instanceId: 'i1', seq: 6 },
      { type: 'subscribe', projects: '*', hints: true },
    ]);
    second.hello('i1', 9);
    second.receive({ type: 'event', seq: 7, event: event('t2') });
    expect(r.resyncs()).toBe(0);
    expect(r.events).toEqual([event('t1'), event('t2')]);
  });

  it('a resync message invalidates once and moves the cursor to the hello seq', () => {
    const r = recorder();
    const { t } = wsTransport(r.handlers);
    t.connect();
    last().open();
    last().hello('i1', 5);
    last().serverClose(1006);
    vi.advanceTimersByTime(1000);
    last().open();
    last().hello('i1', 2000);
    last().receive({ type: 'resync', reason: 'seq_out_of_buffer' });
    expect(r.resyncs()).toBe(1);
    last().serverClose(1006);
    vi.advanceTimersByTime(1000);
    last().open();
    expect(last().sent[0]).toEqual({ type: 'resume', instanceId: 'i1', seq: 2000 });
  });

  it('a hello from another instance after resume resyncs once (the server resync is deduped)', () => {
    const r = recorder();
    const { t } = wsTransport(r.handlers);
    t.connect();
    last().open();
    last().hello('blue', 50);
    last().serverClose(1012);
    // 1012 after a hello: reconnect at once.
    vi.advanceTimersByTime(0);
    expect(FakeSocket.instances).toHaveLength(2);
    last().open();
    last().hello('green', 3);
    last().receive({ type: 'resync', reason: 'instance_changed' });
    expect(r.resyncs()).toBe(1);
    last().serverClose(1001);
    vi.advanceTimersByTime(0);
    last().open();
    expect(last().sent[0]).toEqual({ type: 'resume', instanceId: 'green', seq: 3 });
  });

  it('pings every heartbeat and reconnects after 60 s of silence', () => {
    const r = recorder();
    const { t } = wsTransport(r.handlers);
    t.connect();
    const ws = last();
    ws.open();
    ws.hello('i1', 0);
    vi.advanceTimersByTime(WS_HEARTBEAT_MS);
    expect(ws.sent.at(-1)).toEqual({ type: 'ping' });
    ws.receive({ type: 'pong' });
    vi.advanceTimersByTime(WS_SILENCE_MS - 1);
    expect(ws.closedWith).toBeNull();
    vi.advanceTimersByTime(1);
    expect(ws.closedWith).not.toBeNull();
    expect(r.statuses.at(-1)).toBe('closed');
    vi.advanceTimersByTime(1000);
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('backs off 1 s, 2 s, 4 s between failed attempts and reports failed upgrades', () => {
    const r = recorder();
    const { t, failed } = wsTransport(r.handlers);
    t.connect();
    last().serverClose(1006);
    expect(failed).toHaveBeenLastCalledWith(1);
    vi.advanceTimersByTime(999);
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);
    last().serverClose(1006);
    expect(failed).toHaveBeenLastCalledWith(2);
    vi.advanceTimersByTime(1999);
    expect(FakeSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(3);
    // A hello resets the count.
    last().open();
    last().hello('i1', 0);
    last().serverClose(1006);
    vi.advanceTimersByTime(1000);
    last().serverClose(1006);
    expect(failed).toHaveBeenLastCalledWith(1);
  });

  it('4401 dispatches unauthorized and stops until retryNow', () => {
    const r = recorder();
    const { t, unauthorized, failed } = wsTransport(r.handlers);
    t.connect();
    last().open();
    last().serverClose(4401);
    expect(unauthorized).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(1);
    t.retryNow();
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('re-sends subscribe when the project changes, not when it is the same', () => {
    const r = recorder();
    const { t } = wsTransport(r.handlers);
    t.connect();
    const ws = last();
    ws.open();
    ws.hello('i1', 0);
    t.setSubscription('*');
    t.setSubscription(['p2']);
    t.setSubscription(['p2']);
    t.setSubscription('*');
    expect(ws.sent).toEqual([
      { type: 'subscribe', projects: '*', hints: true },
      { type: 'subscribe', projects: ['p2'], hints: true },
      { type: 'subscribe', projects: '*', hints: true },
    ]);
  });

  it('close() stops reconnecting', () => {
    const r = recorder();
    const { t } = wsTransport(r.handlers);
    t.connect();
    const ws = last();
    t.close();
    expect(ws.closedWith).toBe(1000);
    ws.serverClose(1000);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });
});

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  listeners: ((msg: { data: string }) => void)[] = [];
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(_type: string, fn: (msg: { data: string }) => void) {
    this.listeners.push(fn);
  }
  close() {
    this.closed = true;
  }
}

describe('createSseTransport', () => {
  it('feeds change events and resyncs after a reconnect', () => {
    FakeEventSource.instances = [];
    const r = recorder();
    const t = createSseTransport(r.handlers, {
      EventSourceImpl: FakeEventSource as unknown as new (url: string) => EventSource,
      random: () => 0.5,
    });
    t.connect();
    const es = FakeEventSource.instances[0]!;
    expect(es.url).toBe('/api/events');
    es.onopen?.();
    es.listeners.forEach((fn) => fn({ data: JSON.stringify(event('t1')) }));
    expect(r.events).toEqual([event('t1')]);
    es.onerror?.();
    expect(es.closed).toBe(true);
    vi.advanceTimersByTime(1000);
    FakeEventSource.instances[1]!.onopen?.();
    expect(r.resyncs()).toBe(1);
    expect(r.statuses).toEqual(['connecting', 'open', 'closed', 'connecting', 'open']);
    t.close();
  });
});

describe('createLiveConnection', () => {
  function stubTransport(kind: 'ws' | 'sse') {
    const t: LiveTransport & { subs: unknown[]; connected: boolean; closed: boolean } = {
      kind,
      subs: [],
      connected: false,
      closed: false,
      connect() {
        this.connected = true;
      },
      close() {
        this.closed = true;
      },
      setSubscription(p) {
        this.subs.push(p);
      },
      retryNow() {},
    };
    return t;
  }

  function setup(features: Promise<{ ws: boolean } | null>, override: 'ws' | 'sse' | null = null) {
    const r = recorder();
    const created: ReturnType<typeof stubTransport>[] = [];
    let upgradeFailed: (n: number) => void = () => {};
    const conn = createLiveConnection({
      handlers: r.handlers,
      loadFeatures: () => features,
      createWs: (_h, hooks) => {
        upgradeFailed = hooks.onUpgradeFailed;
        const t = stubTransport('ws');
        created.push(t);
        return t;
      },
      createSse: () => {
        const t = stubTransport('sse');
        created.push(t);
        return t;
      },
      readOverride: () => override,
      hasWebSocket: true,
    });
    return { conn, created, fail: (n: number) => upgradeFailed(n) };
  }

  it('uses WS when meta.features.ws, with the current subscription', async () => {
    const { conn, created } = setup(Promise.resolve({ ws: true }));
    conn.setSubscription(['p1']);
    await conn.start();
    expect(created.map((t) => t.kind)).toEqual(['ws']);
    expect(created[0]!.connected).toBe(true);
    expect(created[0]!.subs).toEqual([['p1']]);
    conn.setSubscription('*');
    expect(created[0]!.subs).toEqual([['p1'], '*']);
    expect(conn.transport).toBe('ws');
  });

  it('uses SSE on an older server or when meta fails', async () => {
    expect((await run(Promise.resolve(null))).map((t) => t.kind)).toEqual(['sse']);
    expect((await run(Promise.reject(new Error('401')))).map((t) => t.kind)).toEqual(['sse']);
    async function run(p: Promise<{ ws: boolean } | null>) {
      const { conn, created } = setup(p);
      await conn.start();
      return created;
    }
  });

  it(`falls back to SSE for the session after ${MAX_FAILED_UPGRADES} failed upgrades`, async () => {
    const { conn, created, fail } = setup(Promise.resolve({ ws: true }));
    conn.setSubscription(['p1']);
    await conn.start();
    fail(1);
    fail(2);
    expect(created).toHaveLength(1);
    fail(3);
    expect(created.map((t) => t.kind)).toEqual(['ws', 'sse']);
    expect(created[0]!.closed).toBe(true);
    expect(created[1]!.connected).toBe(true);
    // A later connection in the same page session goes straight to SSE.
    const again = setup(Promise.resolve({ ws: true }));
    await again.conn.start();
    expect(again.created.map((t) => t.kind)).toEqual(['sse']);
  });

  it('the override forces a transport (and a forced WS never falls back)', async () => {
    const sse = setup(Promise.resolve({ ws: true }), 'sse');
    await sse.conn.start();
    expect(sse.created.map((t) => t.kind)).toEqual(['sse']);
    const ws = setup(Promise.resolve(null), 'ws');
    await ws.conn.start();
    ws.fail(5);
    expect(ws.created.map((t) => t.kind)).toEqual(['ws']);
  });

  it('close() before meta answered creates nothing', async () => {
    const { conn, created } = setup(Promise.resolve({ ws: true }));
    const started = conn.start();
    conn.close();
    await started;
    expect(created).toHaveLength(0);
  });
});
