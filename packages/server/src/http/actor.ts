import type { Context } from 'hono';
import { plainAgentId } from '@awm/shared';
import type { Actor, Services } from '../services/index.js';
import { ORIGINAL_TIMESTAMP_HEADER } from './original-time.js';

export const AGENT_HEADER = 'x-awm-agent-id';

/**
 * The plain agent id of the `x-awm-agent-id` header, trimmed: a compound `<agentId>.<secret>` (CONTRACT "Agent
 * credentials") is reduced to the id (its secret is picked up by the agent-credentials middleware). Undefined when
 * the header is absent or empty.
 */
export function headerAgentId(c: Context): string | undefined {
  const raw = c.req.header(AGENT_HEADER)?.trim();
  return raw ? plainAgentId(raw) : undefined;
}

/** Agent ids already verified for a request (actorFrom may run more than once per request). */
const verified = new WeakMap<Request, Set<string>>();

/**
 * Verifies `agentId` as the acting agent of this REST request (CONTRACT "Agent credentials"): counts / logs the outcome
 * and, with `AWM_AGENT_AUTH=on`, throws ForbiddenError (403) unless the request presents the agent's valid secret.
 * Once per request and agent. Unknown agents are not verified.
 */
export function verifyActingAgent(c: Context, s: Pick<Services, 'agentAuth'>, agentId: string): void {
  const seen = verified.get(c.req.raw) ?? new Set<string>();
  if (seen.has(agentId)) return;
  s.agentAuth.enforce(agentId, { transport: 'rest', route: `${c.req.method} ${c.req.path}` });
  seen.add(agentId);
  verified.set(c.req.raw, seen);
}

/**
 * Resolves the acting agent from the `x-awm-agent-id` header (CONTRACT "Agent attribution from REST").
 * Unknown or missing ids yield `undefined`, i.e. the change is attributed to the UI. A known agent is verified
 * (`verifyActingAgent`). A request that also carries `x-awm-original-timestamp` (valid or not) is a replayed hook
 * write: `replayed: true`, so task and subtask writes do not refresh the agent's liveness.
 */
export function actorFrom(c: Context, s: Services): Actor {
  const id = headerAgentId(c);
  if (!id || !s.agents.get(id)) return undefined;
  verifyActingAgent(c, s, id);
  return c.req.header(ORIGINAL_TIMESTAMP_HEADER) !== undefined ? { agentId: id, replayed: true } : { agentId: id };
}
