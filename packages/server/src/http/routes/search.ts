import { Hono } from 'hono';
import { SearchQuery } from '@awm/shared';
import type { Services } from '../../services/index.js';
import { parseQuery } from '../validate.js';

/** `GET /api/search?q=&limit=&projectId=`: full-text search across projects (CONTRACT "Search"); read-only. */
export function searchRoutes(s: Services) {
  const app = new Hono();
  app.get('/', (c) => c.json(s.search.search(parseQuery(c, SearchQuery), s.access.visibleProjectIds())));
  return app;
}
