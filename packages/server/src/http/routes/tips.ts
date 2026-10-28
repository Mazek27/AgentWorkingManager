import { Hono } from 'hono';
import { z } from 'zod';
import type { Services } from '../../services/index.js';
import { parseQuery } from '../validate.js';

/** `?days=N` of the tips lists: 1..90 reports (default 14). */
export const TipsQuery = z.object({ days: z.coerce.number().int().min(1).max(90).optional() });

/**
 * `GET /api/tips[?days=N]`: the all-projects Features tips reports, newest day first (read-only). The report spans
 * every project, so a user who does not see all of them gets an empty list.
 */
export function tipsRoutes(s: Services) {
  const app = new Hono();
  app.get('/', (c) => {
    const { days } = parseQuery(c, TipsQuery);
    if (s.access.visibleProjectIds() !== '*') return c.json({ reports: [] });
    return c.json({ reports: s.tips.list(null, days === undefined ? {} : { days }) });
  });
  return app;
}
