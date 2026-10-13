import { Hono } from 'hono';
import type { Services } from '../../services/index.js';

/** `GET /api/overview`: cross-project attention list (read-only). */
export function overviewRoutes(s: Services) {
  const app = new Hono();
  app.get('/', (c) => c.json(s.overview.get(Date.now(), s.access.visibleProjectIds())));
  return app;
}
