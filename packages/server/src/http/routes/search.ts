import { SearchQuery } from '@awm/shared';
import { Hono } from 'hono';
import type { Services } from '../../services/index.js';
import { parseQuery } from '../validate.js';

/**
 * `GET /api/search?q=&limit=&projectId=&mode=fts|hybrid&kinds=`: search across projects (CONTRACT "Search"); read-only.
 * `mode=hybrid` adds semantic search and falls back to full-text when no query vector is available.
 */
export function searchRoutes(s: Services) {
  const app = new Hono();
  app.get('/', async (c) => {
    const query = parseQuery(c, SearchQuery);
    const visible = s.access.visibleProjectIds();
    return c.json(
      query.mode === 'hybrid' ? await s.search.searchHybrid(query, visible) : s.search.search(query, visible),
    );
  });
  return app;
}
