import { Hono } from 'hono';
import { AWM_PROTOCOL_VERSION, type Meta } from '@awm/shared';
import type { ServerLifecycle } from '../../lifecycle.js';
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
 * `GET /api/health`: unauthenticated, rate-limit-exempt liveness / readiness probe (Docker, Kubernetes, the deploy
 * proxy). Same body as `/api/meta`, never cached. Still behind the Host guard. While the server drains before
 * shutting down it answers 503 with `status: "draining"`, so a proxy stops sending it new requests
 * (CONTRACT "Graceful shutdown").
 */
export function healthRoutes(lifecycle?: Pick<ServerLifecycle, 'isDraining'>) {
  const app = new Hono();
  app.get('/', (c) => {
    c.header('Cache-Control', 'no-store');
    if (lifecycle?.isDraining()) return c.json({ status: 'draining' as const, ...metaBody() }, 503);
    return c.json({ status: 'ok' as const, ...metaBody() });
  });
  return app;
}
