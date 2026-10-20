import type { Context, MiddlewareHandler } from 'hono';
import { AGENT_SECRET_HEADER, AGENT_SECRET_RE, splitAgentCredential } from '@awm/shared';
import { type PresentedAgentCredential, runWithAgentRequest } from '../services/agent-credentials.js';
import { AGENT_HEADER } from './actor.js';

/**
 * `<token>.<agentId>.<secret>` of an `Authorization: Bearer` value (CONTRACT "Agent credentials"), split from the right:
 * the agent id is a nanoid (no `.`), the secret 22 base64url characters; the token may contain `.` itself. Null when
 * the value has no such suffix.
 */
export function splitBearerAgentCredential(value: string): { token: string; agentId: string; secret: string } | null {
  const m = /^(.+)\.([A-Za-z0-9_-]{1,64})\.([A-Za-z0-9_-]+)$/.exec(value);
  if (!m || !AGENT_SECRET_RE.test(m[3]!)) return null;
  return { token: m[1]!, agentId: m[2]!, secret: m[3]! };
}

/** Agent credentials the auth guard found in a Bearer suffix, per request (read by `agentCredentialsMiddleware`). */
const bearerCredentials = new WeakMap<Request, { agentId: string; secret: string }>();

/** Remembers the agent credential of the request's Bearer value (the auth guard calls it after splitting). */
export function rememberBearerAgentCredential(c: Context, cred: { agentId: string; secret: string }): void {
  bearerCredentials.set(c.req.raw, cred);
}

/**
 * The agent credentials a request presents: `x-awm-agent-secret` (for whichever agent the request acts as), the
 * compound `x-awm-agent-id: <agentId>.<secret>`, and the Bearer suffix `<token>.<agentId>.<secret>`.
 */
export function presentedFrom(c: Context): PresentedAgentCredential[] {
  const out: PresentedAgentCredential[] = [];
  const secret = c.req.header(AGENT_SECRET_HEADER)?.trim();
  if (secret) out.push({ secret, source: 'header' });
  const id = c.req.header(AGENT_HEADER)?.trim();
  const compound = id ? splitAgentCredential(id) : null;
  if (compound) out.push({ ...compound, source: 'agent-header' });
  const bearer = bearerCredentials.get(c.req.raw);
  if (bearer) out.push({ ...bearer, source: 'bearer' });
  return out;
}

/**
 * Runs the rest of an `/api/*` or `/mcp` request with its presented agent credentials and client IP in request scope
 * (`services/agent-credentials.ts`), so REST routes, the MCP tools and registration see them. Mounted after the auth
 * guard (which splits the Bearer suffix).
 */
export function agentCredentialsMiddleware(opts: { clientIp?: (c: Context) => string } = {}): MiddlewareHandler {
  return async (c, next) => {
    let ip: string | undefined;
    try {
      ip = opts.clientIp?.(c);
    } catch {
      ip = undefined;
    }
    return runWithAgentRequest({ credentials: presentedFrom(c), ...(ip ? { ip } : {}) }, () => next());
  };
}
