import { Hono } from 'hono';
import type { Services } from '../../services/index.js';

export function agentRoutes(s: Services) {
  const app = new Hono();
  app.get('/', (c) => c.json(s.agents.list()));
  /** Heartbeat (plugin hooks): refreshes lastSeenAt and resumes a stale agent. 404 for unknown ids. */
  app.post('/:id/heartbeat', (c) => {
    s.agents.heartbeat(c.req.param('id'));
    return c.body(null, 204);
  });
  return app;
}
