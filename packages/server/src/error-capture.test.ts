import { afterEach, describe, expect, it, vi } from 'vitest';
import { createErrorCapture, installProcessHandlers, RECENT_ERRORS_MAX } from './error-capture.js';
import { configureLogger, loggerConfigFromEnv } from './log.js';
import { createAppMetrics } from './metrics/index.js';

describe('createErrorCapture', () => {
  it('keeps the newest 20 and counts per source', () => {
    const cap = createErrorCapture();
    for (let i = 0; i < 25; i++)
      cap.record('http', new Error(`e${i}`), { requestId: `r${i}`, method: 'GET', path: '/x' });
    cap.record('unhandledRejection', 'plain string');
    const s = cap.snapshot();
    expect(s.total).toBe(26);
    expect(s.bySource).toEqual({ http: 25, unhandledRejection: 1, uncaughtException: 0 });
    expect(s.recent).toHaveLength(RECENT_ERRORS_MAX);
    expect(s.recent[0]).toMatchObject({ source: 'unhandledRejection', name: 'string', message: 'plain string' });
    expect(s.recent[1]).toMatchObject({ message: 'e24', requestId: 'r24', method: 'GET', path: '/x' });
    expect(s.recent[1]?.stack).toBeTruthy();
  });

  it('notifies the metrics counter', () => {
    const cap = createErrorCapture();
    const metrics = createAppMetrics();
    cap.onRecord((src) => metrics.recordUnhandledError(src));
    cap.record('uncaughtException', new Error('x'));
    const out = metrics.render();
    expect(out).toContain('awm_unhandled_errors_total{source="uncaughtException"} 1');
    expect(out).toContain('awm_unhandled_errors_total{source="http"} 0');
  });
});

describe('installProcessHandlers', () => {
  let uninstall: (() => void) | undefined;
  afterEach(() => {
    uninstall?.();
    configureLogger(loggerConfigFromEnv());
  });

  it('records without exiting and uninstalls', () => {
    configureLogger({ level: 'silent', format: 'json' });
    const cap = createErrorCapture();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const before = process.listenerCount('unhandledRejection');
    uninstall = installProcessHandlers(cap);
    expect(process.listenerCount('unhandledRejection')).toBe(before + 1);
    process.emit('unhandledRejection', new Error('boom'), Promise.resolve());
    process.emit('uncaughtException', new Error('bang'), 'uncaughtException');
    expect(exit).not.toHaveBeenCalled();
    expect(cap.snapshot().bySource).toEqual({ http: 0, unhandledRejection: 1, uncaughtException: 1 });
    uninstall();
    uninstall = undefined;
    expect(process.listenerCount('unhandledRejection')).toBe(before);
    exit.mockRestore();
  });
});
