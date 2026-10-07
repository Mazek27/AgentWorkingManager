import type { MiddlewareHandler } from 'hono';

const UNSAFE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

/**
 * CSRF / DNS-rebinding guard for state-changing /api requests.
 * Requests without an Origin header (curl, non-browser clients) pass; browsers always send one on
 * cross-site writes, and it must be the server's own origin or the Vite dev server.
 */
export const csrfGuard: MiddlewareHandler = async (c, next) => {
  if (!UNSAFE_METHODS.has(c.req.method)) return next();
  const origin = c.req.header('origin');
  if (origin === undefined) return next();

  const host = c.req.header('host') ?? new URL(c.req.url).host;
  const own = [`http://${host}`, `https://${host}`];
  if (own.includes(origin) || DEV_ORIGINS.includes(origin)) return next();
  return c.json({ error: 'Forbidden origin' }, 403);
};
