import { statSync } from 'node:fs';
import {
  type AgentAuthMode,
  AWM_PROTOCOL_VERSION,
  type BackupStatus,
  type EmbeddingsHealth,
  type HealthDetails,
  type Meta,
} from '@awm/shared';
import { Hono } from 'hono';
import type { ErrorCapture } from '../../error-capture.js';
import type { ServerLifecycle } from '../../lifecycle.js';
import { serverVersion } from '../../util.js';
import { canManageUsers } from '../auth.js';

export interface MetaFeatures {
  ws: boolean;
  /** `req` / `res` reads over `/api/ws` (CONTRACT "Reads over WebSocket"). */
  wsReads?: boolean;
  /** SMTP is configured (`AWM_SMTP_URL`, CONTRACT "Email"). */
  email?: boolean;
  /** Agent identity verification mode (`AWM_AGENT_AUTH`, CONTRACT "Agent credentials"). */
  agentAuth?: AgentAuthMode;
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

const publicEmbeddingsBody = (
  embeddings?: () => EmbeddingsHealth,
): { embeddings?: { enabled: boolean; ready: boolean } } => {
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
    if (c.req.query('ready') === '1' && lifecycle?.isDraining())
      return c.json({ status: 'draining' as const, ...metaBody(features) }, 503);
    return c.json({ status: 'ok' as const, ...metaBody(features), ...publicEmbeddingsBody(embeddings) });
  });
  return app;
}

export interface HealthDetailsDeps {
  lifecycle?: Pick<ServerLifecycle, 'isDraining'> | undefined;
  errors: ErrorCapture;
  startedAt: Date;
  isLeader: () => boolean;
  dbPath?: string | undefined;
  /** Applied / latest / unknown migration ids; absent = unknown (zeros). */
  migrations?: (() => HealthDetails['db']['migrations']) | undefined;
  queues: { mail: () => { pending: number; failed: number }; webhooks: () => { pending: number; failed: number } };
  embeddings?: (() => EmbeddingsHealth) | undefined;
  emailEnabled: boolean;
  /** Scheduled-backup status (CONTRACT "Scheduled backups"); absent = the `backup` key is left out. */
  backup?: (() => BackupStatus) | undefined;
}

const soft = <T>(fn: (() => T) | undefined, fallback: T): T => {
  try {
    return fn ? fn() : fallback;
  } catch {
    return fallback;
  }
};

const fileBytes = (p: string | undefined): number => {
  if (!p || p === ':memory:') return 0;
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
};

/**
 * `GET /api/health/details` (CONTRACT "Health details"): admin only (an admin or the anonymous local owner, 403
 * otherwise), never cached. Behind the auth guard and the rate limiter (only the exact `/api/health` is public). Every
 * part fails soft: a broken source gives zeros / null for that part, never a 500.
 */
export function healthDetailsRoutes(d: HealthDetailsDeps) {
  const app = new Hono();
  app.get('/', (c) => {
    c.header('Cache-Control', 'no-store');
    if (!canManageUsers()) return c.json({ error: 'Forbidden: only an admin can read the health details' }, 403);
    const none = { pending: 0, failed: 0 };
    const errors = soft(() => d.errors.snapshot(), {
      total: 0,
      bySource: { http: 0, unhandledRejection: 0, uncaughtException: 0 },
      recent: [],
    });
    const body: HealthDetails = {
      status: soft(() => d.lifecycle?.isDraining(), false) ? 'draining' : 'ok',
      serverVersion: soft(serverVersion, 'unknown'),
      protocolVersion: AWM_PROTOCOL_VERSION,
      startedAt: d.startedAt.toISOString(),
      uptimeSec: Math.max(0, Math.round((Date.now() - d.startedAt.getTime()) / 1000)),
      leader: soft(d.isLeader, false),
      db: {
        sizeBytes: fileBytes(d.dbPath),
        walBytes: fileBytes(d.dbPath ? `${d.dbPath}-wal` : undefined),
        migrations: soft(d.migrations, { applied: 0, latest: null, unknown: [] }),
      },
      outbox: { mail: soft(d.queues.mail, none), webhooks: soft(d.queues.webhooks, none) },
      embeddings: soft(d.embeddings, null),
      email: { enabled: d.emailEnabled },
      errors,
    };
    const backup = soft(d.backup, undefined);
    if (backup) body.backup = backup;
    return c.json(body);
  });
  return app;
}
