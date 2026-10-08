import { Hono } from 'hono';
import { ListDeliveriesQuery, UpdateWebhookInput } from '@awm/shared';
import type { Services } from '../../services/index.js';
import type { WebhookDispatcher } from '../../webhooks/dispatcher.js';
import { actorFrom } from '../actor.js';
import { parseBody, parseQuery } from '../validate.js';

/** The part of the dispatcher the routes use (`/test`). */
export type DispatcherLike = Pick<WebhookDispatcher, 'deliverNow'>;

/** `/api/webhooks/:id` (CONTRACT "Webhooks"); list/create live under `/api/projects/:id/webhooks`. */
export function webhookRoutes(s: Services, dispatcher?: DispatcherLike) {
  const app = new Hono();

  app.get('/:id', (c) => c.json(s.webhooks.mustGet(c.req.param('id'))));

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateWebhookInput);
    return c.json(s.webhooks.update(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.delete('/:id', (c) => {
    s.webhooks.delete(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  /** Queues a `ping` and waits for its first attempt (<= timeout + 1 s); `pending` when no dispatcher runs. */
  app.post('/:id/test', async (c) => {
    const delivery = s.webhooks.enqueueTest(c.req.param('id'));
    return c.json(dispatcher ? await dispatcher.deliverNow(delivery.id) : delivery);
  });

  app.get('/:id/deliveries', (c) => {
    const q = parseQuery(c, ListDeliveriesQuery);
    return c.json(s.webhooks.listDeliveries(c.req.param('id'), q));
  });

  return app;
}

/** `/api/webhook-deliveries/:id`. */
export function webhookDeliveryRoutes(s: Services) {
  const app = new Hono();

  app.get('/:id', (c) => c.json(s.webhooks.getDelivery(c.req.param('id'))));

  app.post('/:id/retry', (c) => c.json(s.webhooks.retryDelivery(c.req.param('id'))));

  return app;
}
