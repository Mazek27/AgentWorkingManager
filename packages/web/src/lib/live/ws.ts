import { AWM_WS_PROTOCOL, WS_CLOSE_SERVICE_RESTART, WS_CLOSE_UNAUTHORIZED, WS_HEARTBEAT_MS, WsServerMessageSchema } from '@awm/shared';
import type { WsClientMessage, WsServerMessage } from '@awm/shared';
import { createBackoff } from './transport';
import type { LiveSubscription, LiveTransport, TransportHandlers } from './transport';

/** The part of the browser WebSocket the transport uses (a fake one in tests). */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}
export type WebSocketCtor = new (url: string, protocols: string[]) => WebSocketLike;

const WS_OPEN = 1;
/** The page is going away (also sent by a proxy restarting): reconnect at once like 1012. */
const WS_CLOSE_GOING_AWAY = 1001;
/** Reconnect when nothing (not even a `pong`) arrived for this long. */
export const WS_SILENCE_MS = 60_000;

export interface WsTransportOptions {
  /** Absolute `ws:` / `wss:` URL of `/api/ws`. */
  url: string;
  /** For tests; defaults to the global WebSocket. */
  WebSocketImpl?: WebSocketCtor;
  random?: () => number;
  heartbeatMs?: number;
  silenceMs?: number;
  /** Closed with 4401: the server wants a login. The transport stays stopped until `retryNow()`. */
  onUnauthorized(): void;
  /** A socket closed before its `hello` (`consecutive` counts them since the last `hello`; 4401 is not counted). */
  onUpgradeFailed?(consecutive: number): void;
}

/** A `res` answer (CONTRACT "Reads over WebSocket"). */
export type WsResponse = Extract<WsServerMessage, { type: 'res' }>;

/** One read in flight over the socket: `response` rejects when the socket goes away first; `cancel` forgets it. */
export interface WsReadHandle {
  response: Promise<WsResponse>;
  cancel(): void;
}

/** Sends GET reads over the live socket (`req` / `res`). */
export interface WsReadChannel {
  /** Null when no socket is open with its `hello` received (the caller uses REST). */
  request(path: string, headers?: Record<string, string>): WsReadHandle | null;
}

