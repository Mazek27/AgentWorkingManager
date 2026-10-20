import type { ServerEvent } from '@awm/shared';
import type Database from 'better-sqlite3';
import { EventBus } from './events.js';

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
