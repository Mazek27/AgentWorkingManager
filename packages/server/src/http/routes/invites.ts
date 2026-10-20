import { AcceptInviteInput, CreateInviteInput, type InviteResult } from '@awm/shared';
import { type Context, Hono } from 'hono';
import type { IssuedInvite, Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { setAuthCookie } from '../auth.js';
import { parseBody } from '../validate.js';

/** E-mails the link when the invite has an address and SMTP is on (else the inviter copies it); see `invites.deliver`. */
const withDelivery = (s: Services, c: Context, issued: IssuedInvite): InviteResult => ({
  ...issued,
  ...s.invites.deliver(issued, new URL(c.req.url).origin),
});

/** The token is in the URL: keep it out of the `Referer` of anything the answer leads to. */
const noReferrer = (c: Context) => c.header('Referrer-Policy', 'no-referrer');

/**
 * `/api/invites` (CONTRACT "Invites"). Managing invites needs an admin / the anonymous owner or a project owner (the
 * service decides: 403 / 404); `GET /:token` and `POST /:token/accept` are public (the auth guard lets them through
 * anonymously, see `isPublicInviteRequest`) and rate-limited per IP in `app.ts`. `/:id` routes take an invite id,
 * `/:token` routes the raw token from the link; they differ by method and suffix.
 */
export function inviteRoutes(s: Services) {
  const app = new Hono();

  app.get('/', (c) => c.json(s.invites.list()));

  app.post('/', async (c) => {
    const input = await parseBody(c, CreateInviteInput);
    return c.json(withDelivery(s, c, s.invites.create(input, actorFrom(c, s))), 201);
  });

  app.delete('/:id', (c) => c.json(s.invites.revoke(c.req.param('id'))));

  app.post('/:id/resend', (c) => c.json(withDelivery(s, c, s.invites.resend(c.req.param('id'), actorFrom(c, s)))));

  // Public.
  app.get('/:token', (c) => {
    noReferrer(c);
    return c.json(s.invites.preview(c.req.param('token')));
  });

  app.post('/:token/accept', async (c) => {
    noReferrer(c);
    const { name } = await parseBody(c, AcceptInviteInput);
    const issued = s.invites.accept(c.req.param('token'), name);
    setAuthCookie(c, issued.token);
    return c.json(issued, 201);
  });

  return app;
}
