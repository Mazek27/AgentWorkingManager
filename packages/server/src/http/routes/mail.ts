import { MailDeliveriesQuery } from '@awm/shared';
import { type Context, Hono } from 'hono';
import { ConflictError, UpstreamError } from '../../errors.js';
import type { MailConfig } from '../../mail/config.js';
import type { MailDispatcher } from '../../mail/dispatcher.js';
import { currentUser, type Services } from '../../services/index.js';
import { canManageUsers } from '../auth.js';
import { parseQuery } from '../validate.js';

/** Email of a running server: the SMTP settings and the dispatcher (absent = `AWM_SMTP_URL` unset, mail is off). */
export interface MailRuntime {
  config: MailConfig;
  dispatcher: Pick<MailDispatcher, 'deliverNow'>;
}

export const MAIL_OFF_ERROR = 'Email is not configured (set AWM_SMTP_URL)';

const forbidden = (c: Context) => c.json({ error: 'Forbidden: only an admin can manage email' }, 403);

/**
 * `/api/mail` (CONTRACT "Email"), admin only (an admin or the anonymous local owner, like `/api/users` writes):
 * `GET /` status, `GET /deliveries` the mail log, `POST /deliveries/:id/retry` a failed row. Works with mail off too
 * (status `enabled: false`; a retried row waits until SMTP is configured).
 */
export function mailRoutes(s: Services, runtime?: MailRuntime) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (!canManageUsers()) return forbidden(c);
    await next();
  });

  app.get('/', (c) => c.json(s.mail.status(runtime?.config ?? null)));

  app.get('/deliveries', (c) => c.json(s.mail.list(parseQuery(c, MailDeliveriesQuery))));

  app.post('/deliveries/:id/retry', (c) => c.json(s.mail.retry(c.req.param('id'))));

  return app;
}

/**
 * `/api/me/email` mail routes of the signed-in user (viewers included: a personal setting). `POST /test` queues a
 * test mail to the user's address and sends it now: 202 + the row after the first attempt. 503 when mail is off,
 * 409 for an anonymous request or without an address, 429 within the cooldown.
 */
export function meMailRoutes(s: Services, runtime?: MailRuntime) {
  const app = new Hono();

  app.post('/test', async (c) => {
    if (!runtime) throw new UpstreamError(MAIL_OFF_ERROR, 503);
    const user = currentUser();
    if (!user) throw new ConflictError('A test mail needs a signed-in user');
    const queued = s.mail.enqueueTest(user.id);
    return c.json(await runtime.dispatcher.deliverNow(queued.id), 202);
  });

  return app;
}
