import { ListAgentsQuery, RegisterAgentInput, UpdateAgentInput } from '@awm/shared';
import { Hono } from 'hono';
import { registerAgentResult, type Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody, parseQuery } from '../validate.js';

export function agentRoutes(s: Services) {
  const app = new Hono();
  /** Removed agents (CONTRACT "Agent cleanup") only with `?includeRemoved=true`. */
  app.get('/', (c) => {
    const { includeRemoved } = parseQuery(c, ListAgentsQuery);
    return c.json(s.agents.list(undefined, { includeRemoved }));
  });
  /** Register (plugin hooks): same input and result as the MCP register_agent tool; idempotent per name+project. */
  app.post('/register', async (c) => {
    const input = await parseBody(c, RegisterAgentInput);
    return c.json(registerAgentResult(s.agents.register(input), input.protocolVersion));
  });
  /**
   * Sets or clears (`role: null`) the agent's role (CONTRACT "Agent roles"); attributed to the `x-awm-agent-id` agent,
   * else the UI. 404 unknown agent, 400 invalid body.
   */
  app.patch('/:id', async (c) => {
    const { role } = await parseBody(c, UpdateAgentInput);
    const id = c.req.param('id');
    // `paused` is handled by the pause/stop service step; until then only `role` changes anything.
    return c.json(role === undefined ? s.agents.mustGet(id) : s.agents.updateRole(id, role, actorFrom(c, s)?.agentId));
  });
  /**
   * Heartbeat (plugin hooks): refreshes lastSeenAt and resumes a stale agent; restores a removed one only while it
   * holds an open task (CONTRACT "Agent cleanup"). 404 for unknown ids.
   */
  app.post('/:id/heartbeat', (c) => {
    s.agents.heartbeat(c.req.param('id'));
    return c.body(null, 204);
  });
  /** Inbox summary for hooks: unread count and newest unread message. Does not mark anything read. */
  app.get('/:id/inbox', (c) => c.json(s.messages.inbox(c.req.param('id'))));
  return app;
}
