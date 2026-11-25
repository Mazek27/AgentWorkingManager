import {
  AWM_WS_PROTOCOL,
  AWM_WS_VERSION,
  BOARD_EVENT_PROJECT_ID,
  type ServerEvent,
  WS_ACCESS_TTL_MS,
  WS_CLOSE_PROTOCOL_ERROR,
  WS_CLOSE_TOO_MANY,
  WS_CLOSE_UNAUTHORIZED,
  WS_HEARTBEAT_MS,
  WS_MAX_FRAME_CHARS,
  WS_RESUME_BUFFER_MAX,
  WS_RESUME_BUFFER_MS,
  WS_RPC_MAX_INFLIGHT,
  WS_RPC_REQUEST_HEADERS,
  WS_RPC_RESPONSE_HEADERS,
  type WsClientMessage,
  WsClientMessageSchema,
  type WsServerMessage,
} from '@awm/shared';
import type { NodeWebSocket } from '@hono/node-ws';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { nanoid } from 'nanoid';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import type { EventBus } from '../events.js';
import { currentUser, type RequestUser } from '../services/request-user.js';
import { serverVersion } from '../util.js';
import { isAnonymousFallbackUpgrade, isUnauthorizedUpgrade, presentedCredential } from './auth.js';
import { type ClientIp, clientIp as defaultClientIp } from './limits.js';

/** Default max open sockets per user (or per IP for anonymous clients). */
export const DEFAULT_WS_MAX_SOCKETS = 8;

export interface WsHubOptions {
  /** Server ping-frame interval; a socket missing 2 pongs in a row is terminated (default WS_HEARTBEAT_MS). */
  heartbeatMs?: number;
  /** Max open sockets per user / IP (default DEFAULT_WS_MAX_SOCKETS); more -> close WS_CLOSE_TOO_MANY. */
  maxSocketsPerClient?: number;
  /** Resume ring buffer limits (default WS_RESUME_BUFFER_MAX / WS_RESUME_BUFFER_MS). */
  bufferMax?: number;
  bufferMs?: number;
  /** Clock for the buffer age (default Date.now); injectable for tests. */
  now?: () => number;
  /** Max `req` in flight per socket (default WS_RPC_MAX_INFLIGHT); more get `res` 429. */
  maxInflight?: number;
  /** Project ids a user may see (Project access); absent = everything is visible. */
  visibility?: (user: RequestUser | null) => '*' | Set<string>;
  /** How long a socket caches its visible set (default WS_ACCESS_TTL_MS); any `project.changed` clears it. */
  accessTtlMs?: number;
  /**
   * Re-identifies a socket's credential (the active user holding it, else null) for `recheckAuth`; should not write
   * (e.g. `users.identify`). Absent = open sockets are never re-checked.
   */
  authenticate?: (credential: string) => RequestUser | null;
}

/** Close reason of a socket whose user credential stopped working (deactivated user, re-issued token). */
export const WS_CREDENTIALS_REVOKED = 'Credentials revoked';

/**
 * Runs one read over the socket as an HTTP request through the app (every guard, the rate limiter, the auth guard and
 * the route handlers apply as for REST). Built per socket from the upgrade request's URL, credentials and peer.
 */
export type WsDispatch = (path: string, headers: Record<string, string>) => Promise<Response>;

type WsReq = Extract<WsClientMessage, { type: 'req' }>;
type WsRes = Extract<WsServerMessage, { type: 'res' }>;

/** Paths never served over `req`: the socket, the push settings (non-JSON or not a plain read) and the streamed full task export. */
const RPC_DENIED = /^\/api\/(ws|push)(\/|$)|^\/api\/projects\/[^/?]+\/export\/tasks(\?|$)/;

type Filter = { projects: '*' | Set<string>; hints: boolean };

