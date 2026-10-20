import { hostname } from 'node:os';
import type Database from 'better-sqlite3';
import { nanoid } from 'nanoid';
import { logger } from './log.js';

/** Lease that gates the background loops (CONTRACT "Leader lease"). */
export const LEADER_LEASE_NAME = 'leader';
export const LEADER_LEASE_TTL_MS = 15_000;
export const LEADER_LEASE_RENEW_MS = 5_000;

/** Holder id unique per process: host (the container id under Docker) + pid + a random suffix. */
export function processHolderId(): string {
  return `${hostname()}:${process.pid}:${nanoid(8)}`;
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Takes `name` for `holder` until `nowMs + ttlMs` in one statement: inserts it when absent, renews it when `holder`
 * already has it, takes it over when it expired. Returns whether `holder` holds the lease now.
 */
export function acquireLease(
  sqlite: Database.Database,
  name: string,
  holder: string,
  ttlMs: number,
  nowMs = Date.now(),
): boolean {
  const result = sqlite
    .prepare(
      `INSERT INTO leases (name, holder, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
       WHERE leases.holder = excluded.holder OR leases.expires_at <= ?`,
    )
    .run(name, holder, iso(nowMs + ttlMs), iso(nowMs));
  return result.changes > 0;
}

/** Deletes `name` if `holder` has it (another process then acquires it on its next renew). Returns whether it did. */
export function releaseLease(sqlite: Database.Database, name: string, holder: string): boolean {
  return sqlite.prepare('DELETE FROM leases WHERE name = ? AND holder = ?').run(name, holder).changes > 0;
}

/**
 * Due time of a job that runs at most once per `everyMs` across every process sharing the DB, kept in a `leases` row
 * whose `expires_at` is the next due time (CONTRACT "Leader lease"). `seedDue` stores `nowMs + everyMs` when the row is
 * absent, and pulls a due time later than that in (the interval was shortened). A restart or a leader change therefore
 * keeps the stored due time instead of starting a new interval.
 */
export function seedDue(
  sqlite: Database.Database,
  name: string,
  holder: string,
  everyMs: number,
  nowMs = Date.now(),
): void {
  const next = iso(nowMs + everyMs);
  sqlite.prepare('INSERT OR IGNORE INTO leases (name, holder, expires_at) VALUES (?, ?, ?)').run(name, holder, next);
  sqlite.prepare('UPDATE leases SET expires_at = ? WHERE name = ? AND expires_at > ?').run(next, name, next);
}

/**
 * `seedDue`, then, when the due time has passed (`expires_at <= nowMs`), moves it to `nowMs + everyMs` for `holder` and
 * returns true. One IMMEDIATE transaction, so exactly one of several processes wins a due run.
 */
export function claimDue(
  sqlite: Database.Database,
  name: string,
  holder: string,
  everyMs: number,
  nowMs = Date.now(),
): boolean {
  return sqlite
    .transaction(() => {
      seedDue(sqlite, name, holder, everyMs, nowMs);
      return (
        sqlite
          .prepare('UPDATE leases SET holder = ?, expires_at = ? WHERE name = ? AND expires_at <= ?')
          .run(holder, iso(nowMs + everyMs), name, iso(nowMs)).changes > 0
      );
    })
    .immediate();
}

/**
 * Cron variant of `seedDue`: `nextIso` is the next run after "now" (ISO). Stores it when the row is absent and pulls a
 * stored later due time in (the schedule changed).
 */
export function seedDueAt(sqlite: Database.Database, name: string, holder: string, nextIso: string): void {
  sqlite.prepare('INSERT OR IGNORE INTO leases (name, holder, expires_at) VALUES (?, ?, ?)').run(name, holder, nextIso);
  sqlite.prepare('UPDATE leases SET expires_at = ? WHERE name = ? AND expires_at > ?').run(nextIso, name, nextIso);
}

/**
 * Cron variant of `claimDue`: `seedDueAt`, then, when the due time has passed, moves it to `nextIso` (the next run after
 * now, so a long downtime runs once) for `holder` and returns true. One IMMEDIATE transaction.
 */
export function claimDueAt(
  sqlite: Database.Database,
  name: string,
  holder: string,
  nextIso: string,
  nowMs = Date.now(),
): boolean {
  return sqlite
    .transaction(() => {
      seedDueAt(sqlite, name, holder, nextIso);
      return (
        sqlite
          .prepare('UPDATE leases SET holder = ?, expires_at = ? WHERE name = ? AND expires_at <= ?')
          .run(holder, nextIso, name, iso(nowMs)).changes > 0
      );
    })
    .immediate();
}

export interface LeaderLeaseOptions {
  /** Called when this process becomes the leader (also right away, from `startLeaderLease`). */
  onAcquire(): void;
  /** Called when this process stops being the leader (lost the lease, or `release()`). */
  onLose(): void;
  /** Lease name (default `leader`). */
  name?: string;
  /** Holder id (default `processHolderId()`). */
  holder?: string;
  /** Lease lifetime (default 15 s). */
  ttlMs?: number;
  /** Time between acquire / renew attempts (default 5 s). */
  renewMs?: number;
  /** Clock in ms (default `Date.now`); injectable for tests. */
  now?: () => number;
  /** Sink of a failed acquire / renew / release (default logger). */
  onError?: (err: unknown) => void;
}

export interface LeaderLease {
  readonly holder: string;
  isLeader(): boolean;
  /** One acquire / renew attempt now (tests). */
  tick(): void;
  /** Stops renewing, calls `onLose` if leading and deletes the row so another process takes over. Idempotent. */
  release(): void;
}

/**
 * Keeps trying to hold the lease: one attempt synchronously at start (a single process leads immediately), then one
 * per `renewMs`. A failed attempt (e.g. SQLITE_BUSY) keeps the current leader until the lease it last wrote expires.
 * The timer is unref'd, so it never keeps the process alive.
 */
export function startLeaderLease(sqlite: Database.Database, opts: LeaderLeaseOptions): LeaderLease {
  const name = opts.name ?? LEADER_LEASE_NAME;
  const holder = opts.holder ?? processHolderId();
  const ttlMs = opts.ttlMs ?? LEADER_LEASE_TTL_MS;
  const clock = opts.now ?? Date.now;
  const onError = opts.onError ?? ((err: unknown) => logger('server').error('leader lease failed', { err }));
  let leader = false;
  let expiresAt = 0;
  let stopped = false;

  const tick = () => {
    if (stopped) return;
    const at = clock();
    let holds: boolean;
    try {
      holds = acquireLease(sqlite, name, holder, ttlMs, at);
      if (holds) expiresAt = at + ttlMs;
    } catch (err) {
      onError(err);
      holds = leader && at < expiresAt;
    }
    if (holds && !leader) {
      leader = true;
      opts.onAcquire();
    } else if (!holds && leader) {
      leader = false;
      opts.onLose();
    }
  };

  tick();
  const timer = setInterval(tick, opts.renewMs ?? LEADER_LEASE_RENEW_MS);
  timer.unref?.();

  return {
    holder,
    isLeader: () => leader,
    tick,
    release() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (leader) {
        leader = false;
        opts.onLose();
      }
      try {
        releaseLease(sqlite, name, holder);
      } catch (err) {
        onError(err);
      }
    },
  };
}
