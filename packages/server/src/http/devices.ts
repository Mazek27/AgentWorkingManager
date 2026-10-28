import {
  ApproveDeviceInput,
  CreateDeviceRequestInput,
  DEVICE_CLIENT_IP_HEADER,
  DEVICE_COOKIE,
  DEVICE_COOKIE_MAX_AGE_S,
  DEVICE_HOST_HEADER,
  DEVICE_REQUEST_COOKIE,
  DEVICE_REQUEST_COOKIE_MAX_AGE_S,
  DEVICE_SESSION_COOKIE,
  FORWARD_AUTH_DEVICE_HEADER,
  FORWARD_AUTH_USER_HEADER,
  UpdateDeviceInput,
} from '@awm/shared';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { type DeviceConfig, hostWithoutPort, isServiceHost, validRd } from '../auth/devices-config.js';
import { escapeHtml } from '../mail/templates.js';
import { cidrContains, isLoopbackAddress, normalizeIp } from '../net.js';
import type { DevicesService } from '../services/devices.js';
import { DEVICE_INVALID_CODE } from '../services/devices.js';
import { currentUser } from '../services/request-user.js';
import { isSecureRequest } from './client-ip.js';
import { parseBody } from './validate.js';

/** Path of the forward-auth endpoint (CONTRACT "Devices and forward-auth"). */
export const FORWARD_AUTH_PATH = '/api/forward-auth';
/** Path of the public device request API. */
export const DEVICE_REQUEST_PATH = '/api/devices/request';
/** The connect page / bounce on the portal host (not under `/api`). */
export const DEVICE_CONNECT_PATH = '/devices/connect';
/** Prefix the service-host proxy routes to the server (`/__awm/callback`). */
export const DEVICE_CALLBACK_PREFIX = '/__awm';

/**
 * The public device routes (CONTRACT "Devices and forward-auth"): `GET /api/forward-auth` and `GET` / `POST
 * /api/devices/request`. The auth guard lets them through without a credential and runs them anonymously.
 */
export function isPublicDeviceRequest(method: string, path: string): boolean {
  if (path === FORWARD_AUTH_PATH) return method === 'GET' || method === 'HEAD';
  if (path === DEVICE_REQUEST_PATH) return method === 'GET' || method === 'HEAD' || method === 'POST';
  return false;
}

/** What the device routes need of the client resolution (`createClientResolver`). */
export interface DeviceClientInfo {
  /** The resolved client IP (`'unknown'` without socket info). */
  clientIp: (c: Context) => string;
  /** Whether a resolved client IP is local (loopback or `AWM_LOCAL_PEERS`). */
  isLocalIp: (ip: string) => boolean;
}

export interface DeviceHttpDeps {
  devices: DevicesService;
  config: DeviceConfig;
  /** A server token is configured (`AWM_AUTH` on): approving then needs an admin user. */
  authRequired: boolean;
  client: DeviceClientInfo;
}

/** The last value of a comma-separated header (all instances), trimmed; undefined when absent / empty. */
const lastValue = (header: string | undefined) => header?.split(',').pop()?.trim() || undefined;

const bearerOf = (header: string | undefined) => header?.match(/^Bearer[ \t]+(\S+)[ \t]*$/i)?.[1];

/** The portal host: `AWM_DEVICE_PORTAL`, else the request's `Host`. */
const portalHostOf = (c: Context, cfg: DeviceConfig): string | undefined =>
  cfg.portal ?? c.req.header('host')?.toLowerCase();

/**
 * The original (service) host of a proxied request: `X-Awm-Host`, else the last `X-Forwarded-Host`, lowercased and
 * without port; undefined when missing, the portal host itself, or not under a device domain.
 */
export function originalHostOf(c: Context, cfg: DeviceConfig): string | undefined {
  const raw = c.req.header(DEVICE_HOST_HEADER) ?? lastValue(c.req.header('x-forwarded-host'));
  const host = hostWithoutPort(raw);
  return isServiceHost(cfg, host, portalHostOf(c, cfg)) ? host : undefined;
}