interface Client {
  ws: WebSocket;
  key: string;
  /** null until the first `subscribe`: nothing is delivered before it. */
  filter: Filter | null;
  /** Last seq the client is known to have seen (hello seq, or a valid `resume` seq); replay starts after it. */
  cursor: number;
  missedPongs: number;
  /** Runs `req` reads; absent = reads over this socket are not offered (`res` 501). */
  dispatch: WsDispatch | undefined;
  /** `req` currently being answered. */
  inflight: number;
  /** The socket's user (null = anonymous / auth off). */
  user: RequestUser | null;
  /** The credential `user` was identified from at the upgrade (re-checked by `recheckAuth`); never sent or logged. */
  credential: string | undefined;
  /** The upgrade would also have passed anonymously: a revoked credential makes the socket anonymous instead of 4401. */
  anonymousFallback: boolean;
  /** Cached visible project ids. */
  access: { visible: '*' | Set<string>; at: number } | undefined;
}

/**
 * Registry of the open `/api/ws` sockets plus the per-process event log behind `resume`: every EventBus event gets a
 * monotonic `seq` (per `instanceId`) and goes into a ring buffer (WS_RESUME_BUFFER_MAX events / WS_RESUME_BUFFER_MS).
 * The bus is subscribed when the first socket opens (no socket ever = nothing to resume) and stays subscribed.
 * `closeAll` / `size` let the graceful shutdown close the sockets (WS3).
 */
export class WsHub {
  readonly instanceId = nanoid();
  private seq = 0;
  private readonly buffer: { seq: number; at: number; event: ServerEvent }[] = [];
  private readonly clients = new Set<Client>();
  private unsubscribe: (() => void) | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private readonly heartbeatMs: number;
  private readonly maxSockets: number;
  private readonly bufferMax: number;
  private readonly bufferMs: number;
  private readonly now: () => number;
  private readonly maxInflight: number;
  private readonly visibility: ((user: RequestUser | null) => '*' | Set<string>) | undefined;
  private readonly accessTtlMs: number;
  private readonly authenticate: ((credential: string) => RequestUser | null) | undefined;

  constructor(
    private readonly bus: EventBus,
    opts: WsHubOptions = {},
  ) {
    this.heartbeatMs = opts.heartbeatMs ?? WS_HEARTBEAT_MS;
    this.maxSockets = opts.maxSocketsPerClient ?? DEFAULT_WS_MAX_SOCKETS;
    this.bufferMax = opts.bufferMax ?? WS_RESUME_BUFFER_MAX;
    this.bufferMs = opts.bufferMs ?? WS_RESUME_BUFFER_MS;
    this.now = opts.now ?? Date.now;
    this.maxInflight = opts.maxInflight ?? WS_RPC_MAX_INFLIGHT;
    this.visibility = opts.visibility;
    this.accessTtlMs = opts.accessTtlMs ?? WS_ACCESS_TTL_MS;
    this.authenticate = opts.authenticate;
  }

  /** Open sockets. */
  get size(): number {
    return this.clients.size;
  }

  /** Latest assigned seq. */
  get currentSeq(): number {
    return this.seq;
  }

  /** Closes every open socket with `code` (e.g. WS_CLOSE_SERVICE_RESTART on drain). */
  closeAll(code: number, reason = ''): void {
    for (const client of [...this.clients]) client.ws.close(code, reason);
  }

