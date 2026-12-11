import { createHash, timingSafeEqual } from 'node:crypto';
import { AUTH_COOKIE, AUTH_COOKIE_MAX_AGE_S, AuthLoginInput, type AuthMe, type User } from '@awm/shared';
import { getConnInfo } from '@hono/node-server/conninfo';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AuthConfig } from '../auth/config.js';
import { isLoopbackAddress } from '../net.js';
import type { InvitesService } from '../services/invites.js';
import { currentUser, runAsUser } from '../services/request-user.js';
import { maskUser, type UsersService } from '../services/users.js';
import { AGENT_HEADER } from './actor.js';
import { rememberBearerAgentCredential, splitBearerAgentCredential } from './agent-credentials.js';
import { isSecureRequest } from './client-ip.js';
import { isWebSocketUpgrade } from './csrf.js';
import { isPublicDeviceRequest } from './devices.js';
import { isHealthRequest } from './routes/meta.js';
import { parseBody } from './validate.js';

/** Path of the WebSocket endpoint (CONTRACT "WebSocket"). */
export const WS_PATH = '/api/ws';

const isWsUpgrade = (c: Context) =>
  c.req.method === 'GET' && c.req.path === WS_PATH && isWebSocketUpgrade(c.req.header('upgrade'));

/** WebSocket upgrades that failed authentication (the WS route closes them with 4401 after the handshake). */
const deferredUnauthorized = new WeakSet<Request>();

/** True when the auth guard let this WebSocket upgrade through unauthenticated (close it with WS_CLOSE_UNAUTHORIZED). */
export const isUnauthorizedUpgrade = (c: Context): boolean => deferredUnauthorized.has(c.req.raw);

/** User-identified WebSocket upgrades that would also pass anonymously (no server token, or an allowed loopback peer). */
const anonymousFallback = new WeakSet<Request>();

/**
 * True when this WebSocket upgrade was identified as a user but would pass the guard without that credential too (no
 * server token, or a loopback peer without `requireLoopback`): a later revoked credential makes the socket anonymous,
 * as the same request over REST would be, instead of closing it with 4401.
 */
export const isAnonymousFallbackUpgrade = (c: Context): boolean => anonymousFallback.has(c.req.raw);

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

/** Requests whose peer is local (loopback / `AWM_LOCAL_PEERS`), recorded by the auth guard. */
const localRequests = new WeakSet<Request>();

/** True when this request came from a local peer (the owner on the board host); false for an unknown peer. */
export const isLocalRequest = (c: Context): boolean => localRequests.has(c.req.raw);

/**
 * Admin-only actions that reach agent machines or LAN hosts (gate commands, remote import): an admin user, or, with no
 * identified user (auth off / token only), only a local peer. Never an agent request.
 */
export function canAdminRequest(c: Context): boolean {
  if (c.req.header(AGENT_HEADER)?.trim()) return false;
  const user = currentUser();
  return user === null ? isLocalRequest(c) : user.role === 'admin';
}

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

/** The token part of a Bearer value `<token>.<agentId>.<secret>` the guard split (CONTRACT "Agent credentials"). */
const splitBearerTokens = new WeakMap<Request, string>();

/**
 * The credential a request presents for user identification: the `Authorization: Bearer` token (without an agent
 * credential suffix the guard split off), else (on `/api/*` only) the `awm_token` cookie; undefined when neither.
 * Never log or echo it.
 */
export function presentedCredential(c: Context): string | undefined {
  const split = splitBearerTokens.get(c.req.raw);
  if (split !== undefined) return split;
  return (
    bearerToken(c.req.header('authorization')) ??
    (c.req.path.startsWith('/api/') ? getCookie(c, AUTH_COOKIE) : undefined)
  );
}

function unauthorized(c: Context, error = 'Unauthorized') {
  c.header('WWW-Authenticate', 'Bearer realm="awm"');
  return c.json({ error }, 401);
}

/** What the guard needs of the users service (CONTRACT "Users"). */
export type UserAuthenticator = Pick<UsersService, 'authenticate' | 'hasActiveUsers' | 'get'>;

const READ_METHODS = new Set(['GET', 'HEAD']);

const PUBLIC_INVITE_PREVIEW = /^\/api\/invites\/[^/]+$/;
const PUBLIC_INVITE_ACCEPT = /^\/api\/invites\/[^/]+\/accept$/;

