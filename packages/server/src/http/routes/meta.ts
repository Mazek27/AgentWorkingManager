import { Hono } from 'hono';
import { AWM_PROTOCOL_VERSION, type Meta } from '@awm/shared';
import type { ServerLifecycle } from '../../lifecycle.js';
import { serverVersion } from '../../util.js';

export interface MetaFeatures {
  ws: boolean;
  /** `req` / `res` reads over `/api/ws` (CONTRACT "Reads over WebSocket"). */
  wsReads?: boolean;
  /** SMTP is configured (`AWM_SMTP_URL`, CONTRACT "Email"). */
  email?: boolean;
}

const metaBody = (features: MetaFeatures = { ws: true, wsReads: true }): Meta => ({
  name: 'awm',
  serverVersion: serverVersion(),
  protocolVersion: AWM_PROTOCOL_VERSION,
  features,
});

/** True for `GET /api/health`: the public probe, exempt from the token check and the rate limit. */
export const isHealthRequest = (method: string, path: string): boolean => method === 'GET' && path === '/api/health';

/** `GET /api/meta`: server identity and the agent protocol version it speaks. */
export function metaRoutes(features?: MetaFeatures) {
  const app = new Hono();
  app.get('/', (c) => c.json(metaBody(features)));
  return app;
}

/**
 * `GET /api/health`: unauthenticated, rate-limit-exempt liveness / readiness probe (Docker, Kubernetes, the deploy
 * proxy). Same body as `/api/meta`, never cached. Still behind the Host guard. The readiness form
 * `?ready=1` answers 503 with `status: "draining"` while the server drains before shutting down, so the proxy stops
 * sending it new requests; the plain form stays 200 (the instance still serves correctly) (CONTRACT "Graceful
 * shutdown").
 */
export function healthRoutes(lifecycle?: Pick<ServerLifecycle, 'isDraining'>, features?: MetaFeatures) {
  const app = new Hono();
  app.get('/', (c) => {
    c.header('Cache-Control', 'no-store');
    if (c.req.query('ready') === '1' && lifecycle?.isDraining()) return c.json({ status: 'draining' as const, ...metaBody(features) }, 503);
    return c.json({ status: 'ok' as const, ...metaBody(features) });
  });
  return app;
}
