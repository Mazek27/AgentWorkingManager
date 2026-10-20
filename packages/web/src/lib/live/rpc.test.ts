import type { WsServerMessage } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiFetch } from '@/api/client';
import { UNAUTHORIZED_EVENT } from '@/lib/agents/auth';
import {
  MAX_READ_TIMEOUTS,
  readReadsOverride,
  resetWsReads,
  setReadChannel,
  setWsReadsFeature,
  WS_READ_TIMEOUT_MS,
  wsRead,
} from './rpc';
import type { TransportHandlers } from './transport';
import type { WebSocketLike } from './ws';
import { createWsTransport } from './ws';

class FakeSocket implements WebSocketLike {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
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
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(msg: WsServerMessage) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  serverClose(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  /** The `req` messages sent so far. */
  reqs() {
    return this.sent.filter((m) => m.type === 'req') as Array<{ id: string; path: string; method: string }>;
  }
}

const handlers: TransportHandlers = { onEvent: () => {}, onStatus: () => {}, onResync: () => {} };

/** A WS transport with an open socket that received `hello`, registered as the read channel. */
function connected() {
  const t = createWsTransport(handlers, {
    url: 'ws://localhost/api/ws',
    WebSocketImpl: FakeSocket,
    onUnauthorized: () => {},
    random: () => 0.5,
  });
  t.connect();
  const socket = FakeSocket.instances.at(-1)!;
  socket.open();
  socket.receive({ type: 'hello', v: 1, instanceId: 'i1', seq: 0, serverVersion: '1.0.0' });
  setReadChannel(t);
  setWsReadsFeature(true);
  return { t, socket };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  FakeSocket.instances = [];
  resetWsReads();
  fetchMock = vi.fn(async () => Response.json({ via: 'rest' }));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('localStorage', { getItem: () => null });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('wsRead', () => {
  it('correlates answers by id, in any order', async () => {
    const { socket, t } = connected();
    const a = wsRead('/api/projects', { online: true });
    const b = wsRead('/api/meta', { online: true });
    await flush();
    const [ra, rb] = socket.reqs();
    expect(ra).toMatchObject({ method: 'GET', path: '/api/projects' });
    expect(rb!.id).not.toBe(ra!.id);
    socket.receive({ type: 'res', id: rb!.id, status: 200, body: { name: 'awm' } });
    socket.receive({ type: 'res', id: ra!.id, status: 200, body: [1, 2] });
    expect((await a)?.body).toEqual([1, 2]);
    expect((await b)?.body).toEqual({ name: 'awm' });
    t.close();
  });

  it('returns null (REST) without the feature, without a socket, offline, or with the rest override', async () => {
    expect(await wsRead('/api/meta', { online: true })).toBeNull();
    setWsReadsFeature(true);
    expect(await wsRead('/api/meta', { online: true })).toBeNull(); // no channel
    const { socket } = connected();
    expect(await wsRead('/api/meta', { online: false })).toBeNull();
    expect(await wsRead('/api/meta', { online: true, override: 'rest' })).toBeNull();
    expect(socket.reqs()).toHaveLength(0);
    // the ws override skips the feature check
    setWsReadsFeature(false);
    const forced = wsRead('/api/meta', { online: true, override: 'ws' });
    socket.receive({ type: 'res', id: socket.reqs()[0]!.id, status: 200, body: 1 });
    expect((await forced)?.body).toBe(1);
  });

  it('times out to REST and stops using the socket after repeated timeouts', async () => {
    vi.useFakeTimers();
    const { socket } = connected();
    for (let i = 0; i < MAX_READ_TIMEOUTS; i++) {
      const p = wsRead('/api/meta', { online: true });
      await vi.advanceTimersByTimeAsync(WS_READ_TIMEOUT_MS);
      expect(await p).toBeNull();
    }
    expect(socket.reqs()).toHaveLength(MAX_READ_TIMEOUTS);
    expect(await wsRead('/api/meta', { online: true })).toBeNull();
    expect(socket.reqs()).toHaveLength(MAX_READ_TIMEOUTS);
  });

  it('falls back when the socket closes mid-read; refusals (406 / 501) fall back too', async () => {
    const { socket } = connected();
    const refused = wsRead('/api/x', { online: true });
    socket.receive({ type: 'res', id: socket.reqs()[0]!.id, status: 406, body: { error: 'use REST' } });
    expect(await refused).toBeNull();
    const pending = wsRead('/api/meta', { online: true });
    socket.serverClose(1006);
    expect(await pending).toBeNull();
    expect(await wsRead('/api/meta', { online: true })).toBeNull(); // no socket now
  });

  it('rejects with AbortError when the signal aborts', async () => {
    connected();
    const ctrl = new AbortController();
    const p = wsRead('/api/meta', { online: true, signal: ctrl.signal });
    ctrl.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('readReadsOverride reads awm.reads', () => {
    expect(readReadsOverride({ getItem: () => 'rest' })).toBe('rest');
    expect(readReadsOverride({ getItem: () => 'ws' })).toBe('ws');
    expect(readReadsOverride({ getItem: () => 'sse' })).toBeNull();
    expect(readReadsOverride(null)).toBeNull();
  });
});

describe('apiFetch over the WebSocket', () => {
  it('serves a GET from the socket and leaves writes on REST', async () => {
    const { socket } = connected();
    const read = apiFetch<{ name: string }>('/api/meta');
    await flush();
    socket.receive({ type: 'res', id: socket.reqs()[0]!.id, status: 200, body: { name: 'awm' } });
    expect(await read).toEqual({ name: 'awm' });
    expect(fetchMock).not.toHaveBeenCalled();
    await apiFetch('/api/tasks', { method: 'POST', body: '{}' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(socket.reqs()).toHaveLength(1);
  });

  it('a 401 answer throws ApiError and emits awm:unauthorized', async () => {
    const { socket } = connected();
    const onUnauthorized = vi.fn();
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    const read = apiFetch('/api/projects');
    await flush();
    socket.receive({ type: 'res', id: socket.reqs()[0]!.id, status: 401, body: { error: 'Unauthorized' } });
    await expect(read).rejects.toMatchObject({ status: 401, message: 'Unauthorized' });
    await expect(read).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('uses fetch while offline (the service worker cache answers it)', async () => {
    const { socket } = connected();
    vi.stubGlobal('navigator', { onLine: false });
    expect(await apiFetch('/api/meta')).toEqual({ via: 'rest' });
    expect(socket.reqs()).toHaveLength(0);
  });

  it('falls back to fetch after a timeout', async () => {
    vi.useFakeTimers();
    const { socket } = connected();
    const read = apiFetch('/api/meta');
    await vi.advanceTimersByTimeAsync(WS_READ_TIMEOUT_MS);
    expect(await read).toEqual({ via: 'rest' });
    expect(socket.reqs()).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