  /** Stops the heartbeat and the bus subscription, terminating every socket. */
  dispose(): void {
    for (const client of [...this.clients]) client.ws.terminate();
    this.clients.clear();
    this.stopHeartbeat();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /**
   * Registers a just-opened socket (checks the cap, sends `hello`); returns the client or null when it was closed.
   * `auth.credential`: what `user` was identified from at the upgrade, re-checked by `recheckAuth`;
   * `auth.anonymousFallback`: the upgrade would also pass without it (see `isAnonymousFallbackUpgrade`).
   */
  open(
    ws: WebSocket,
    key: string,
    dispatch?: WsDispatch,
    user: RequestUser | null = null,
    auth: { credential?: string; anonymousFallback?: boolean } = {},
  ): Client | null {
    let count = 0;
    for (const c of this.clients) if (c.key === key) count++;
    if (count >= this.maxSockets) {
      ws.close(WS_CLOSE_TOO_MANY, 'Too many sockets');
      return null;
    }
    this.unsubscribe ??= this.bus.subscribe((event) => this.publish(event), { relayed: true });
    const client: Client = {
      ws,
      key,
      filter: null,
      cursor: this.seq,
      missedPongs: 0,
      dispatch,
      inflight: 0,
      user,
      credential: auth.credential,
      anonymousFallback: auth.anonymousFallback ?? false,
      access: undefined,
    };
    this.clients.add(client);
    ws.on('pong', () => {
      client.missedPongs = 0;
    });
    this.startHeartbeat();
    send(ws, {
      type: 'hello',
      v: AWM_WS_VERSION,
      instanceId: this.instanceId,
      seq: this.seq,
      serverVersion: serverVersion(),
      features: { reads: dispatch !== undefined },
    });
    return client;
  }

  /**
   * Re-identifies the credential of every socket that has a user (CONTRACT "WebSocket"): no longer an active user's,
   * or now another user's -> close WS_CLOSE_UNAUTHORIZED (4401) "Credentials revoked" (a socket whose upgrade would
   * also pass anonymously, `anonymousFallback`, instead becomes anonymous when the credential matches nobody, as REST
   * treats it); the same user with another name / role -> the socket's user is updated (and its cached visible
   * projects dropped). Anonymous sockets (no
   * user: loopback, auth off without a user token) are left alone. Runs on every heartbeat (catches changes made by
   * another process on the same DB) and from the users service's `onChange` (at once). One indexed read per socket.
   */
  recheckAuth(): void {
    if (!this.authenticate) return;
    for (const client of [...this.clients]) {
      const { user, credential } = client;
      if (user === null || credential === undefined) continue;
      let fresh: RequestUser | null;
      try {
        fresh = this.authenticate(credential);
      } catch {
        continue; // DB unavailable (e.g. shutting down): keep the socket, the next tick retries
      }
      if (fresh === null && client.anonymousFallback) {
        client.user = null;
        client.credential = undefined;
        client.access = undefined;
        continue;
      }
      if (fresh === null || fresh.id !== user.id) {
        this.close(client);
        client.ws.close(WS_CLOSE_UNAUTHORIZED, WS_CREDENTIALS_REVOKED);
        continue;
      }
      if (fresh.name !== user.name || fresh.role !== user.role) {
        client.user = { ...user, name: fresh.name, role: fresh.role };
        client.access = undefined;
      }
    }
  }

  close(client: Client): void {
    this.clients.delete(client);
    if (this.clients.size === 0) this.stopHeartbeat();
  }

  /** Handles one inbound frame; an invalid one gets an `error` message (the socket stays open). */
  message(client: Client, data: unknown): void {
    if (typeof data !== 'string')
      return send(client.ws, { type: 'error', code: 'invalid_message', message: 'Expected a JSON text frame' });
    if (data.length > WS_MAX_FRAME_CHARS) {
      return send(client.ws, {
        type: 'error',
        code: 'invalid_message',
        message: `Frame larger than ${WS_MAX_FRAME_CHARS} characters`,
      });
    }
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return send(client.ws, { type: 'error', code: 'invalid_message', message: 'Invalid JSON' });
    }
    const parsed = WsClientMessageSchema.safeParse(raw);
    if (!parsed.success)
      return send(client.ws, { type: 'error', code: 'invalid_message', message: z.prettifyError(parsed.error) });
    this.handle(client, parsed.data);
  }