/** `X-Awm-Client-Ip` when it is an IP literal (canonical text), else undefined. */
const awmClientIp = (c: Context): string | undefined => {
  const v = lastValue(c.req.header(DEVICE_CLIENT_IP_HEADER));
  return v ? (normalizeIp(v) ?? undefined) : undefined;
};

/** `last_ip` for display: `X-Awm-Client-Ip`, else the resolved client IP (never used for access). */
function displayIp(c: Context, client: DeviceClientInfo): string | undefined {
  const ip = awmClientIp(c) ?? client.clientIp(c);
  return ip === 'unknown' ? undefined : ip;
}

/**
 * The real client address for the approval IP check: `X-Awm-Client-Ip` only when the resolved client IP is local
 * (loopback or `AWM_LOCAL_PEERS`, i.e. the request came through a proxy on the board host, reached through a trusted
 * `AWM_TRUST_PROXY` hop when there is one), else the resolved client IP. A LAN client that reaches the board directly
 * resolves to its own address, so a forged `X-Awm-Client-Ip` from it is ignored.
 */
export function realClientIp(c: Context, client: DeviceClientInfo): string {
  const ip = client.clientIp(c);
  if (ip !== 'unknown' && client.isLocalIp(ip)) return awmClientIp(c) ?? ip;
  return ip;
}

export const DEVICES_FORBIDDEN = 'Forbidden: only an admin can manage devices';

/**
 * The one place that decides who may manage devices (approve, reject, revoke, rename, delete, list):
 * - an identified user: only an `admin`;
 * - anonymous with a server token (`AWM_AUTH` on): nobody (a loopback / `AWM_LOCAL_PEERS` client is not enough:
 *   behind Docker every proxied request looks local);
 * - anonymous without a token (`AWM_AUTH=off`): when `AWM_DEVICE_ADMIN_IPS` is set, only a real client IP
 *   (`realClientIp`) that is loopback or in that list; unset = everyone who can open the board.
 */
export function createCanManageDevices(deps: Pick<DeviceHttpDeps, 'config' | 'authRequired' | 'client'>) {
  return function canManageDevices(c: Context): boolean {
    const user = currentUser();
    if (user !== null) return user.role === 'admin';
    if (deps.authRequired) return false;
    if (deps.config.adminIps.length === 0) return true;
    const ip = realClientIp(c, deps.client);
    if (ip === 'unknown') return false;
    return isLoopbackAddress(ip) || deps.config.adminIps.some((cidr) => cidrContains(cidr, ip));
  };
}

/** Header-safe text: every character outside printable ASCII is percent-encoded (UTF-8). */
const headerSafe = (v: string) => v.replace(/[^\x20-\x7e]/gu, (ch) => encodeURIComponent(ch));

const cookieOpts = (c: Context, maxAge: number) =>
  ({ httpOnly: true, sameSite: 'Lax', path: '/', maxAge, secure: isSecureRequest(c) }) as const;

const clearCookie = (c: Context, name: string) => deleteCookie(c, name, { path: '/', secure: isSecureRequest(c) });

/** Scheme of the original request at the service host: `X-Forwarded-Proto` (`https` or else `http`). */
const forwardedScheme = (c: Context) =>
  lastValue(c.req.header('x-forwarded-proto'))?.toLowerCase() === 'https' ? 'https' : 'http';

/** A browser navigation: `X-Forwarded-Method` GET / HEAD and an `Accept` that contains `text/html`. */
const isNavigation = (c: Context) => {
  const method = (c.req.header('x-forwarded-method') ?? '').toUpperCase();
  return (method === 'GET' || method === 'HEAD') && (c.req.header('accept') ?? '').includes('text/html');
};

