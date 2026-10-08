import { Hono } from 'hono';
import { AWM_PROTOCOL_VERSION, type Meta } from '@awm/shared';
import { serverVersion } from '../../util.js';

const metaBody = (): Meta => ({ name: 'awm', serverVersion: serverVersion(), protocolVersion: AWM_PROTOCOL_VERSION });

/** True for `GET /api/health`: the public probe, exempt from the token check and the rate limit. */
export const isHealthRequest = (method: string, path: string): boolean => method === 'GET' && path === '/api/health';

/** `GET /api/meta`: server identity and the agent protocol version it speaks. */
export function metaRoutes() {
  const app = new Hono();
  app.get('/', (c) => c.json(metaBody()));
  return app;
}

/**
 * `GET /api/health`: unauthenticated, rate-limit-exempt liveness / readiness probe (Docker, Kubernetes). Same body
 * as `/api/meta`, never cached. Still behind the Host guard.
 */
export function healthRoutes() {
  const app = new Hono();
  app.get('/', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ status: 'ok' as const, ...metaBody() });
  });
  return app;
}
