import { Hono } from 'hono';
import type { Services } from '../../services/index.js';

export function agentRoutes(s: Services) {
  const app = new Hono();
  app.get('/', (c) => c.json(s.agents.list()));
  return app;
}
