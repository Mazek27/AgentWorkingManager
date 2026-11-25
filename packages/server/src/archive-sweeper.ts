import { logger } from './log.js';
import type { TasksService } from './services/index.js';

export const ARCHIVE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export interface ArchiveSweeperOptions {
  /** Archive done tasks untouched for this many days; `<= 0` disables the sweep (a function is re-read each tick). */
  afterDays: number | (() => number);
  /** Time between sweeps (default 1 h). The first sweep runs at start. */
  intervalMs?: number;
  /** Info sink for "auto-archived N task(s)" (default logger). */
  log?: (message: string) => void;
  /** Error sink (default logger). */
  onError?: (err: unknown) => void;
}

/**
 * Runs `tasks.archiveDone({olderThanDays: afterDays, auto: true})` at start and then every interval
 * (CONTRACT "Archiving"). The timer is unref'd, so it never keeps the process alive; a failing sweep is
 * logged and the next tick tries again.
 */
export function startArchiveSweeper(
  tasks: Pick<TasksService, 'archiveDone'>,
  opts: ArchiveSweeperOptions,
): { stop(): void } {
  const log = opts.log ?? ((message: string) => logger('sweeper').info(message, { sweeper: 'archive' }));
  const onError =
    opts.onError ?? ((err: unknown) => logger('sweeper').error('archive sweep failed', { sweeper: 'archive', err }));
  const sweep = () => {
    try {
      const afterDays = typeof opts.afterDays === 'function' ? opts.afterDays() : opts.afterDays;
      if (!(afterDays > 0)) return;
      const { archived } = tasks.archiveDone({ olderThanDays: afterDays, auto: true });
      if (archived > 0) log(`auto-archived ${archived} task(s) done for more than ${afterDays} day(s)`);
    } catch (err) {
      onError(err);
    }
  };
  sweep();
  const timer = setInterval(sweep, opts.intervalMs ?? ARCHIVE_SWEEP_INTERVAL_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
