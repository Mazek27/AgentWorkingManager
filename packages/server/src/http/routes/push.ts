import { type PushConfig, PushEndpointInput, PushSubscribeInput } from '@awm/shared';
import { Hono } from 'hono';
import { InvalidInputError, UpstreamError } from '../../errors.js';
import { describePushError, PUSH_POLICY, type PushSender } from '../../push/sender.js';
import type { Services } from '../../services/index.js';
import { staticUrlProblem } from '../../webhooks/ssrf.js';
import { parseBody } from '../validate.js';

/** Web Push of a running server: the VAPID public key and the sender (absent = push is off). */
export interface PushRuntime {
  publicKey: string;
  sender: Pick<PushSender, 'sendTest'>;
}

/** `/api/push` (CONTRACT "Web Push"). Viewers may use it: a subscription is a setting of their own browser. */
export function pushRoutes(s: Services, runtime?: PushRuntime) {
  const app = new Hono();

  const requireOn = (): PushRuntime => {
    if (!runtime) throw new UpstreamError('Web Push is off on this server', 503);
    return runtime;
  };

  app.get('/', (c) =>
    c.json({ enabled: runtime !== undefined, publicKey: runtime?.publicKey ?? null } satisfies PushConfig),
  );

  app.post('/subscriptions', async (c) => {
    requireOn();
    const input = await parseBody(c, PushSubscribeInput);
    const problem = staticUrlProblem(input.endpoint, PUSH_POLICY);
    if (problem) throw new InvalidInputError(`Push endpoint not allowed: ${problem}`);
    return c.json(s.push.subscribe(input));
  });

  app.post('/unsubscribe', async (c) => {
    const { endpoint } = await parseBody(c, PushEndpointInput);
    s.push.unsubscribe(endpoint);
    return c.body(null, 204);
  });

  app.post('/test', async (c) => {
    const { sender } = requireOn();
    const { endpoint } = await parseBody(c, PushEndpointInput);
    const target = s.push.target(endpoint);
    try {
      await sender.sendTest(target);
    } catch (err) {
      throw new UpstreamError(`The push service rejected the test message: ${describePushError(err)}`);
    }
    return c.json(s.push.get(endpoint));
  });

  return app;
}
