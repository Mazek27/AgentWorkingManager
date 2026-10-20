import { PostMessageInput } from '@awm/shared';
import { Hono } from 'hono';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody } from '../validate.js';

/**
 * `/api/messages` (CONTRACT "Messages"). The sender is the `x-awm-agent-id` header agent, else the human (UI);
 * a body `agentId` is ignored so the UI cannot post as an agent by accident.
 */
export function messageRoutes(s: Services) {
  const app = new Hono();

  app.post('/', async (c) => {
    const { agentId: _ignored, ...input } = await parseBody(c, PostMessageInput);
    s.access.assertProject(input.projectId);
    return c.json(s.messages.post(input, actorFrom(c, s)), 201);
  });

  return app;
}
