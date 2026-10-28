import { Hono } from 'hono';
import type { Services } from '../../services/index.js';

/** `GET /api/projects/:id/paths`: the path reservations of the project's open tasks (CONTRACT "Path reservations"). */
export function pathReservationRoutes(s: Services) {
  const app = new Hono();

  app.get('/:id/paths', (c) => {
    const id = c.req.param('id');
    s.projects.mustGet(id);
    return c.json(s.pathReservations.listForProject(id));
  });

  return app;
}
