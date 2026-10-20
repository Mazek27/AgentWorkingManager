import { ImportGithubIssuesInput, ListGithubIssuesQuery, RefreshPrsInput } from '@awm/shared';
import { Hono } from 'hono';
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

  /** Manual PR sync: re-reads the whole PR list (no ETag), links PRs whose branch / title carries a task key. */
  app.post('/projects/:id/prs/sync', async (c) => {
    return c.json(await s.prKeySync.syncProject(c.req.param('id'), actorFrom(c, s), { conditional: false }));
  });

  app.post('/tasks/:id/github/export', async (c) => {
    return c.json(await s.github.exportTask(s.tasks.resolveRef(c.req.param('id')), actorFrom(c, s)), 201);
  });

  /**
   * Refetches the status of the task's linked github.com PRs now (or the one `url`), CONTRACT "PR status". Any actor;
   * 400 for a URL the task does not link, 409 when it links no github.com PR, 502 / 503 from GitHub.
   */
  app.post('/tasks/:id/prs/refresh', async (c) => {
    // The body is optional: no Content-Type = refresh every linked PR.
    const input = c.req.header('content-type') ? await parseBody(c, RefreshPrsInput) : {};
    return c.json(await s.prStatus.refreshTask(c.req.param('id'), input, actorFrom(c, s)));
  });

  /** Local only (no GitHub call), so it works while the integration is disabled. */
  app.delete('/tasks/:id/external-ref', (c) =>
    c.json(s.github.unlink(s.tasks.resolveRef(c.req.param('id')), actorFrom(c, s))),
  );

  return app;
}
