import type { NotificationsService } from './services/index.js';

export const NOTIFICATION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export interface NotificationSweeperOptions {
  /** Time between sweeps (default 1 h). The first sweep runs at start. */
  intervalMs?: number;
  /** Error sink (default console.error). */
  onError?: (err: unknown) => void;
}

/**
 * Runs `notifications.prune()` (feed retention, CONTRACT "Watchers and notifications") at start and then every
 * interval. The timer is unref'd, so it never keeps the process alive; a failing sweep is logged and retried.
 */
export function startNotificationSweeper(
  notifications: Pick<NotificationsService, 'prune'>,
  opts: NotificationSweeperOptions = {},
): { stop(): void } {
  const onError = opts.onError ?? ((err: unknown) => console.error('[awm] notification sweep failed', err));
  const sweep = () => {
    try {
      notifications.prune();
    } catch (err) {
      onError(err);
    }
  };
  sweep();
  const timer = setInterval(sweep, opts.intervalMs ?? NOTIFICATION_SWEEP_INTERVAL_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
