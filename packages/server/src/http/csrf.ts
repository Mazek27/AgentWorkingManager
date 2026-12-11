import type { MiddlewareHandler } from 'hono';

const UNSAFE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
/** The Vite dev server; only trusted outside production (the Docker image sets NODE_ENV=production). */
export const DEV_ORIGINS: string[] =
  process.env.NODE_ENV === 'production' ? [] : ['http://localhost:5173', 'http://127.0.0.1:5173'];

/** True for the `Upgrade` header of a WebSocket handshake. */
export const isWebSocketUpgrade = (upgrade: string | undefined): boolean => upgrade?.toLowerCase() === 'websocket';

export interface OriginGuardOptions {
  port: number;
  /** Additional hostnames (without port) that may be used to reach the server, e.g. a non-loopback bind address. */
  extraHosts?: string[];
}

/**
 * DNS-rebinding / CSRF guards built on a static allowlist (never derived from the request itself).
 * - hostGuard: every request must carry an allowed `Host` header.
 * - originGuard: state-changing requests and WebSocket upgrades (`GET /api/ws`, cross-site WebSocket hijacking) with an
 *   `Origin` header must come from an allowed host or the Vite dev server. Requests without Origin (curl, MCP clients) pass.
 */
export function createOriginGuards(opts: OriginGuardOptions): {
  hostGuard: MiddlewareHandler;
  originGuard: MiddlewareHandler;
} {
  const bare = ['localhost', '127.0.0.1', '[::1]', ...(opts.extraHosts ?? []).map((h) => h.toLowerCase())];
  const hosts = new Set(bare.flatMap((h) => [h, `${h}:${opts.port}`]));
  const origins = new Set([...DEV_ORIGINS, ...[...hosts].flatMap((h) => [`http://${h}`, `https://${h}`])]);

  const hostGuard: MiddlewareHandler = async (c, next) => {
    const host = c.req.header('host')?.toLowerCase();
    if (host === undefined || !hosts.has(host)) return c.json({ error: 'Forbidden host' }, 403);
    return next();
  };

  const originGuard: MiddlewareHandler = async (c, next) => {
    if (!UNSAFE_METHODS.has(c.req.method) && !isWebSocketUpgrade(c.req.header('upgrade'))) return next();
    const origin = c.req.header('origin');
    if (origin === undefined) return next();
    if (origins.has(origin.toLowerCase())) return next();
    return c.json({ error: 'Forbidden origin' }, 403);
  };

  return { hostGuard, originGuard };
}
