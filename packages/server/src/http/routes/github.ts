import { Hono } from 'hono';
import { ImportGithubIssuesInput, ListGithubIssuesQuery } from '@awm/shared';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody, parseQuery } from '../validate.js';

/**
 * GitHub issue import / export (CONTRACT "GitHub integration"), mounted on `/api`. Calls that reach GitHub fail
 * with 503 when the integration is disabled (non-loopback bind) or has no token, 502 on upstream errors.
 */
export function githubRoutes(s: Services) {
  const app = new Hono();

  /** Availability and token source; never the token. */
  app.get('/github/status', async (c) => c.json(await s.github.status()));

  app.get('/projects/:id/github/issues', async (c) => {
    const query = parseQuery(c, ListGithubIssuesQuery);
    return c.json(await s.github.listIssues(c.req.param('id'), query));
  });

  app.post('/projects/:id/github/import', async (c) => {
    const input = await parseBody(c, ImportGithubIssuesInput);
    return c.json(await s.github.importIssues(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.post('/tasks/:id/github/export', async (c) => {
    return c.json(await s.github.exportTask(s.tasks.resolveRef(c.req.param('id')), actorFrom(c, s)), 201);
  });

  /** Local only (no GitHub call), so it works while the integration is disabled. */
  app.delete('/tasks/:id/external-ref', (c) => c.json(s.github.unlink(s.tasks.resolveRef(c.req.param('id')), actorFrom(c, s))));

  return app;
}