/**
 * The two public invite routes (CONTRACT "Invites"): `GET /api/invites/:token` (preview) and
 * `POST /api/invites/:token/accept`. `GET /api/invites` and `POST /api/invites` (list / create) are not public.
 */
export function isPublicInviteRequest(method: string, path: string): boolean {
  return (
    (method === 'GET' && PUBLIC_INVITE_PREVIEW.test(path)) || (method === 'POST' && PUBLIC_INVITE_ACCEPT.test(path))
  );
}

/**
 * Guard of `GET /metrics`: `Authorization: Bearer <metricsToken>` (constant-time compare) passes; anything else goes
 * through `authGuard` (server token, user token, loopback peer unless `requireLoopback`; else 401 + `WWW-Authenticate`).
 * The metrics token grants nothing but this one read-only route. Never log or echo it.
 */
export function createMetricsGuard(
  metricsToken: string | null | undefined,
  authGuard: MiddlewareHandler,
): MiddlewareHandler {
  const expected = metricsToken ? digest(metricsToken) : null;
  return async (c, next) => {
    const presented = bearerToken(c.req.header('authorization'));
    if (expected !== null && presented !== undefined && tokenMatches(presented, expected)) return next();
    return authGuard(c, next);
  };
}

/** True for the requests a `viewer` may not make: writes on `/api/*` (except `/api/auth`, `/api/push`, `/api/me`, task watch) and anything on `/mcp`. */
function viewerForbidden(method: string, path: string): boolean {
  if (path === '/mcp' || path.startsWith('/mcp/')) return true;
  if (path === '/api/auth' || path.startsWith('/api/auth/')) return false;
  // A browser's own push subscription is a personal setting, not a board write (CONTRACT "Web Push").
  if (path.startsWith('/api/push/')) return false;
  // So are watching a task and the user's notification feed / settings (CONTRACT "Watchers and notifications").
  if (path.startsWith('/api/me/')) return false;
  if ((method === 'PUT' || method === 'DELETE') && /^\/api\/tasks\/[^/]+\/watch$/.test(path)) return false;
  return path.startsWith('/api/') && !READ_METHODS.has(method) && method !== 'OPTIONS';
}

/**
 * Token check and user identification for `/api/*` and `/mcp` (CONTRACT "Authentication", "Users"). A credential
 * (`Authorization: Bearer <token>`, on `/api/*` also the `awm_token` cookie) that belongs to an active user identifies
 * that user: the rest of the request runs as it (`runAsUser`), and a `viewer` gets 403 on writes and on `/mcp`.
 * With a server token, a request passes only with the server token, a user token, as `OPTIONS`, `POST /api/auth`,
 * `GET /api/health`, or (unless `requireLoopback`) from a loopback peer; anything else -> 401 + `WWW-Authenticate`
 * (a WebSocket upgrade of `GET /api/ws` instead passes anonymously, marked for a 4401 close: `isUnauthorizedUpgrade`).
 * Without a server token every request passes and an unknown credential is ignored (anonymous).
 * The public invite routes (`isPublicInviteRequest`) and the public device routes (`isPublicDeviceRequest`) always pass
 * and run anonymously, whatever credential they carry.
 */
