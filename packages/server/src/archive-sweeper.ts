import type { TasksService } from './services/index.js';

export const ARCHIVE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export interface ArchiveSweeperOptions {
  /** Archive done tasks untouched for this many days; `<= 0` disables the sweeper. */
  afterDays: number;
  /** Time between sweeps (default 1 h). The first sweep runs at start. */
  intervalMs?: number;
  /** Info sink for "auto-archived N task(s)" (default console.log). */
  log?: (message: string) => void;
  /** Error sink (default console.error). */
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
  if (!(opts.afterDays > 0)) return { stop() {} };
  const log = opts.log ?? ((message: string) => console.log(message));
  const onError = opts.onError ?? ((err: unknown) => console.error('[awm] archive sweep failed', err));
  const sweep = () => {
    try {
      const { archived } = tasks.archiveDone({ olderThanDays: opts.afterDays, auto: true });
      if (archived > 0) log(`[awm] auto-archived ${archived} task(s) done for more than ${opts.afterDays} day(s)`);
    } catch (err) {
      onError(err);
    }
  };
  sweep();
  const timer = setInterval(sweep, opts.intervalMs ?? ARCHIVE_SWEEP_INTERVAL_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
