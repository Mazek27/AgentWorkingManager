import { IMPORT_MAX_BYTES_DEFAULT } from '@awm/shared';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { isLoopbackAddress } from '../net.js';
import { isHealthRequest } from './routes/meta.js';

/** Request size and rate limits for `/api` and `/mcp` (CONTRACT "Limits"); `0` turns a limit off. */
export interface LimitsConfig {
  /** Max request body in bytes for POST / PUT / PATCH / DELETE (`AWM_MAX_BODY_BYTES`). */
  maxBodyBytes: number;
  /**
   * Body cap of `POST /api/projects/:id/import` (`AWM_IMPORT_MAX_BYTES`, default 10 MiB): that path gets
   * `max(maxBodyBytes, importMaxBytes)`; `0` = no cap on it.
   */
  importMaxBytes: number;
  /** Max requests per client IP per window, per group (`/api`, `/mcp`) (`AWM_RATE_LIMIT`). */
  rateLimit: number;
  /** Window length in ms (`AWM_RATE_WINDOW_MS`, >= 1000). */
  rateWindowMs: number;
  /** Rate-limit loopback peers too (`AWM_RATE_LIMIT_LOOPBACK=1`); by default they are exempt. */
  rateLimitLoopback: boolean;
}

export const DEFAULT_LIMITS: LimitsConfig = {
  maxBodyBytes: 1_048_576,
  importMaxBytes: IMPORT_MAX_BYTES_DEFAULT,
  rateLimit: 600,
  rateWindowMs: 60_000,
  rateLimitLoopback: false,
};

/** No limits at all (tests, embedding). */
export const NO_LIMITS: LimitsConfig = {
  maxBodyBytes: 0,
  importMaxBytes: 0,
  rateLimit: 0,
  rateWindowMs: 60_000,
  rateLimitLoopback: false,
};

export class LimitsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LimitsConfigError';
  }
}

function intVar(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, hint: string): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < min)
    throw new LimitsConfigError(`Invalid ${name}="${env[name]}": expected ${hint}`);
  return n;
}

/** Reads the limits from the environment; throws `LimitsConfigError` naming the offending variable. */
export function loadLimits(env: NodeJS.ProcessEnv): LimitsConfig {
  return {
    maxBodyBytes: intVar(
      env,
      'AWM_MAX_BODY_BYTES',
      DEFAULT_LIMITS.maxBodyBytes,
      0,
      'an integer >= 0 (bytes; 0 disables)',
    ),
    importMaxBytes: intVar(
      env,
      'AWM_IMPORT_MAX_BYTES',
      DEFAULT_LIMITS.importMaxBytes,
      0,
      'an integer >= 0 (bytes; 0 disables)',
    ),
    rateLimit: intVar(
      env,
      'AWM_RATE_LIMIT',
      DEFAULT_LIMITS.rateLimit,
      0,
      'an integer >= 0 (requests per window; 0 disables)',
    ),
    rateWindowMs: intVar(env, 'AWM_RATE_WINDOW_MS', DEFAULT_LIMITS.rateWindowMs, 1000, 'an integer >= 1000 (ms)'),
    rateLimitLoopback: env.AWM_RATE_LIMIT_LOOPBACK === '1',
  };
}

/** One startup log line describing the limits. */
export function limitsLogLine(l: LimitsConfig): string {
  const importMax = importBodyMax(l);
  const body =
    (l.maxBodyBytes > 0 ? `body <= ${l.maxBodyBytes} bytes` : 'body unlimited') +
    (importMax !== l.maxBodyBytes ? ` (import ${importMax > 0 ? `<= ${importMax} bytes` : 'unlimited'})` : '');
  const rate =
    l.rateLimit > 0
      ? `${l.rateLimit} requests / ${l.rateWindowMs / 1000} s per IP for /api and /mcp each${l.rateLimitLoopback ? '' : ' (loopback exempt)'}`
      : 'rate unlimited';
  return `limits: ${body}, ${rate}`;
}

export type ClientIp = (c: Context) => string;

/** The TCP peer address (`::ffff:` stripped); `'unknown'` without socket info (e.g. `app.request` in tests). */
export const clientIp: ClientIp = (c) => {
  try {
    const address = getConnInfo(c).remote.address;
    if (!address) return 'unknown';
    return address.toLowerCase().startsWith('::ffff:') ? address.slice(7) : address;
  } catch {
    return 'unknown';
  }
};