export function createAuthGuard(
  cfg: AuthConfig,
  opts: { isLoopbackPeer?: LoopbackPeerCheck; users?: UserAuthenticator } = {},
): MiddlewareHandler {
  const expected = cfg.token === null ? null : digest(cfg.token);
  const loopbackPeer = opts.isLoopbackPeer ?? isLoopbackPeer;
  return async (c, next) => {
    if (c.req.method === 'OPTIONS') return next();
    if (loopbackPeer(c)) localRequests.add(c.req.raw);
    const p = c.req.path;
    // An invitee has no credential yet; a stale cookie of another user must not change who accepts.
    if (isPublicInviteRequest(c.req.method, p)) return runAsUser(null, () => next());
    // Forward-auth authenticates the device itself; a device request has no credential yet (CONTRACT "Devices and
    // forward-auth"). Both always run anonymously.
    if (isPublicDeviceRequest(c.req.method, p)) return runAsUser(null, () => next());
    let presented = presentedCredential(c);
    let user = presented !== undefined && opts.users ? opts.users.authenticate(presented) : null;
    // `Bearer <token>.<agentId>.<secret>` (CONTRACT "Agent credentials"): only when the whole value is no token (tokens
    // may contain `.`), the agent credential is split off from the right and the rest is checked as the token.
    const bearer = bearerToken(c.req.header('authorization'));
    if (bearer !== undefined && user === null && !(expected !== null && tokenMatches(bearer, expected))) {
      const split = splitBearerAgentCredential(bearer);
      if (split) {
        splitBearerTokens.set(c.req.raw, split.token);
        rememberBearerAgentCredential(c, { agentId: split.agentId, secret: split.secret });
        presented = split.token;
        user = opts.users ? opts.users.authenticate(split.token) : null;
      }
    }
    if (expected !== null && user === null) {
      const open =
        (p === '/api/auth' && c.req.method === 'POST') ||
        isHealthRequest(c.req.method, p) ||
        (!cfg.requireLoopback && loopbackPeer(c)) ||
        (presented !== undefined && tokenMatches(presented, expected));
      if (!open) {
        // A browser cannot read the HTTP status of a failed WebSocket handshake: let the upgrade through anonymously
        // and mark it, so the socket is closed with WS_CLOSE_UNAUTHORIZED (4401) right after it opens.
        if (!isWsUpgrade(c)) return unauthorized(c);
        deferredUnauthorized.add(c.req.raw);
        return runAsUser(null, () => next());
      }
    }
    if (user !== null && isWsUpgrade(c) && (expected === null || (!cfg.requireLoopback && loopbackPeer(c)))) {
      anonymousFallback.add(c.req.raw);
    }
    if (user?.role === 'viewer' && viewerForbidden(c.req.method, p)) {
      return c.json({ error: 'Forbidden: viewers have read-only access' }, 403);
    }
    if (user !== null) c.set('userId', user.id); // for the access log (http/request-id.ts)
    return runAsUser(user, () => next());
  };
}

/** 403 unless the request may manage users: an admin, or an anonymous request that passed the guard (the local owner). */
export function canManageUsers(): boolean {
  const user = currentUser();
  return user === null || user.role === 'admin';
}

const maskedUser = (u: User | null): User | null => (u ? maskUser(u, currentUser()) : null);

/** Sets the HttpOnly `awm_token` cookie (SameSite=Strict, Path=/api, 30 days; `Secure` on https). */
export function setAuthCookie(c: Context, value: string): void {
  setCookie(c, AUTH_COOKIE, value, {
    httpOnly: true,
    sameSite: 'Strict',
    path: '/api',
    maxAge: AUTH_COOKIE_MAX_AGE_S,
    secure: isSecureRequest(c),
  });
}

/**
 * `POST /api/auth {token}`: the server token or an active user's token -> 204 + the HttpOnly `awm_token` cookie
 * (SameSite=Strict, Path=/api, 30 days; `Secure` on https); a wrong one -> 401; neither a server token nor any user
 * -> 404. Lets the browser's WebSocket authenticate. `DELETE /api/auth` clears the cookie (sign out).
 * `GET /api/auth/me` -> the signed-in user (AuthMe); `canInvite` from the invites service (false without it).
 */
export function authRoutes(cfg: AuthConfig, users?: UserAuthenticator, invites?: Pick<InvitesService, 'canInvite'>) {
  const app = new Hono();
  const expected = cfg.token === null ? null : digest(cfg.token);
  app.post('/', async (c) => {
    if (expected === null && !users?.hasActiveUsers())
      return c.json({ error: 'Authentication is not enabled on this server' }, 404);
    const { token } = await parseBody(c, AuthLoginInput);
    const value = token.trim();
    const ok = (expected !== null && tokenMatches(value, expected)) || (users?.authenticate(value) ?? null) !== null;
    if (!ok) return unauthorized(c, 'Invalid token');
    setAuthCookie(c, value);
    return c.body(null, 204);
  });
  app.delete('/', (c) => {
    deleteCookie(c, AUTH_COOKIE, { path: '/api', secure: isSecureRequest(c) });
    return c.body(null, 204);
  });
  app.get('/me', (c) => {
    const current = currentUser();
    const me: AuthMe = {
      user: current && users ? maskedUser(users.get(current.id)) : null,
      authRequired: expected !== null,
      canManageUsers: canManageUsers(),
      canInvite: invites?.canInvite() ?? false,
    };
    return c.json(me);
  });
  return app;
}
