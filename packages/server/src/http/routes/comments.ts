import { Hono } from 'hono';
import { EditCommentInput } from '@awm/shared';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody } from '../validate.js';

/** `/api/comments/:id` (CONTRACT "Comments"); listing and adding live under `/api/tasks/:id/comments`. */
export function commentRoutes(s: Services) {
  const app = new Hono();

  /** Edit the body (author only; 409 otherwise and for a deleted comment). */
  app.patch('/:id', async (c) => {
    const input = await parseBody(c, EditCommentInput);
    return c.json(s.comments.edit(c.req.param('id'), input, actorFrom(c, s)));
  });

  /** Soft delete (author or admin; 409 otherwise). */
  app.delete('/:id', (c) => {
    s.comments.remove(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  return app;
}
