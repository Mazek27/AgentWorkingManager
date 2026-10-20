import { OverviewQuerySchema } from '@awm/shared';
import { Hono } from 'hono';
import type { Services } from '../../services/index.js';
import { summarizeOverview } from '../../services/overview.js';
import { parseQuery } from '../validate.js';

/** `GET /api/overview[?view=summary]`: cross-project attention list (read-only). */
export function overviewRoutes(s: Services) {
  const app = new Hono();
  app.get('/', (c) => {
    const { view } = parseQuery(c, OverviewQuerySchema);
    const overview = s.overview.get(Date.now(), s.access.visibleProjectIds());
    return c.json(view === 'summary' ? summarizeOverview(overview) : overview);
  });
  return app;
}
