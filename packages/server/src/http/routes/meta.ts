import { Hono } from 'hono';
import { AWM_PROTOCOL_VERSION, type Meta } from '@awm/shared';
import { serverVersion } from '../../util.js';

/** `GET /api/meta`: server identity and the agent protocol version it speaks. */
export function metaRoutes() {
  const app = new Hono();
  app.get('/', (c) => c.json({ name: 'awm', serverVersion: serverVersion(), protocolVersion: AWM_PROTOCOL_VERSION } satisfies Meta));
  return app;
}
