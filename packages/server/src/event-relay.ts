import { type ServerEvent, ServerEventSchema } from '@awm/shared';
import type Database from 'better-sqlite3';
import { EventBus } from './events.js';
import { logger } from './log.js';

/** `AWM_EVENT_RELAY=off` disables the cross-process event outbox and relay; anything else keeps it on. */
export function eventRelayEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.AWM_EVENT_RELAY ?? '').trim().toLowerCase() !== 'off';
}

type Insert = Database.Statement<[string | null, string, string, string]>;
const statements = new WeakMap<Database.Database, Insert>();

/** Inserts one outbox row (`server_events`) for `event`, tagged with the emitting process `origin`. */
export function insertServerEvent(
  sqlite: Database.Database,
  event: ServerEvent,
  origin: string,
  nowMs: number = Date.now(),
): void {
  let stmt = statements.get(sqlite);
  if (!stmt) {
    stmt = sqlite.prepare('INSERT INTO server_events (project_id, origin, payload, created_at) VALUES (?, ?, ?, ?)');
    statements.set(sqlite, stmt);
  }
  const projectId = (event as { projectId?: string | null }).projectId ?? null;
  stmt.run(projectId, origin, JSON.stringify(event), new Date(nowMs).toISOString());
}

/** Makes every `bus.emit` insert an outbox row; returns the detach function. */
export function attachOutbox(bus: EventBus, sqlite: Database.Database, origin: string): () => void {
  bus.setOutbox((event) => insertServerEvent(sqlite, event, origin));
  return () => bus.setOutbox(null);
}

/** Bus for a direct-DB CLI command: its emits reach other processes through the outbox when the relay is on. */
export function cliBus(sqlite: Database.Database, env: NodeJS.ProcessEnv = process.env): EventBus {
  const bus = new EventBus();
  if (eventRelayEnabled(env)) attachOutbox(bus, sqlite, `cli:${process.pid}`);
  return bus;
}

/** Deletes outbox rows older than `retentionMs`; returns the number of rows removed. */
export function pruneServerEvents(sqlite: Database.Database, retentionMs: number, nowMs: number = Date.now()): number {
  const cutoff = new Date(nowMs - retentionMs).toISOString();
  return sqlite.prepare('DELETE FROM server_events WHERE created_at < ?').run(cutoff).changes;
}

export interface EventRelayOptions {
  /** This process's outbox origin: its own rows are skipped (they were already delivered locally). */
  origin: string;
  /** Poll interval in ms (default 500). */
  pollMs?: number;
  /** True while this process holds the leader lease: only the leader prunes. */
  isLeader?: () => boolean;
  /** Least time between prunes in ms (default 60 s). */
  pruneEveryMs?: number;
  /** Outbox rows older than this are pruned (default 5 min). */
  retentionMs?: number;
  /** Clock (tests). */
  now?: () => number;
}

export interface EventRelay {
  stop(): void;
  /** One tick: relays new rows from other origins; returns how many were relayed. Never throws. */
  poll(): number;
}

const RELAY_BATCH = 500;

interface OutboxRow {
  seq: number;
  origin: string;
  payload: string;
}

/**
 * Polls `server_events` for rows written by other processes (another `awm serve` colour, a direct-DB CLI) and
 * hands them to `bus.relay`, so relayed listeners (WebSocket hub, caches) see them; relayed events never reach
 * the outbox again. Starts at the current max seq (no history replay). `PRAGMA data_version` changes only on
 * commits by other connections, so an unchanged value skips the query. Errors are logged, never thrown.
 */
export function startEventRelay(bus: EventBus, sqlite: Database.Database, opts: EventRelayOptions): EventRelay {
  const log = logger('server');
  const pollMs = opts.pollMs ?? 500;
  const pruneEveryMs = opts.pruneEveryMs ?? 60_000;
  const retentionMs = opts.retentionMs ?? 5 * 60_000;
  const now = opts.now ?? Date.now;
  let lastSeen = 0;
  let lastVersion: number | undefined;
  let lastPrune = Number.NEGATIVE_INFINITY;
  let select: Database.Statement<[number, number], OutboxRow> | undefined;
  try {
    lastSeen = (sqlite.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM server_events').get() as { m: number }).m;
  } catch (err) {
    log.error('event relay: reading the outbox head failed', { err });
  }

  const relayNew = (): number => {
    select ??= sqlite.prepare<[number, number], OutboxRow>(
      'SELECT seq, origin, payload FROM server_events WHERE seq > ? ORDER BY seq LIMIT ?',
    );
    let relayed = 0;
    for (;;) {
      const rows = select.all(lastSeen, RELAY_BATCH);
      for (const row of rows) {
        lastSeen = row.seq;
        if (row.origin === opts.origin) continue;
        let parsed: ReturnType<typeof ServerEventSchema.safeParse>;
        try {
          parsed = ServerEventSchema.safeParse(JSON.parse(row.payload));
        } catch (err) {
          log.warn('event relay: skipping an unreadable outbox row', { seq: row.seq, err });
          continue;
        }
        if (!parsed.success) {
          log.warn('event relay: skipping an invalid outbox row', { seq: row.seq });
          continue;
        }
        bus.relay(parsed.data);
        relayed++;
      }
      if (rows.length < RELAY_BATCH) return relayed;
    }
  };

  const poll = (): number => {
    let relayed = 0;
    try {
      const version = sqlite.pragma('data_version', { simple: true }) as number;
      if (version !== lastVersion) {
        lastVersion = version;
        relayed = relayNew();
      }
    } catch (err) {
      log.error('event relay poll failed', { err });
    }
    try {
      const t = now();
      if (opts.isLeader?.() && t - lastPrune >= pruneEveryMs) {
        lastPrune = t;
        pruneServerEvents(sqlite, retentionMs, t);
      }
    } catch (err) {
      log.error('event relay prune failed', { err });
    }
    return relayed;
  };

  const timer = setInterval(poll, pollMs);
  timer.unref?.();
  return {
    stop() {
      clearInterval(timer);
    },
    poll,
  };
}