  private handle(client: Client, msg: WsClientMessage): void {
    switch (msg.type) {
      case 'req':
        return void this.request(client, msg);
      case 'ping':
        return send(client.ws, { type: 'pong' });
      case 'resume': {
        if (client.filter !== null) {
          return send(client.ws, {
            type: 'error',
            code: 'resume_after_subscribe',
            message: 'Send resume before the first subscribe',
          });
        }
        if (msg.instanceId !== this.instanceId) return this.resync(client, 'instance_changed');
        if (!this.canReplayAfter(msg.seq)) return this.resync(client, 'seq_out_of_buffer');
        client.cursor = msg.seq;
        return;
      }
      case 'subscribe': {
        const first = client.filter === null;
        client.filter = { projects: msg.projects === '*' ? '*' : new Set(msg.projects), hints: msg.hints };
        if (!first) return;
        // Replay what happened since hello (or since the resumed seq) that the new filter lets through.
        if (!this.canReplayAfter(client.cursor)) return this.resync(client, 'seq_out_of_buffer');
        for (const entry of this.buffer) if (entry.seq > client.cursor) this.deliver(client, entry.seq, entry.event);
        client.cursor = this.seq;
        return;
      }
    }
  }

  /** Answers one `req` with `res` (CONTRACT "Reads over WebSocket"); never throws. */
  private async request(client: Client, msg: WsReq): Promise<void> {
    const reply = (status: number, body: unknown, headers?: Record<string, string>) =>
      send(client.ws, { type: 'res', id: msg.id, status, ...(headers ? { headers } : {}), body });
    if (msg.method.toUpperCase() !== 'GET')
      return reply(405, { error: 'Only GET is served over the WebSocket; use REST' });
    const path = rpcPath(msg.path);
    if (path === null) return reply(400, { error: 'Path must start with /api/' });
    if (RPC_DENIED.test(path)) return reply(406, { error: 'Not served over the WebSocket; use REST' });
    if (!client.dispatch) return reply(501, { error: 'Reads over the WebSocket are not available' });
    if (client.inflight >= this.maxInflight)
      return reply(429, { error: `More than ${this.maxInflight} requests in flight` });
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(msg.headers ?? {})) {
      const lower = name.toLowerCase();
      if ((WS_RPC_REQUEST_HEADERS as readonly string[]).includes(lower)) headers[lower] = value;
    }
    client.inflight++;
    try {
      const res = await client.dispatch(path, headers);
      const out = await toRes(res);
      reply(out.status, out.body, out.headers);
    } catch {
      reply(500, { error: 'Internal error' });
    } finally {
      client.inflight--;
    }
  }

  private resync(client: Client, reason: string): void {
    client.cursor = this.seq;
    send(client.ws, { type: 'resync', reason });
  }

  /** True when every event after `seq` is still in the buffer. */
  private canReplayAfter(seq: number): boolean {
    this.prune();
    if (seq > this.seq) return false;
    if (seq === this.seq) return true;
    const oldest = this.buffer[0];
    return oldest !== undefined && oldest.seq <= seq + 1;
  }

  private prune(): void {
    const minAt = this.now() - this.bufferMs;
    let drop = Math.max(0, this.buffer.length - this.bufferMax);
    while (drop < this.buffer.length && this.buffer[drop]!.at < minAt) drop++;
    if (drop > 0) this.buffer.splice(0, drop);
  }

  private publish(event: ServerEvent): void {
    const seq = ++this.seq;
    this.buffer.push({ seq, at: this.now(), event });
    this.prune();
    if (event.type === 'project.changed') for (const client of this.clients) client.access = undefined;
    for (const client of this.clients) {
      if (client.filter === null) continue;
      this.deliver(client, seq, event);
      client.cursor = seq;
    }
  }

  private deliver(client: Client, seq: number, event: ServerEvent): void {
    if (client.filter && passesClient(client.user, client.filter, event, this.visibleFor(client)))
      send(client.ws, { type: 'event', seq, event });
  }

  /** The project ids the client's user may see, cached for accessTtlMs. */
  private visibleFor(client: Client): '*' | Set<string> {
    if (!this.visibility) return '*';
    const at = this.now();
    if (!client.access || at - client.access.at >= this.accessTtlMs) {
      client.access = { visible: this.visibility(client.user), at };
    }
    return client.access.visible;
  }

  private startHeartbeat(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      this.recheckAuth();
      for (const client of this.clients) {
        if (client.missedPongs >= 2) {
          client.ws.terminate();
          continue;
        }
        client.missedPongs++;
        try {
          client.ws.ping();
        } catch {
          // closing socket; its close event removes it
        }
      }
    }, this.heartbeatMs);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }
}

