import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { EventBus } from '../events.js';

export const DEFAULT_HEARTBEAT_MS = 25_000;

/**
 * `GET /api/events` — Server-Sent Events feed of EventBus changes. When `shutdown` aborts (graceful shutdown) every
 * stream ends cleanly, so EventSource clients reconnect (through the proxy, to the other instance).
 */
export function sseRoutes(bus: EventBus, opts: { heartbeatMs?: number; shutdown?: AbortSignal } = {}) {
  const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const app = new Hono();

  app.get('/', (c) =>
    streamSSE(c, async (stream) => {
      let closed = false;
      let wake: () => void = () => {};
      const aborted = new Promise<void>((resolve) => {
        wake = resolve;
      });

      function cleanup() {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        unsubscribe();
        opts.shutdown?.removeEventListener('abort', cleanup);
        wake();
      }

      // Serialize writes so events and pings never interleave.
      let chain: Promise<unknown> = Promise.resolve();
      const enqueue = (fn: () => Promise<unknown>) => {
        chain = chain.then(fn).catch(cleanup);
      };

      const unsubscribe = bus.subscribe((event) => {
        if (closed) return;
        enqueue(() => stream.writeSSE({ event: 'change', data: JSON.stringify(event) }));
      });
      const timer = setInterval(() => {
        if (closed) return;
        enqueue(() => stream.write(': ping\n\n'));
      }, heartbeatMs);

      stream.onAbort(cleanup);
      c.req.raw.signal.addEventListener('abort', cleanup, { once: true });
      if (opts.shutdown?.aborted) cleanup();
      else opts.shutdown?.addEventListener('abort', cleanup, { once: true });

      if (!closed) await stream.writeSSE({ event: 'hello', data: JSON.stringify({ ok: true }) });
      await aborted;
    }),
  );

  return app;
}
