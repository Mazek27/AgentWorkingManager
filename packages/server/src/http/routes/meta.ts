import { Hono } from 'hono';
import { AWM_PROTOCOL_VERSION, type EmbeddingsHealth, type HealthDetails, type Meta } from '@awm/shared';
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

/** Never fails the caller: the embeddings state is left out when unknown or when reading it throws. */
const embeddingsBody = (embeddings?: () => EmbeddingsHealth): { embeddings?: EmbeddingsHealth } => {
  if (!embeddings) return {};
  try {
    return { embeddings: embeddings() };
  } catch {
    return {};
  }
};

/** `GET /api/meta`: server identity and the agent protocol version it speaks; authenticated, so it also carries the full
 * embeddings state (`enabled`, `model`, `ready`, `pending`, `embedded`). */
export function metaRoutes(features?: MetaFeatures, embeddings?: () => EmbeddingsHealth) {
  const app = new Hono();
  app.get('/', (c) => c.json({ ...metaBody(features), ...embeddingsBody(embeddings) }));
  return app;
}

const publicEmbeddingsBody = (embeddings?: () => EmbeddingsHealth): { embeddings?: { enabled: boolean; ready: boolean } } => {
  const full = embeddingsBody(embeddings).embeddings;
  return full ? { embeddings: { enabled: full.enabled, ready: full.ready } } : {};
};

/**
 * `GET /api/health`: unauthenticated, rate-limit-exempt liveness / readiness probe (Docker, Kubernetes, the deploy
 * proxy). Same body as `/api/meta`, never cached. Still behind the Host guard. The readiness form
 * `?ready=1` answers 503 with `status: "draining"` while the server drains before shutting down, so the proxy stops
 * sending it new requests; the plain form stays 200 (the instance still serves correctly) (CONTRACT "Graceful
 * shutdown"). `embeddings` adds only the flags `enabled` and `ready`: model and doc counts are public-sensitive and live
 * on the authenticated `/api/meta` (CONTRACT "Search").
 */
export function healthRoutes(
  lifecycle?: Pick<ServerLifecycle, 'isDraining'>,
  features?: MetaFeatures,
  embeddings?: () => EmbeddingsHealth,
) {
  const app = new Hono();
  app.get('/', (c) => {
    c.header('Cache-Control', 'no-store');
    if (c.req.query('ready') === '1' && lifecycle?.isDraining()) return c.json({ status: 'draining' as const, ...metaBody(features) }, 503);
    return c.json({ status: 'ok' as const, ...metaBody(features), ...publicEmbeddingsBody(embeddings) });
  });
  return app;
}

/**
 * `GET /api/health/details`: authenticated (only the exact `GET /api/health` is the public probe) and project-global.
 * Reads the database row and files, so it answers the same on every instance. Currently `{ backup }` (CONTRACT
 * "Scheduled backups").
 */
export function healthDetailsRoutes(details: () => HealthDetails) {
  const app = new Hono();
  app.get('/', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(details());
  });
  return app;
}
