import { GitHubError } from './client.js';

/** Pause after a rate limit error that did not say when the limit resets. */
export const DEFAULT_RATE_LIMIT_PAUSE_MS = 15 * 60_000;

/**
 * In-memory GitHub rate-limit pause (one token, one process): while it is on, no GitHub poller (PR status, PR key
 * sync) or manual refresh calls GitHub. One instance per `createServices`, shared by all of them.
 */
export interface RateLimitPause {
  /** Epoch ms until which GitHub is not called (0 = no pause). */
  until(): number;
  isPaused(nowMs?: number): boolean;
  /** Starts or extends the pause: until `err.retryAt`, else `DEFAULT_RATE_LIMIT_PAUSE_MS` from now. Returns the new end. */
  pause(err: GitHubError, nowMs?: number): number;
  clear(): void;
  /** The 502 `rate_limit` error to throw while paused. */
  error(): GitHubError;
}

export function createRateLimitPause(): RateLimitPause {
  let until = 0;
  return {
    until: () => until,
    isPaused: (nowMs = Date.now()) => nowMs < until,
    pause(err, nowMs = Date.now()) {
      until = Math.max(until, err.retryAt ?? nowMs + DEFAULT_RATE_LIMIT_PAUSE_MS);
      return until;
    },
    clear() {
      until = 0;
    },
    error: () =>
      new GitHubError(`GitHub rate limit, paused until ${new Date(until).toISOString()}`, 'rate_limit', 502, until),
  };
}
