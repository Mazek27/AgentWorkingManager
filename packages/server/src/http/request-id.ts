import type { Context, MiddlewareHandler } from 'hono';
import { nanoid } from 'nanoid';
import { type Logger, logger } from '../log.js';
import { AGENT_HEADER } from './actor.js';

export const REQUEST_ID_HEADER = 'x-request-id';

declare module 'hono' {
  interface ContextVariableMap {
    /** Set by `requestId()` on every request. */
    requestId: string;
    /** Id of the signed-in user, set by the auth guard when a user token / cookie resolved one. */
    userId: string;
  }
}

const SANE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** The request id of `c` (undefined when `requestId()` is not mounted, e.g. a bare test app). */
export function getRequestId(c: Context): string | undefined {
  return c.get('requestId') as string | undefined;
}

/**
 * Request id middleware (CONTRACT "REST"): a sane incoming `x-request-id` (1..128 chars of `[A-Za-z0-9._-]`) is kept,
 * anything else is replaced by a fresh nanoid. The id goes on the context (`c.get('requestId')`) and on the response
 * header `x-request-id`. Mounted first in `createApp`, so the Host guard's 403s, 401s and 429s carry it too.
 */
export function requestId(): MiddlewareHandler {
  return async (c, next) => {
    const incoming = c.req.header(REQUEST_ID_HEADER);
    const id = incoming !== undefined && SANE_REQUEST_ID.test(incoming) ? incoming : nanoid(16);
    c.set('requestId', id);
    await next();
    // After `next()`: also reaches raw `Response`s (MCP, static files), which skip the context's prepared headers.
    c.header(REQUEST_ID_HEADER, id);
  };
}

export interface AccessLogOptions {
  /**
   * Level of the access record. `createApp` uses `info` with `AWM_LOG=1` (the documented per-request log switch) and
   * `debug` otherwise, so `AWM_LOG_LEVEL=debug` shows it too. `GET /api/health` (the probes) is always `debug`.
   */
  level?: 'debug' | 'info';
  log?: Logger;
}

const isHealth = (path: string) => path === '/api/health';

/**
 * One record per request after it was answered (through the `http` logger): `method`, `path` (no query string, which
 * may carry secrets), `status`, `ms`, `requestId`, `agentId` (the `x-awm-agent-id` header, as sent) and `userId`
 * (when the auth guard resolved a user). Mount it right after `requestId()`.
 */
export function accessLog(opts: AccessLogOptions = {}): MiddlewareHandler {
  const log = opts.log ?? logger('http');
  const level = opts.level ?? 'debug';
  return async (c, next) => {
    const start = performance.now();
    await next();
    const lvl = isHealth(c.req.path) ? 'debug' : level;
    if (!log.isLevelEnabled(lvl)) return;
    const agentId = c.req.header(AGENT_HEADER)?.trim().slice(0, 128);
    const userId = c.get('userId') as string | undefined;
    log[lvl]('request', {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      ms: Math.round((performance.now() - start) * 10) / 10,
      requestId: getRequestId(c),
      ...(agentId ? { agentId } : {}),
      ...(userId ? { userId } : {}),
    });
  };
}