/** The connect URL on the portal host that brings the browser back to `original` afterwards. */
function connectUrl(c: Context, cfg: DeviceConfig, scheme: string, original: string): string | undefined {
  const portal = portalHostOf(c, cfg);
  if (!portal) return undefined;
  return `${scheme}://${portal}${DEVICE_CONNECT_PATH}?rd=${encodeURIComponent(original)}`;
}

/**
 * `GET /api/forward-auth` (mounted at `/api/forward-auth`): Caddy `forward_auth`. 200 with `X-Awm-Device` /
 * `X-Awm-User`, 302 to the connect page for a browser navigation (or a session due for renewal), else 401. Never
 * sets a cookie, no IP-based allow.
 */
export function forwardAuthRoutes(deps: DeviceHttpDeps) {
  const app = new Hono();
  app.get('/', (c) => {
    c.header('Cache-Control', 'no-store');
    const host = originalHostOf(c, deps.config);
    const result = deps.devices.forwardAuth({
      bearer: bearerOf(c.req.header('authorization')),
      sessionCookie: getCookie(c, DEVICE_SESSION_COOKIE),
      host,
      ip: displayIp(c, deps.client),
    });
    const scheme = forwardedScheme(c);
    const bounce = () => {
      const uri = c.req.header('x-forwarded-uri') ?? '/';
      const path = uri.startsWith('/') ? uri : `/${uri}`;
      const url = host ? connectUrl(c, deps.config, scheme, `${scheme}://${host}${path}`) : undefined;
      return url ? c.redirect(url, 302) : undefined;
    };
    if (result.ok) {
      if (result.renew && isNavigation(c)) {
        const r = bounce();
        if (r) return r;
      }
      c.header(FORWARD_AUTH_DEVICE_HEADER, headerSafe(result.deviceName));
      if (result.userName !== null) c.header(FORWARD_AUTH_USER_HEADER, headerSafe(result.userName));
      return c.body(null, 200);
    }
    if (host && isNavigation(c)) {
      const r = bounce();
      if (r) return r;
    }
    return c.json({ error: 'Device not authorized' }, 401);
  });
  return app;
}

/**
 * `/api/devices` (mounted there): the public request API (`POST` / `GET /request`, anonymous, rate-limited in
 * `app.ts`) and the admin routes behind `canManageDevices`.
 */
export function deviceRoutes(deps: DeviceHttpDeps) {
  const app = new Hono();
  const { devices } = deps;
  const canManageDevices = createCanManageDevices(deps);

  // Public.
  app.post('/request', async (c) => {
    c.header('Cache-Control', 'no-store');
    const { name } = await parseBody(c, CreateDeviceRequestInput);
    const created = devices.createRequest({
      name,
      userAgent: c.req.header('user-agent'),
      ip: displayIp(c, deps.client),
      currentDeviceToken: getCookie(c, DEVICE_COOKIE),
    });
    setCookie(c, DEVICE_REQUEST_COOKIE, created.secret, cookieOpts(c, DEVICE_REQUEST_COOKIE_MAX_AGE_S));
    return c.json(created.state, 201);
  });

  app.get('/request', (c) => {
    c.header('Cache-Control', 'no-store');
    const polled = devices.pollRequest(getCookie(c, DEVICE_REQUEST_COOKIE));
    if (polled.token) setCookie(c, DEVICE_COOKIE, polled.token, cookieOpts(c, DEVICE_COOKIE_MAX_AGE_S));
    if (polled.clearRequestCookie) clearCookie(c, DEVICE_REQUEST_COOKIE);
    return c.json(polled.state);
  });

  // Admin.
  const guard: MiddlewareHandler = async (c, next) => {
    if (!canManageDevices(c)) return c.json({ error: DEVICES_FORBIDDEN }, 403);
    return next();
  };
  app.get('/', guard, (c) => c.json(devices.list()));
  app.post('/:id/approve', guard, async (c) => {
    // An empty body (no Content-Type) approves for the approving user.
    const input = c.req.header('content-type') ? await parseBody(c, ApproveDeviceInput) : {};
    return c.json(devices.approve(c.req.param('id'), input));
  });
  app.post('/:id/reject', guard, (c) => c.json(devices.reject(c.req.param('id'))));
  app.post('/:id/revoke', guard, (c) => c.json(devices.revoke(c.req.param('id'))));
  app.patch('/:id', guard, async (c) => {
    const { name } = await parseBody(c, UpdateDeviceInput);
    return c.json(devices.rename(c.req.param('id'), name));
  });
  app.delete('/:id', guard, (c) => {
    devices.remove(c.req.param('id'));
    return c.body(null, 204);
  });
  app.delete('/:id/sessions/:sessionId', guard, (c) =>
    c.json(devices.revokeSession(c.req.param('id'), c.req.param('sessionId'))),
  );
  return app;
}