/**
 * Per-project filter: `agent.changed` / `project.changed` always pass; every other event needs the project to be
 * visible to the socket's user, then the subscribe filter (hinted `activity.added` passes with `hints`).
 */
export function passes(filter: Filter, event: ServerEvent, visible: '*' | Set<string> = '*'): boolean {
  if (event.type === 'agent.changed' || event.type === 'project.changed') return true;
  if (visible !== '*' && !visible.has(event.projectId)) return false;
  if (filter.projects === '*' || filter.projects.has(event.projectId)) return true;
  return filter.hints && event.type === 'activity.added' && event.activity !== undefined;
}

/**
 * `passes` plus the per-user rule: `notification.changed` reaches only the sockets of its user,
 * whatever the project filter; anonymous sockets never get it (CONTRACT "Watchers and notifications"). `device.changed`
 * reaches only sockets of an admin or an anonymous one (the local owner / auth off), whatever the project filter.
 */
export function passesClient(
  user: Pick<RequestUser, 'id' | 'role'> | null,
  filter: Filter,
  event: ServerEvent,
  visible: '*' | Set<string> = '*',
): boolean {
  if (event.type === 'notification.changed') return event.userId !== undefined && user?.id === event.userId;
  // Board-wide (CONTRACT "Devices and forward-auth"): only sockets whose user may manage users, whatever the filter.
  if (event.type === 'device.changed' || event.type === 'settings.changed')
    return user === null || user.role === 'admin';
  // The all-projects tips report spans every project: only sockets that see them all, whatever the project filter.
  if (event.type === 'tips.changed' && event.projectId === BOARD_EVENT_PROJECT_ID) return visible === '*';
  return passes(filter, event, visible);
}

/** The normalised `/api/...` path (+ query) of a `req`, or null when it leaves `/api/` (also after `..` resolution). */
export function rpcPath(raw: string): string | null {
  if (!raw.startsWith('/api/') || raw.includes('#') || raw.includes('\\')) return null;
  let url: URL;
  try {
    url = new URL(raw, 'http://awm.invalid');
  } catch {
    return null;
  }
  if (url.origin !== 'http://awm.invalid' || !url.pathname.startsWith('/api/')) return null;
  return url.pathname + url.search;
}

/** An app response as a `res` (without id): JSON parsed, an empty body null, a non-JSON success refused with 406. */
async function toRes(res: Response): Promise<Omit<WsRes, 'type' | 'id'>> {
  const headers: Record<string, string> = {};
  for (const name of WS_RPC_RESPONSE_HEADERS) {
    const value = res.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  const withHeaders = Object.keys(headers).length > 0 ? { headers } : {};
  const isJson = (res.headers.get('content-type') ?? '').toLowerCase().includes('application/json');
  if (!isJson) {
    await res.body?.cancel();
    if (res.ok && res.status !== 204) return { status: 406, body: { error: 'Not a JSON response; use REST' } };
    return { status: res.status, ...withHeaders, body: null };
  }
  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      return { status: 502, body: { error: 'Invalid JSON from the handler' } };
    }
  }
  return { status: res.status, ...withHeaders, body };
}

function send(ws: WebSocket, msg: WsServerMessage): void {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify(msg));
}

/**
 * `handleProtocols` for the ws server: picks `awm.v1` when offered, else echoes the first offered protocol so the
 * handshake completes and the socket can be closed with WS_CLOSE_PROTOCOL_ERROR (a browser cannot see a failed
 * handshake's reason).
 */
