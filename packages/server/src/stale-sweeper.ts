import type { AgentsService } from './services/index.js';

export const STALE_SWEEP_INTERVAL_MS = 60_000;

export interface StaleSweeperOptions {
  /** Stale threshold in ms; `<= 0` disables the sweeper. */
  staleAfterMs: number;
  /** Time between sweeps (default 60 s). The first sweep runs after one interval, not at start. */
  intervalMs?: number;
  /** Error sink (default console.error). */
  onError?: (err: unknown) => void;
}

/**
 * Runs `agents.sweepStale(staleAfterMs)` on a timer (CONTRACT "Agent staleness"). The timer is unref'd,
 * so it never keeps the process alive; a failing sweep is logged and the next tick tries again.
 */
export function startStaleSweeper(
  agents: Pick<AgentsService, 'sweepStale'>,
  opts: StaleSweeperOptions,
): { stop(): void } {
  if (opts.staleAfterMs <= 0) return { stop() {} };
  const onError = opts.onError ?? ((err: unknown) => console.error('[awm] stale sweep failed', err));
  const timer = setInterval(() => {
    try {
      agents.sweepStale(opts.staleAfterMs);
    } catch (err) {
      onError(err);
    }
  }, opts.intervalMs ?? STALE_SWEEP_INTERVAL_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