/** `ws(s)://<host>/api/ws` for the page's location (same origin). */
export function wsUrlFor(location: { protocol: string; host: string }): string {
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/api/ws`;
}

function sameSubscription(a: LiveSubscription, b: LiveSubscription): boolean {
  if (a === '*' || b === '*') return a === b;
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * The WebSocket feed (`GET /api/ws`, CONTRACT "WebSocket"): `resume` (when a previous socket saw a `hello`) and
 * `subscribe` on open, `seq` tracking, `resync` -> full refetch, app-level `ping` every 25 s with a 60 s silence
 * watchdog, backoff 1-30 s with jitter, immediate reconnect on 1012 / 1001, 4401 -> `onUnauthorized` and stop.
 */
export function createWsTransport(handlers: TransportHandlers, options: WsTransportOptions): LiveTransport & WsReadChannel {
  const heartbeatMs = options.heartbeatMs ?? WS_HEARTBEAT_MS;
  const silenceMs = options.silenceMs ?? WS_SILENCE_MS;
  const backoff = createBackoff(options.random);

  let socket: WebSocketLike | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let watchdog: ReturnType<typeof setTimeout> | null = null;
  let stopped = true;
  /** Stopped by 4401 until `retryNow()` (the `awm:authorized` event). */
  let unauthorized = false;
  let subscription: LiveSubscription = '*';
  let failedUpgrades = 0;
  let hasConnectedBefore = false;
  // Resume cursor: the last server instance and seq seen.
  let instanceId: string | null = null;
  let seq = 0;
  // Reads (`req` / `res`): the socket that received `hello`, and the requests waiting for their answer.
  let readySocket: WebSocketLike | null = null;
  let nextReqId = 0;
  const pending = new Map<string, { resolve(res: WsResponse): void; reject(err: Error): void }>();

  /** The socket went away: every read in flight fails (the caller retries over REST). */
  const failPending = () => {
    readySocket = null;
    if (pending.size === 0) return;
    const waiting = [...pending.values()];
    pending.clear();
    for (const p of waiting) p.reject(new Error('WebSocket closed'));
  };

  const send = (ws: WebSocketLike, msg: WsClientMessage) => {
    if (ws.readyState === WS_OPEN) ws.send(JSON.stringify(msg));
  };

  const stopTimers = () => {
    failPending();
    if (heartbeat) clearInterval(heartbeat);
    if (watchdog) clearTimeout(watchdog);
    heartbeat = null;
    watchdog = null;
  };

  const scheduleReconnect = (delay: number) => {
    if (stopped || unauthorized || reconnectTimer) return;
    handlers.onStatus('closed');
    reconnectTimer = setTimeout(open, delay);
  };

  /** Drops the current socket without waiting for its close event (a dead network may never deliver it). */
  const drop = (ws: WebSocketLike) => {
    if (socket !== ws) return;
    socket = null;
    stopTimers();
    try {
      ws.close();
    } catch {
      // already closed
    }
    scheduleReconnect(backoff.next());
  };

  const armWatchdog = (ws: WebSocketLike) => {
    if (watchdog) clearTimeout(watchdog);
    watchdog = setTimeout(() => drop(ws), silenceMs);
  };

  function open() {
    reconnectTimer = null;
    if (stopped || unauthorized || socket) return;
    handlers.onStatus('connecting');
    const Impl = options.WebSocketImpl ?? (WebSocket as unknown as WebSocketCtor);
    let ws: WebSocketLike;
    try {
      ws = new Impl(options.url, [AWM_WS_PROTOCOL]);
    } catch {
      failedUpgrades += 1;
      options.onUpgradeFailed?.(failedUpgrades);
      scheduleReconnect(backoff.next());
      return;
    }
    socket = ws;
    let gotHello = false;
    let resumed = false;
    let resynced = false;
    let helloSeq = 0;

    const resync = () => {
      if (resynced) return;
      resynced = true;
      handlers.onResync();
    };

    armWatchdog(ws);

    ws.onopen = () => {
      if (socket !== ws) return;
      // resume must come before the first subscribe; the server replays the missed events after subscribe.
      if (instanceId !== null) {
        send(ws, { type: 'resume', instanceId, seq });
        resumed = true;
      }
      send(ws, { type: 'subscribe', projects: subscription, hints: true });
      heartbeat = setInterval(() => send(ws, { type: 'ping' }), heartbeatMs);
    };

    ws.onmessage = (ev) => {
      if (socket !== ws) return;
      armWatchdog(ws);
      if (typeof ev.data !== 'string') return;
      let data: unknown;
      try {
        data = JSON.parse(ev.data);
      } catch {
        return;
      }
      const parsed = WsServerMessageSchema.safeParse(data);
      if (!parsed.success) return;
      const msg = parsed.data;
      switch (msg.type) {
        case 'hello': {
          gotHello = true;
          failedUpgrades = 0;
          backoff.reset();
          helloSeq = msg.seq;
          const sameInstance = resumed && msg.instanceId === instanceId;
          if (!sameInstance) {
            seq = msg.seq;
            // A new server process (the other blue/green colour) or a reconnect without a cursor: replay impossible.
            if (hasConnectedBefore) resync();
          }
          instanceId = msg.instanceId;
          hasConnectedBefore = true;
          readySocket = ws;
          handlers.onStatus('open');
          break;
        }
        case 'event':
          seq = msg.seq;
          handlers.onEvent(msg.event);
          break;
        case 'resync':
          // Sent before any event of this socket; the server moved our cursor to its current seq (the hello seq).
          seq = helloSeq;
          resync();
          break;
        case 'res': {
          const waiter = pending.get(msg.id);
          pending.delete(msg.id);
          waiter?.resolve(msg);
          break;
        }
        case 'pong':
        case 'error':
          break;
      }
    };

    ws.onerror = () => {
      // a close event follows
    };

    ws.onclose = (ev) => {
      if (socket !== ws) return;
      socket = null;
      stopTimers();
      if (stopped) return;
      if (ev.code === WS_CLOSE_UNAUTHORIZED) {
        unauthorized = true;
        handlers.onStatus('closed');
        options.onUnauthorized();
        return;
      }
      if (!gotHello) {
        failedUpgrades += 1;
        options.onUpgradeFailed?.(failedUpgrades);
        if (stopped) return;
      }
      const restart = gotHello && (ev.code === WS_CLOSE_SERVICE_RESTART || ev.code === WS_CLOSE_GOING_AWAY);
      if (restart) backoff.reset();
      scheduleReconnect(restart ? 0 : backoff.next());
    };
  }

  return {
    kind: 'ws',
    connect() {
      if (!stopped) return;
      stopped = false;
      open();
    },
    close() {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      stopTimers();
      const ws = socket;
      socket = null;
      try {
        ws?.close(1000);
      } catch {
        // already closed
      }
    },
    setSubscription(projects) {
      if (sameSubscription(subscription, projects)) return;
      subscription = projects;
      if (socket) send(socket, { type: 'subscribe', projects, hints: true });
    },
    request(path, headers) {
      const ws = readySocket;
      if (stopped || !ws || ws !== socket || ws.readyState !== WS_OPEN) return null;
      const id = `r${++nextReqId}`;
      const response = new Promise<WsResponse>((resolve, reject) => pending.set(id, { resolve, reject }));
      // An unawaited rejection (cancelled read whose socket closed later) must not surface as unhandled.
      response.catch(() => {});
      send(ws, { type: 'req', id, method: 'GET', path, ...(headers ? { headers } : {}) });
      return { response, cancel: () => void pending.delete(id) };
    },
    reconnect() {
      if (stopped) return;
      unauthorized = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      stopTimers();
      const ws = socket;
      socket = null;
      try {
        ws?.close(1000);
      } catch {
        // already closed
      }
      backoff.reset();
      // The resume cursor (instanceId / seq) is kept: the new socket sends `resume` and loses no event.
      open();
    },
    retryNow() {
      if (stopped || socket) return;
      unauthorized = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      backoff.reset();
      open();
    },
  };
}
