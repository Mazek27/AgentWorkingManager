import { logger } from './log.js';
import type { MessagesService } from './services/index.js';

export const DEFAULT_MESSAGE_RETENTION_DAYS = 14;
export const MESSAGE_RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Parses AWM_MESSAGE_RETENTION_DAYS: unset/empty -> 14, `off` or `0` -> 0 (disabled), a positive number -> it,
 * anything else -> a warning and 14.
 */
export function messageRetentionDays(value: string | undefined): number {
  const v = value?.trim().toLowerCase();
  if (!v) return DEFAULT_MESSAGE_RETENTION_DAYS;
  if (v === 'off') return 0;
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) return n;
  logger('sweeper').warn(`invalid AWM_MESSAGE_RETENTION_DAYS "${value}", using ${DEFAULT_MESSAGE_RETENTION_DAYS}`, {
    sweeper: 'message-retention',
  });
  return DEFAULT_MESSAGE_RETENTION_DAYS;
}

export interface MessageRetentionSweeperOptions {
  /** Delete agent broadcasts older than this many days; `<= 0` disables the sweeper. */
  days: number;
  /** Time between sweeps (default 1 h). The first sweep runs at start. */
  intervalMs?: number;
  /** Info sink (default logger). */
  log?: (message: string) => void;
  /** Error sink (default logger). */
  onError?: (err: unknown) => void;
}

/** Runs `messages.pruneAgentBroadcasts(days)` at start and every interval; timer unref'd, errors logged, next tick retries. */
export function startMessageRetentionSweeper(
  messages: Pick<MessagesService, 'pruneAgentBroadcasts'>,
  opts: MessageRetentionSweeperOptions,
): { stop(): void } {
  if (!(opts.days > 0)) return { stop() {} };
  const log = opts.log ?? ((message: string) => logger('sweeper').info(message, { sweeper: 'message-retention' }));
  const onError =
    opts.onError ??
    ((err: unknown) =>
      logger('sweeper').error('message retention sweep failed', { sweeper: 'message-retention', err }));
  const sweep = () => {
    try {
      const { deleted } = messages.pruneAgentBroadcasts(opts.days);
      if (deleted > 0) log(`deleted ${deleted} agent broadcast message(s) older than ${opts.days} day(s)`);
    } catch (err) {
      onError(err);
    }
  };
  sweep();
  const timer = setInterval(sweep, opts.intervalMs ?? MESSAGE_RETENTION_SWEEP_INTERVAL_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
