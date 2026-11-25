import { logger } from './log.js';
import type { AgentsService, LeasesService } from './services/index.js';

/** What one sweeper tick did (for metrics): each step's result, `null` when skipped or thrown, `failed` when a step threw. */
export interface SweepReport {
  stale: { agentIds: string[]; taskIds: string[] } | null;
  removed: { agentIds: string[] } | null;
  failed: boolean;
}

export const STALE_SWEEP_INTERVAL_MS = 60_000;

export interface StaleSweeperOptions {
  /** Stale threshold in ms; `<= 0` turns the stale sweep off (the cleanup sweep still runs). */
  staleAfterMs: number | (() => number);
  /** Time between sweeps (default 60 s). The first sweep runs after one interval, not at start. */
  intervalMs?: number;
  /** Project leases (CONTRACT "Project leases"): `sweepExpired()` runs every tick, after the agent sweeps. */
  leases?: Pick<LeasesService, 'sweepExpired'>;
  /** Error sink (default logger). */
  onError?: (err: unknown) => void;
  /** Called after every tick with its outcome (metrics); a throwing callback is ignored. */
  onSweep?: (report: SweepReport) => void;
}

/**
 * Runs `agents.sweepStale(staleAfterMs)` (CONTRACT "Agent staleness", skipped when `staleAfterMs <= 0`; its onStale
 * hooks release a stale agent's project leases), `agents.sweepRemoved()` (CONTRACT "Agent cleanup") and
 * `leases.sweepExpired()` (CONTRACT "Project leases", when given) on a timer. The timer is unref'd, so it never keeps
 * the process alive; a failing sweep is logged, the others still run and the next tick tries again.
 */
export function startStaleSweeper(
  agents: Pick<AgentsService, 'sweepStale' | 'sweepRemoved'>,
  opts: StaleSweeperOptions,
): { stop(): void } {
  const onError =
    opts.onError ?? ((err: unknown) => logger('sweeper').error('agent sweep failed', { sweeper: 'stale', err }));
  const timer = setInterval(() => {
    const report: SweepReport = { stale: null, removed: null, failed: false };
    const staleAfterMs = typeof opts.staleAfterMs === 'function' ? opts.staleAfterMs() : opts.staleAfterMs;
    if (staleAfterMs > 0) {
      try {
        report.stale = agents.sweepStale(staleAfterMs);
      } catch (err) {
        report.failed = true;
        onError(err);
      }
    }
    try {
      report.removed = agents.sweepRemoved();
    } catch (err) {
      report.failed = true;
      onError(err);
    }
    if (opts.leases) {
      try {
        opts.leases.sweepExpired();
      } catch (err) {
        report.failed = true;
        onError(err);
      }
    }
    try {
      opts.onSweep?.(report);
    } catch {
      // metrics must never break the sweep
    }
  }, opts.intervalMs ?? STALE_SWEEP_INTERVAL_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
