import type { AgentsService, LeasesService } from './services/index.js';

export const STALE_SWEEP_INTERVAL_MS = 60_000;

export interface StaleSweeperOptions {
  /** Stale threshold in ms; `<= 0` turns the stale sweep off (the cleanup sweep still runs). */
  staleAfterMs: number;
  /** Time between sweeps (default 60 s). The first sweep runs after one interval, not at start. */
  intervalMs?: number;
  /** Project leases (CONTRACT "Project leases"): `sweepExpired()` runs every tick, after the agent sweeps. */
  leases?: Pick<LeasesService, 'sweepExpired'>;
  /** Error sink (default console.error). */
  onError?: (err: unknown) => void;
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
  const onError = opts.onError ?? ((err: unknown) => console.error('[awm] agent sweep failed', err));
  const timer = setInterval(() => {
    if (opts.staleAfterMs > 0) {
      try {
        agents.sweepStale(opts.staleAfterMs);
      } catch (err) {
        onError(err);
      }
    }
    try {
      agents.sweepRemoved();
    } catch (err) {
      onError(err);
    }
    if (opts.leases) {
      try {
        opts.leases.sweepExpired();
      } catch (err) {
        onError(err);
      }
    }
  }, opts.intervalMs ?? STALE_SWEEP_INTERVAL_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
