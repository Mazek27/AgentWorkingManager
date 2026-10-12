import type { NodeWebSocket } from '@hono/node-ws';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { nanoid } from 'nanoid';
import type { WebSocket } from 'ws';
import {
  AWM_WS_PROTOCOL,
  AWM_WS_VERSION,
  type ServerEvent,
  WS_CLOSE_PROTOCOL_ERROR,
  WS_CLOSE_TOO_MANY,
  WS_CLOSE_UNAUTHORIZED,
  WS_HEARTBEAT_MS,
  WS_RESUME_BUFFER_MAX,
  WS_RESUME_BUFFER_MS,
  type WsClientMessage,
  WsClientMessageSchema,
  type WsServerMessage,
} from '@awm/shared';
import { z } from 'zod';
import type { EventBus } from '../events.js';
import { currentUser } from '../services/request-user.js';
import { serverVersion } from '../util.js';
import { isUnauthorizedUpgrade } from './auth.js';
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
}

type Filter = { projects: '*' | Set<string>; hints: boolean };

interface Client {
  ws: WebSocket;
  key: string;
  /** null until the first `subscribe`: nothing is delivered before it. */
  filter: Filter | null;
  /** Last seq the client is known to have seen (hello seq, or a valid `resume` seq); replay starts after it. */
  cursor: number;
  missedPongs: number;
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

  constructor(
    private readonly bus: EventBus,
    opts: WsHubOptions = {},
  ) {
    this.heartbeatMs = opts.heartbeatMs ?? WS_HEARTBEAT_MS;
    this.maxSockets = opts.maxSocketsPerClient ?? DEFAULT_WS_MAX_SOCKETS;
    this.bufferMax = opts.bufferMax ?? WS_RESUME_BUFFER_MAX;
    this.bufferMs = opts.bufferMs ?? WS_RESUME_BUFFER_MS;
    this.now = opts.now ?? Date.now;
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

  /** Registers a just-opened socket (checks the cap, sends `hello`); returns the client or null when it was closed. */
  open(ws: WebSocket, key: string): Client | null {
    let count = 0;
    for (const c of this.clients) if (c.key === key) count++;
    if (count >= this.maxSockets) {
      ws.close(WS_CLOSE_TOO_MANY, 'Too many sockets');
      return null;
    }
    this.unsubscribe ??= this.bus.subscribe((event) => this.publish(event));
    const client: Client = { ws, key, filter: null, cursor: this.seq, missedPongs: 0 };
    this.clients.add(client);
    ws.on('pong', () => {
      client.missedPongs = 0;
    });
    this.startHeartbeat();
    send(ws, { type: 'hello', v: AWM_WS_VERSION, instanceId: this.instanceId, seq: this.seq, serverVersion: serverVersion() });
    return client;
  }

  close(client: Client): void {
    this.clients.delete(client);
    if (this.clients.size === 0) this.stopHeartbeat();
  }

  /** Handles one inbound frame; an invalid one gets an `error` message (the socket stays open). */
  message(client: Client, data: unknown): void {
    if (typeof data !== 'string') return send(client.ws, { type: 'error', code: 'invalid_message', message: 'Expected a JSON text frame' });
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return send(client.ws, { type: 'error', code: 'invalid_message', message: 'Invalid JSON' });
    }
    const parsed = WsClientMessageSchema.safeParse(raw);
    if (!parsed.success) return send(client.ws, { type: 'error', code: 'invalid_message', message: z.prettifyError(parsed.error) });
    this.handle(client, parsed.data);
  }

  private handle(client: Client, msg: WsClientMessage): void {
    switch (msg.type) {
      case 'ping':
        return send(client.ws, { type: 'pong' });
      case 'resume': {
        if (client.filter !== null) {
          return send(client.ws, { type: 'error', code: 'resume_after_subscribe', message: 'Send resume before the first subscribe' });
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
    for (const client of this.clients) {
      if (client.filter === null) continue;
      this.deliver(client, seq, event);
      client.cursor = seq;
    }
  }

  private deliver(client: Client, seq: number, event: ServerEvent): void {
    if (client.filter && passes(client.filter, event)) send(client.ws, { type: 'event', seq, event });
  }

  private startHeartbeat(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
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

/** Per-project filter: `agent.changed` / `project.changed` always pass; hinted `activity.added` passes with `hints`. */
export function passes(filter: Filter, event: ServerEvent): boolean {
  if (event.type === 'agent.changed' || event.type === 'project.changed') return true;
  if (filter.projects === '*' || filter.projects.has(event.projectId)) return true;
  return filter.hints && event.type === 'activity.added' && event.activity !== undefined;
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
export function wsRoutes(hub: WsHub, upgradeWebSocket: NodeWebSocket['upgradeWebSocket'], opts: { clientIp?: ClientIp } = {}) {
  const ipOf = opts.clientIp ?? defaultClientIp;
  const app = new Hono();
  app.get(
    '/',
    upgradeWebSocket((c: Context) => {
      const unauthorized = isUnauthorizedUpgrade(c);
      const user = currentUser();
      const key = user ? `user:${user.id}` : `ip:${ipOf(c)}`;
      let client: Client | null = null;
      return {
        onOpen(_evt, ctx) {
          const ws = ctx.raw!;
          if (unauthorized) return ws.close(WS_CLOSE_UNAUTHORIZED, 'Unauthorized');
          if (ws.protocol !== AWM_WS_PROTOCOL) return ws.close(WS_CLOSE_PROTOCOL_ERROR, `Subprotocol ${AWM_WS_PROTOCOL} required`);
          client = hub.open(ws, key);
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