export function selectProtocol(protocols: Set<string>): string | false {
  if (protocols.has(AWM_WS_PROTOCOL)) return AWM_WS_PROTOCOL;
  const [first] = protocols;
  return first ?? false;
}

/**
 * `GET /api/ws` (CONTRACT "WebSocket"). Runs behind the Host / Origin / auth guards of `/api/*` (the origin guard checks
 * WebSocket upgrades too); an unauthorized upgrade is accepted and closed with WS_CLOSE_UNAUTHORIZED, a missing / unknown
 * subprotocol with WS_CLOSE_PROTOCOL_ERROR.
 */
export function wsRoutes(
  hub: WsHub,
  upgradeWebSocket: NodeWebSocket['upgradeWebSocket'],
  opts: {
    clientIp?: ClientIp;
    /** The app's `fetch`: serves `req` reads (CONTRACT "Reads over WebSocket"); absent = `res` 501. */
    fetch?: (req: Request, env: unknown) => Response | Promise<Response>;
  } = {},
) {
  const ipOf = opts.clientIp ?? defaultClientIp;
  const appFetch = opts.fetch;
  const app = new Hono();
  app.get(
    '/',
    upgradeWebSocket((c: Context) => {
      const unauthorized = isUnauthorizedUpgrade(c);
      const user = currentUser();
      // The guard identified `user` from this credential; kept on the socket for `recheckAuth`.
      const auth = user ? { credential: presentedCredential(c), anonymousFallback: isAnonymousFallbackUpgrade(c) } : {};
      const key = user ? `user:${user.id}` : `ip:${ipOf(c)}`;
      let client: Client | null = null;
      const dispatch = appFetch ? createDispatch(c, appFetch) : undefined;
      return {
        onOpen(_evt, ctx) {
          const ws = ctx.raw!;
          if (unauthorized) return ws.close(WS_CLOSE_UNAUTHORIZED, 'Unauthorized');
          if (ws.protocol !== AWM_WS_PROTOCOL)
            return ws.close(WS_CLOSE_PROTOCOL_ERROR, `Subprotocol ${AWM_WS_PROTOCOL} required`);
          client = hub.open(ws, key, dispatch, user, auth);
        },
        onMessage(evt) {
          if (client) hub.message(client, evt.data);
        },
        onClose() {
          if (client) hub.close(client);
          client = null;
        },
      };
    }),
  );
  return app;
}

/** Upgrade-request headers every `req` carries: the identity (Host), the credentials (Authorization, Cookie), the Origin. */
// The proxy headers too: a read resolves the same client (trusted-proxy X-Forwarded-For) as the upgrade.
const FORWARDED_HEADERS = [
  'host',
  'authorization',
  'cookie',
  'origin',
  'user-agent',
  'x-forwarded-for',
  'x-forwarded-proto',
] as const;

/**
 * A WsDispatch for the socket of upgrade `c`: each read becomes `GET <origin><path>` with the upgrade's identity
 * headers, run through `appFetch` with the upgrade's `incoming` (so the peer address, i.e. the loopback check and the
 * rate-limit key, is the socket's).
 */
function createDispatch(
  c: Context,
  appFetch: (req: Request, env: unknown) => Response | Promise<Response>,
): WsDispatch {
  const origin = new URL(c.req.url).origin;
  const base: Record<string, string> = {};
  for (const name of FORWARDED_HEADERS) {
    const value = c.req.header(name);
    if (value !== undefined) base[name] = value;
  }
  const incoming = (c.env as { incoming?: unknown } | undefined)?.incoming;
  return async (path, headers) => {
    const req = new Request(origin + path, {
      method: 'GET',
      headers: { accept: 'application/json', ...headers, ...base },
    });
    return appFetch(req, incoming ? { incoming } : {});
  };
}
