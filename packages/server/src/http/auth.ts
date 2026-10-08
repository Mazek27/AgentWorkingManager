import { createHash, timingSafeEqual } from 'node:crypto';
import { getConnInfo } from '@hono/node-server/conninfo';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { AUTH_COOKIE, AUTH_COOKIE_MAX_AGE_S, AuthLoginInput } from '@awm/shared';
import type { AuthConfig } from '../auth/config.js';
import { isLoopbackAddress } from '../net.js';
import { isHealthRequest } from './routes/meta.js';
import { parseBody } from './validate.js';

export type LoopbackPeerCheck = (c: Context) => boolean;

/** True when the TCP peer is a loopback address; false when it is unknown (e.g. `app.request` in tests). */
export const isLoopbackPeer: LoopbackPeerCheck = (c) => {
  try {
    const address = getConnInfo(c).remote.address;
    return address ? isLoopbackAddress(address) : false;
  } catch {
    return false;
  }
};

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** Constant-time comparison of a presented token with the expected digest (any lengths). */
function tokenMatches(presented: string, expected: Buffer): boolean {
  return timingSafeEqual(digest(presented), expected);
}

/** The token of an `Authorization: Bearer <token>` header (undefined when absent or empty). */
function bearerToken(header: string | undefined): string | undefined {
  const m = header?.match(/^Bearer[ \t]+(\S+)[ \t]*$/i);
  return m?.[1];
}

function unauthorized(c: Context, error = 'Unauthorized') {
  c.header('WWW-Authenticate', 'Bearer realm="awm"');
  return c.json({ error }, 401);
}

/**
 * Token check for `/api/*` and `/mcp` (CONTRACT "Authentication"); a no-op without a token. Passes `OPTIONS`,
 * `POST /api/auth`, `GET /api/health` and (unless `requireLoopback`) loopback peers. Accepts `Authorization: Bearer <token>`, and on
 * `/api/*` also the `awm_token` cookie. Anything else -> 401 `{error: 'Unauthorized'}` + `WWW-Authenticate`.
 */
export function createAuthGuard(cfg: AuthConfig, opts: { isLoopbackPeer?: LoopbackPeerCheck } = {}): MiddlewareHandler {
  if (cfg.token === null) return async (_c, next) => next();
  const expected = digest(cfg.token);
  const loopbackPeer = opts.isLoopbackPeer ?? isLoopbackPeer;
  return async (c, next) => {
    if (c.req.method === 'OPTIONS') return next();
    const p = c.req.path;
    if (p === '/api/auth' && c.req.method === 'POST') return next();
    if (isHealthRequest(c.req.method, p)) return next();
    if (!cfg.requireLoopback && loopbackPeer(c)) return next();
    const presented = bearerToken(c.req.header('authorization')) ?? (p.startsWith('/api/') ? getCookie(c, AUTH_COOKIE) : undefined);
    if (presented !== undefined && tokenMatches(presented, expected)) return next();
    return unauthorized(c);
  };
}

/**
 * `POST /api/auth {token}`: a correct token -> 204 + the HttpOnly `awm_token` cookie (SameSite=Strict, Path=/api,
 * 30 days; `Secure` on https); a wrong one -> 401; auth off -> 404. Lets the browser's EventSource authenticate.
 */
export function authRoutes(cfg: AuthConfig) {
  const app = new Hono();
  const expected = cfg.token === null ? null : digest(cfg.token);
  app.post('/', async (c) => {
    if (expected === null || cfg.token === null) return c.json({ error: 'Authentication is not enabled on this server' }, 404);
    const { token } = await parseBody(c, AuthLoginInput);
    if (!tokenMatches(token.trim(), expected)) return unauthorized(c, 'Invalid token');
    setCookie(c, AUTH_COOKIE, cfg.token, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/api',
      maxAge: AUTH_COOKIE_MAX_AGE_S,
      secure: new URL(c.req.url).protocol === 'https:',
    });
    return c.body(null, 204);
  });
  return app;
}
