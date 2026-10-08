import type Database from 'better-sqlite3';
import { type MaintenanceResult, maintenanceSummary, runMaintenance } from './db/maintenance.js';

export const DEFAULT_MAINTENANCE_HOURS = 24;

export interface MaintenanceOptions {
  /** Time between passes in ms; `<= 0` (or not finite) disables maintenance. The first pass runs after one interval. */
  everyMs: number;
  /** Sink for the per-pass summary line (default console.log; failures go to console.error). */
  log?: (message: string, result: MaintenanceResult) => void;
  /** The pass itself (default `runMaintenance`; tests inject a fake). */
  run?: (sqlite: Database.Database) => MaintenanceResult;
}

/** `AWM_MAINTENANCE_HOURS` (fractions allowed, `0` = off; default 24 h) -> ms. Invalid values fall back to 24 h. */
export function maintenanceIntervalMs(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return DEFAULT_MAINTENANCE_HOURS * 3_600_000;
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours < 0) {
    console.warn(`[awm] ignoring AWM_MAINTENANCE_HOURS=${value} (not a number >= 0); using ${DEFAULT_MAINTENANCE_HOURS}`);
    return DEFAULT_MAINTENANCE_HOURS * 3_600_000;
  }
  return Math.round(hours * 3_600_000);
}

/**
 * Periodic database maintenance in `awm serve`: WAL checkpoint, conditional VACUUM, `PRAGMA optimize` on the
 * server's own connection (so it never interleaves with a transaction). Operational only: no activity rows, no
 * bus events. The timer is unref'd; a failing pass is logged and the next tick tries again.
 */
export function startMaintenance(sqlite: Database.Database, opts: MaintenanceOptions): { stop(): void } {
  if (!(opts.everyMs > 0) || !Number.isFinite(opts.everyMs)) return { stop() {} };
  const run = opts.run ?? ((db: Database.Database) => runMaintenance(db));
  const log =
    opts.log ??
    ((message: string, result: MaintenanceResult) => (result.ok ? console.log(message) : console.error(message)));
  const timer = setInterval(() => {
    let result: MaintenanceResult;
    try {
      result = run(sqlite);
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    log(maintenanceSummary(result), result);
  }, opts.everyMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
