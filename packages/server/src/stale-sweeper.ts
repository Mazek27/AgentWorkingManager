import type { AgentsService } from './services/index.js';
import { logger } from './log.js';

export const STALE_SWEEP_INTERVAL_MS = 60_000;

export interface StaleSweeperOptions {
  /** Stale threshold in ms; `<= 0` turns the stale sweep off (the cleanup sweep still runs). */
  staleAfterMs: number;
  /** Time between sweeps (default 60 s). The first sweep runs after one interval, not at start. */
  intervalMs?: number;
  /** Error sink (default logger). */
  onError?: (err: unknown) => void;
}

/**
 * Runs `agents.sweepStale(staleAfterMs)` (CONTRACT "Agent staleness", skipped when `staleAfterMs <= 0`) and
 * `agents.sweepRemoved()` (CONTRACT "Agent cleanup") on a timer. The timer is unref'd, so it never keeps the process
 * alive; a failing sweep is logged and the next tick tries again.
 */
export function startStaleSweeper(
  agents: Pick<AgentsService, 'sweepStale' | 'sweepRemoved'>,
  opts: StaleSweeperOptions,
): { stop(): void } {
  const onError = opts.onError ?? ((err: unknown) => logger('sweeper').error('agent sweep failed', { sweeper: 'stale', err }));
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
  }, opts.intervalMs ?? STALE_SWEEP_INTERVAL_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