const jsonRpcError = (message: string, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/** Long-lived live-update endpoints (WebSocket upgrade): exempt from the rate limiter (CONTRACT "Limits"). */
const LIVE_PATHS = new Set(['/api/ws', '/api/ws/']);

/** Sweep expired entries every this many requests. */
const SWEEP_EVERY = 1000;
/** Hard cap on tracked clients per limiter. */
export const MAX_RATE_KEYS = 10_000;

/** Public invite routes (`GET /api/invites/:token`, `POST /api/invites/:token/accept`): requests per IP per window. */
export const INVITE_RATE_LIMIT = 20;
/** Window of the invite limiter: 10 minutes. */
export const INVITE_RATE_WINDOW_MS = 10 * 60_000;

export interface RateLimiterOptions {
  limit: number;
  windowMs: number;
  /**
   * Separate counters per group; `invite` = the public invite routes, `device` = the public device request routes
   * (REST-shaped 429).
   */
  group: 'api' | 'mcp' | 'invite' | 'device';
  /** Rate-limit local (loopback / `AWM_LOCAL_PEERS`) clients too (default false: they pass untouched). */
  limitLoopback?: boolean;
  now?: () => number;
  ipOf?: ClientIp;
  /** Whether a client IP is local, i.e. exempt unless `limitLoopback` (default: loopback only; `AWM_LOCAL_PEERS` adds more). */
  isLocalIp?: (ip: string) => boolean;
}

export type RateLimiter = MiddlewareHandler & {
  /** Number of tracked clients (for tests). */
  size(): number;
};

/**
 * Fixed-window per-IP limiter (one instance per group, so `/api` and `/mcp` have separate counters). Counts a
 * request before `next()` and never wraps the response body. Skips OPTIONS, `GET /api/ws` (WebSocket), `GET /api/health` and loopback
 * peers (unless `limitLoopback`). Over the limit: 429 + `Retry-After` (REST `{error, details}`, `/mcp` JSON-RPC
 * shaped). Every counted response carries `RateLimit-Limit` / `-Remaining` / `-Reset`.
 */
export function createRateLimiter(opts: RateLimiterOptions): RateLimiter {
  const { limit, windowMs, group } = opts;
  const now = opts.now ?? Date.now;
  const ipOf = opts.ipOf ?? clientIp;
  const isLocalIp = opts.isLocalIp ?? isLoopbackAddress;
  const windows = new Map<string, { start: number; count: number }>();
  let sinceSweep = 0;

  const sweep = (t: number) => {
    for (const [key, w] of windows) if (t >= w.start + windowMs) windows.delete(key);
  };

  const handler: MiddlewareHandler = async (c, next) => {
    if (c.req.method === 'OPTIONS') return next();
    if (group === 'api' && c.req.method === 'GET' && LIVE_PATHS.has(c.req.path)) return next();
    if (group === 'api' && isHealthRequest(c.req.method, c.req.path)) return next();
    // Forward-auth runs for every request of every service behind the proxy (CONTRACT "Devices and forward-auth").
    if (group === 'api' && c.req.path === '/api/forward-auth') return next();
    const ip = ipOf(c);
    if (!opts.limitLoopback && isLocalIp(ip)) return next();

    const t = now();
    if (++sinceSweep >= SWEEP_EVERY) {
      sinceSweep = 0;
      sweep(t);
    }
    let w = windows.get(ip);
    if (w && t >= w.start + windowMs) {
      windows.delete(ip); // re-inserted below, so Map order stays roughly by window start
      w = undefined;
    }
    if (!w) {
      if (windows.size >= MAX_RATE_KEYS) {
        sweep(t);
        // still full: drop the oldest windows
        for (const key of windows.keys()) {
          if (windows.size < MAX_RATE_KEYS) break;
          windows.delete(key);
        }
      }
      w = { start: t, count: 0 };
      windows.set(ip, w);
    }
    w.count++;

    const resetSec = Math.max(1, Math.ceil((w.start + windowMs - t) / 1000));
    const headers = {
      'RateLimit-Limit': String(limit),
      'RateLimit-Remaining': String(Math.max(0, limit - w.count)),
      'RateLimit-Reset': String(resetSec),
    };

    if (w.count > limit) {
      const h = { ...headers, 'Retry-After': String(resetSec) };
      if (group === 'mcp') return jsonRpcError(`Rate limit exceeded; retry in ${resetSec}s.`, 429, h);
      return c.json({ error: 'Too many requests', details: { retryAfterSec: resetSec } }, 429, h);
    }

    await next();
    // c.header copies a finalized response first (mutating c.res.headers is lost on @hono/node-server's
    // lightweight Response, and a fetched Response has immutable headers).
    for (const [k, v] of Object.entries(headers)) c.header(k, v);
  };

  return Object.assign(handler, { size: () => windows.size });
}

const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** `POST /api/projects/:id/import`: the one path with its own body cap (`importMaxBytes`). */
export const isImportRequest = (method: string, path: string): boolean =>
  method === 'POST' && /^\/api\/projects\/[^/]+\/import\/?$/.test(path);

/** Effective body cap of the import path: `max(maxBodyBytes, importMaxBytes)`, `0` (either) = unlimited. */
export const importBodyMax = (l: Pick<LimitsConfig, 'maxBodyBytes' | 'importMaxBytes'>): number =>
  l.maxBodyBytes === 0 || l.importMaxBytes === 0 ? 0 : Math.max(l.maxBodyBytes, l.importMaxBytes);

/**
 * Body size cap for `POST` / `PUT` / `PATCH` / `DELETE` (Hono `bodyLimit`): an oversized `Content-Length` is
 * rejected unread; a body without one (chunked) is read up to the cap and rejected as soon as it is crossed, so no
 * handler ever sees a truncated body. 413: REST `{error, details: {maxBytes}}`, `/mcp` JSON-RPC shaped.
 */
export function createBodyLimit(opts: { maxBytes: number; mcp: boolean; importMaxBytes?: number }): MiddlewareHandler {
  const capped = (maxBytes: number): MiddlewareHandler | null =>
    maxBytes > 0
      ? bodyLimit({
          maxSize: maxBytes,
          onError: (c) =>
            opts.mcp
              ? jsonRpcError(`Payload too large (max ${maxBytes} bytes).`, 413)
              : c.json({ error: 'Payload too large', details: { maxBytes } }, 413),
        })
      : null;
  const limit = capped(opts.maxBytes);
  // `POST /api/projects/:id/import` (REST only): its own cap (`importBodyMax`); undefined = the general one.
  const importLimit = opts.importMaxBytes === undefined ? limit : capped(opts.importMaxBytes);
  return async (c, next) => {
    if (BODYLESS_METHODS.has(c.req.method)) return next();
    const l = !opts.mcp && isImportRequest(c.req.method, c.req.path) ? importLimit : limit;
    return l ? l(c, next) : next();
  };
}