const invalidCodePage = (rd: URL) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AWM device</title></head>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">
<h1>${escapeHtml(DEVICE_INVALID_CODE)}</h1>
<p><a href="${escapeHtml(rd.href)}">Continue to ${escapeHtml(rd.host)}</a></p>
</body></html>`;

/**
 * Routes at the app root (not under `/api`, so no auth guard; the Host guard applies): `GET /devices/connect` (the
 * bounce for a registered device, else the SPA via `next()`) and `GET /__awm/callback` (sets the host session
 * cookie); every other `/__awm/*` path answers 404.
 */
export function devicePortalRoutes(deps: DeviceHttpDeps) {
  const app = new Hono();
  const { devices, config } = deps;

  app.get(DEVICE_CONNECT_PATH, async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const rdParam = c.req.query('rd');
    let rd: URL | null = null;
    if (rdParam !== undefined) {
      rd = validRd(config, rdParam, portalHostOf(c, config));
      if (!rd) return c.text('Invalid rd: expected an http(s) URL of a service host', 400);
    }
    const token = getCookie(c, DEVICE_COOKIE);
    const device = token ? devices.approvedByToken(token) : undefined;
    if (device && token) {
      setCookie(c, DEVICE_COOKIE, token, cookieOpts(c, DEVICE_COOKIE_MAX_AGE_S));
      devices.touch(device.id, displayIp(c, deps.client));
      if (rd) {
        const code = devices.mintCode(device.id, rd.hostname.toLowerCase(), rd.href);
        c.header('Referrer-Policy', 'no-referrer');
        return c.redirect(
          `${rd.protocol}//${rd.host}${DEVICE_CALLBACK_PREFIX}/callback?code=${encodeURIComponent(code)}&rd=${encodeURIComponent(rd.href)}`,
          302,
        );
      }
    } else if (token && devices.isStaleToken(token)) {
      clearCookie(c, DEVICE_COOKIE);
    }
    // The web app renders the connect page (name form, waiting, "Device connected").
    return next();
  });

  app.get(`${DEVICE_CALLBACK_PREFIX}/callback`, (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    const host = originalHostOf(c, config);
    if (!host) return c.text('Missing or invalid original host', 400);
    const rd = validRd(config, c.req.query('rd'), portalHostOf(c, config));
    if (!rd || rd.hostname.toLowerCase() !== host) return c.text('Invalid rd', 400);
    const token = devices.consumeCode(c.req.query('code'), host, rd.href, displayIp(c, deps.client));
    if (!token) return c.html(invalidCodePage(rd), 400);
    setCookie(c, DEVICE_SESSION_COOKIE, token, cookieOpts(c, DEVICE_COOKIE_MAX_AGE_S));
    return c.redirect(rd.href, 302);
  });

  app.all(`${DEVICE_CALLBACK_PREFIX}/*`, (c) => c.json({ error: 'Not found' }, 404));
  app.all(DEVICE_CALLBACK_PREFIX, (c) => c.json({ error: 'Not found' }, 404));
  return app;
}
