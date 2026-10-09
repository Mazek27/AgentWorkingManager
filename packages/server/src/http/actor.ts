import type { Context } from 'hono';
import type { Actor, Services } from '../services/index.js';
import { ORIGINAL_TIMESTAMP_HEADER } from './original-time.js';

export const AGENT_HEADER = 'x-awm-agent-id';

/**
 * Resolves the acting agent from the `x-awm-agent-id` header (CONTRACT "Agent attribution from REST").
 * Unknown or missing ids yield `undefined`, i.e. the change is attributed to the UI. A request that also carries
 * `x-awm-original-timestamp` (valid or not) is a replayed hook write: `replayed: true`, so task and subtask writes
 * do not refresh the agent's liveness.
 */
export function actorFrom(c: Context, s: Services): Actor {
  const id = c.req.header(AGENT_HEADER)?.trim();
  if (!id || !s.agents.get(id)) return undefined;
  return c.req.header(ORIGINAL_TIMESTAMP_HEADER) !== undefined ? { agentId: id, replayed: true } : { agentId: id };
}
