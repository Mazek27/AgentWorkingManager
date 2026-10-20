import type { UnhandledError, UnhandledErrorSource } from '@awm/shared';
import { logger } from './log.js';

/** Ring buffer size of `recent`. */
export const RECENT_ERRORS_MAX = 20;

export interface ErrorContext {
  requestId?: string | undefined;
  method?: string | undefined;
  path?: string | undefined;
}

export interface ErrorSnapshot {
  total: number;
  bySource: Record<UnhandledErrorSource, number>;
  /** Newest first. */
  recent: UnhandledError[];
}

export interface ErrorCapture {
  record(source: UnhandledErrorSource, err: unknown, ctx?: ErrorContext): void;
  snapshot(): ErrorSnapshot;
  /** Called after every record (the Prometheus counter). */
  onRecord(fn: (source: UnhandledErrorSource) => void): void;
}

const MAX_TEXT = 8000;
const cut = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}...` : s);

/** In-memory capture of unhandled errors: counters per source and the last {@link RECENT_ERRORS_MAX}. Never throws. */
export function createErrorCapture(now: () => Date = () => new Date()): ErrorCapture {
  const bySource: Record<UnhandledErrorSource, number> = { http: 0, unhandledRejection: 0, uncaughtException: 0 };
  const recent: UnhandledError[] = [];
  const listeners: Array<(source: UnhandledErrorSource) => void> = [];
  return {
    record(source, err, ctx = {}) {
      try {
        const e = err instanceof Error ? err : undefined;
        const entry: UnhandledError = {
          at: now().toISOString(),
          source,
          name: e?.name ?? typeof err,
          message: cut(e ? e.message : String(err)),
          ...(e?.stack ? { stack: cut(e.stack) } : {}),
          ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
          ...(ctx.method ? { method: ctx.method } : {}),
          ...(ctx.path ? { path: ctx.path } : {}),
        };
        bySource[source]++;
        recent.unshift(entry);
        if (recent.length > RECENT_ERRORS_MAX) recent.length = RECENT_ERRORS_MAX;
        for (const fn of listeners) fn(source);
      } catch {
        // capturing must never make things worse
      }
    },
    snapshot: () => ({
      total: bySource.http + bySource.unhandledRejection + bySource.uncaughtException,
      bySource: { ...bySource },
      recent: recent.map((r) => ({ ...r })),
    }),
    onRecord: (fn) => {
      listeners.push(fn);
    },
  };
}

/**
 * Registers `unhandledRejection` / `uncaughtException` listeners that log and record, without exiting (the blue/green
 * drain must keep running). Having a listener also stops Node's default crash. Returns the uninstall function.
 */
export function installProcessHandlers(capture: ErrorCapture): () => void {
  const log = logger('server');
  const onRejection = (reason: unknown) => {
    log.error('unhandled promise rejection', { err: reason });
    capture.record('unhandledRejection', reason);
  };
  const onException = (err: Error) => {
    log.error('uncaught exception', { err });
    capture.record('uncaughtException', err);
  };
  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onException);
  return () => {
    process.off('unhandledRejection', onRejection);
    process.off('uncaughtException', onException);
  };
}
