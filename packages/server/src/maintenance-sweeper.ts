import type Database from 'better-sqlite3';
import { type MaintenanceResult, maintenanceSummary, runMaintenance } from './db/maintenance.js';
import { claimDue, processHolderId, seedDue } from './leader.js';
import { logger } from './log.js';

export const DEFAULT_MAINTENANCE_HOURS = 24;
/** `leases` row holding the next maintenance due time (CONTRACT "Leader lease"). */
export const MAINTENANCE_DUE_NAME = 'maintenance';
/** Longest wait between due checks, so a new leader picks up an overdue pass within a minute. */
export const MAINTENANCE_CHECK_MS = 60_000;

export interface MaintenanceOptions {
  /**
   * Time between passes in ms; `<= 0` (or not finite) disables maintenance. The due time is stored in the DB, so the
   * first pass on a fresh DB runs one interval after start and a restart or leader change keeps the schedule.
   */
  everyMs: number;
  /** Holder id written with each claimed pass (default `processHolderId()`). */
  holder?: string;
  /** Sink for the per-pass summary line (default logger; failures too). */
  log?: (message: string, result: MaintenanceResult) => void;
  /** The pass itself (default `runMaintenance`; tests inject a fake). */
  run?: (sqlite: Database.Database) => MaintenanceResult;
}

/** `AWM_MAINTENANCE_HOURS` (fractions allowed, `0` = off; default 24 h) -> ms. Invalid values fall back to 24 h. */
export function maintenanceIntervalMs(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return DEFAULT_MAINTENANCE_HOURS * 3_600_000;
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours < 0) {
    logger('sweeper').warn(
      `ignoring AWM_MAINTENANCE_HOURS=${value} (not a number >= 0); using ${DEFAULT_MAINTENANCE_HOURS}`,
      { sweeper: 'maintenance' },
    );
    return DEFAULT_MAINTENANCE_HOURS * 3_600_000;
  }
  return Math.round(hours * 3_600_000);
}

/**
 * Periodic database maintenance in `awm serve`: WAL checkpoint, conditional VACUUM, `PRAGMA optimize` on the
 * server's own connection (so it never interleaves with a transaction). Operational only: no activity rows, no
 * bus events. Checks every `min(everyMs, 60 s)` whether the stored due time has passed (`claimDue`); the timer is
 * unref'd. A failing pass is logged and the next one runs an interval later.
 */
export function startMaintenance(sqlite: Database.Database, opts: MaintenanceOptions): { stop(): void } {
  if (!(opts.everyMs > 0) || !Number.isFinite(opts.everyMs)) return { stop() {} };
  const run = opts.run ?? ((db: Database.Database) => runMaintenance(db));
  const log =
    opts.log ??
    ((message: string, result: MaintenanceResult) =>
      result.ok
        ? logger('sweeper').info(message, { sweeper: 'maintenance' })
        : logger('sweeper').error(message, { sweeper: 'maintenance' }));
  const everyMs = opts.everyMs;
  const holder = opts.holder ?? processHolderId();
  const checkFailed = (err: unknown) =>
    logger('sweeper').error('maintenance due check failed', { sweeper: 'maintenance', err });
  try {
    seedDue(sqlite, MAINTENANCE_DUE_NAME, holder, everyMs); // a fresh DB: first pass one interval from now
  } catch (err) {
    checkFailed(err);
  }
  const timer = setInterval(
    () => {
      try {
        if (!claimDue(sqlite, MAINTENANCE_DUE_NAME, holder, everyMs)) return;
      } catch (err) {
        checkFailed(err);
        return;
      }
      let result: MaintenanceResult;
      try {
        result = run(sqlite);
      } catch (err) {
        result = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      log(maintenanceSummary(result), result);
    },
    Math.min(everyMs, MAINTENANCE_CHECK_MS),
  );
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
