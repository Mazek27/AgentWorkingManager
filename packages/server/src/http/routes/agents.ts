import { ListAgentsQuery, RegisterAgentInput } from '@awm/shared';
import { Hono } from 'hono';
import { registerAgentResult, type Services } from '../../services/index.js';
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
