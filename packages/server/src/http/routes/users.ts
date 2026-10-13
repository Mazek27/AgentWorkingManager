import { type Context, Hono } from 'hono';
import { CreateUserInput, UpdateUserInput } from '@awm/shared';
import type { Services } from '../../services/index.js';
import { maskIssued, maskUser } from '../../services/users.js';
import { canManageUsers } from '../auth.js';
import { parseBody } from '../validate.js';

const forbidden = (c: Context) => c.json({ error: 'Forbidden: only an admin can manage users' }, 403);

/**
 * `/api/users` (CONTRACT "Users"): everyone may list the users; creating, changing and issuing a login link need an
 * admin (or the anonymous local owner, see `canManageUsers`). Tokens appear only in the create / token answers.
 */
export function userRoutes(s: Services) {
  const app = new Hono();

  app.get('/', (c) => c.json(s.users.list().map((u) => maskUser(u))));

  /** Memberships of the projects the caller sees (CONTRACT "Project access"). */
  app.get('/memberships', (c) => c.json(s.access.memberships()));

  app.post('/', async (c) => {
    if (!canManageUsers()) return forbidden(c);
    const input = await parseBody(c, CreateUserInput);
    return c.json(maskIssued(s.users.create(input)), 201);
  });

  app.patch('/:id', async (c) => {
    if (!canManageUsers()) return forbidden(c);
    const input = await parseBody(c, UpdateUserInput);
    return c.json(maskUser(s.users.update(c.req.param('id'), input)));
  });

  app.post('/:id/token', (c) => {
    if (!canManageUsers()) return forbidden(c);
    return c.json(maskIssued(s.users.issueToken(c.req.param('id'))));
  });

  return app;
}
