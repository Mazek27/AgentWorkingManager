import type { ServerEvent, WsServerMessage } from '@awm/shared';
import { AWM_WS_PROTOCOL, WS_HEARTBEAT_MS } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLiveConnection, subscriptionFor } from './connection';
import type { LiveStatus, LiveTransport, TransportHandlers } from './transport';
import { createBackoff } from './transport';
import type { WebSocketLike } from './ws';
import { createWsTransport, WS_SILENCE_MS, wsUrlFor } from './ws';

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
  const t = createWsTransport(handlers, {
    url: 'ws://localhost/api/ws',
    WebSocketImpl: FakeSocket,
    random: () => 0.5,
    onUnauthorized: unauthorized,
    ...extra,
  });
  return { t, unauthorized };
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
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

  it('onHello receives every hello with its features', () => {
    const r = recorder();
    const onHello = vi.fn();
    const { t } = wsTransport(r.handlers, { onHello });
    t.connect();
    const ws = last();
    ws.open();
    ws.receive({ type: 'hello', v: 1, instanceId: 'i1', seq: 0, serverVersion: '1.0.0', features: { reads: true } });
    expect(onHello).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'hello', features: { reads: true } }));
    ws.hello('i1', 0);
    expect(onHello).toHaveBeenCalledTimes(2);
    expect(onHello.mock.calls[1]![0].features).toBeUndefined();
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

  it('the resync after a hello from another instance can already read over the new socket', () => {
    const r = recorder();
    let handle: ReturnType<ReturnType<typeof createWsTransport>['request']> | undefined;
    const { t } = wsTransport({ ...r.handlers, onResync: () => void (handle = t.request('/api/projects')) });
    t.connect();
    last().open();
    last().hello('blue', 50);
    last().serverClose(1012);
    vi.advanceTimersByTime(0);
    last().open();
    last().hello('green', 3);
    expect(handle).not.toBeNull();
    expect(last().sent).toContainEqual(expect.objectContaining({ type: 'req', method: 'GET', path: '/api/projects' }));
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

  it('backs off 1 s, 2 s, 4 s between failed attempts', () => {
    const r = recorder();
    const { t } = wsTransport(r.handlers);
    t.connect();
    last().serverClose(1006);
    vi.advanceTimersByTime(999);
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);
    last().serverClose(1006);
    vi.advanceTimersByTime(1999);
    expect(FakeSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(3);
    // A hello resets the backoff.
    last().open();
    last().hello('i1', 0);
    last().serverClose(1006);
    vi.advanceTimersByTime(1000);
    last().serverClose(1006);
    expect(FakeSocket.instances).toHaveLength(4);
  });

  it('4401 dispatches unauthorized and stops until retryNow', () => {
    const r = recorder();
    const { t, unauthorized } = wsTransport(r.handlers);
    t.connect();
    last().open();
    last().serverClose(4401);
    expect(unauthorized).toHaveBeenCalledTimes(1);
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

  it('reconnect() while open closes with 1000, fails pending reads and reopens at once with resume', async () => {
    const r = recorder();
    const { t, unauthorized } = wsTransport(r.handlers);
    t.connect();
    const old = last();
    old.open();
    old.hello('i1', 0);
    old.receive({ type: 'event', seq: 5, event: event('t1') });
    const read = t.request('/api/x')!;
    const failed = expect(read.response).rejects.toThrow('WebSocket closed');
    t.reconnect();
    await failed;
    expect(old.closedWith).toBe(1000);
    expect(FakeSocket.instances).toHaveLength(2);
    const next = last();
    next.open();
    expect(next.sent[0]).toEqual({ type: 'resume', instanceId: 'i1', seq: 5 });
    expect(unauthorized).not.toHaveBeenCalled();
    // no read over the new socket before its hello
    expect(t.request('/api/x')).toBeNull();
    // the old socket's late close event does not schedule anything
    old.serverClose(1000);
    vi.advanceTimersByTime(30_000);
    expect(FakeSocket.instances).toHaveLength(2);
    next.hello('i1', 5);
    expect(t.request('/api/x')).not.toBeNull();
  });

  it('reconnect() replaces a connecting socket and skips a pending backoff', () => {
    const r = recorder();
    const { t } = wsTransport(r.handlers);
    t.connect();
    t.reconnect();
    expect(FakeSocket.instances).toHaveLength(2);
    last().serverClose(1006);
    t.reconnect();
    expect(FakeSocket.instances).toHaveLength(3);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(3);
  });

  it('reconnect() works after a 4401 stop', () => {
    const r = recorder();
    const { t } = wsTransport(r.handlers);
    t.connect();
    last().open();
    last().serverClose(4401);
    t.reconnect();
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('reconnect() is a no-op before connect() and after close()', () => {
    const r = recorder();
    const { t } = wsTransport(r.handlers);
    t.reconnect();
    expect(FakeSocket.instances).toHaveLength(0);
    t.connect();
    t.close();
    t.reconnect();
    expect(FakeSocket.instances).toHaveLength(1);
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

describe('createLiveConnection', () => {
  function stubTransport() {
    const t: LiveTransport & {
      subs: unknown[];
      connected: boolean;
      closed: boolean;
      retries: number;
      reconnects: number;
    } = {
      kind: 'ws',
      subs: [],
      connected: false,
      closed: false,
      retries: 0,
      reconnects: 0,
      connect() {
        this.connected = true;
      },
      close() {
        this.closed = true;
      },
      setSubscription(p) {
        this.subs.push(p);
      },
      retryNow() {
        this.retries++;
      },
      reconnect() {
        this.reconnects++;
      },
    };
    return t;
  }

  function setup() {
    const r = recorder();
    const created: ReturnType<typeof stubTransport>[] = [];
    const conn = createLiveConnection({
      handlers: r.handlers,
      createWs: () => {
        const t = stubTransport();
        created.push(t);
        return t;
      },
    });
    return { conn, created, r };
  }

  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeSocket);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('always uses the WebSocket, with the current subscription', async () => {
    const { conn, created } = setup();
    conn.setSubscription(['p1']);
    await conn.start();
    expect(created).toHaveLength(1);
    expect(created[0]!.connected).toBe(true);
    expect(created[0]!.subs).toEqual([['p1']]);
    conn.setSubscription('*');
    expect(created[0]!.subs).toEqual([['p1'], '*']);
    expect(conn.transport).toBe('ws');
    conn.retryNow();
    expect(created[0]!.retries).toBe(1);
    conn.reconnect();
    expect(created[0]!.reconnects).toBe(1);
  });

  it('reports closed when the browser has no WebSocket', async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal('WebSocket', undefined);
    const { conn, created, r } = setup();
    await conn.start();
    expect(created).toHaveLength(0);
    expect(r.statuses).toEqual(['closed']);
  });

  it('close() before start creates nothing', async () => {
    const { conn, created } = setup();
    conn.close();
    await conn.start();
    expect(created).toHaveLength(0);
  });
});
