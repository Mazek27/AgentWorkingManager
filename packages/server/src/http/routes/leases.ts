import { AcquireLeaseInputSchema, LeaseNameSchema, RenewLeaseInputSchema } from '@awm/shared';
import { type Context, Hono } from 'hono';
import { ForbiddenError, InvalidInputError } from '../../errors.js';
import type { Services } from '../../services/index.js';
import { AGENT_HEADER, actorFrom } from '../actor.js';
import { canManageUsers } from '../auth.js';
import { parseBody } from '../validate.js';

const AcquireBody = AcquireLeaseInputSchema.omit({ name: true });
const RenewBody = RenewLeaseInputSchema.omit({ name: true });

/**
 * `/api/projects/:id/leases...` (CONTRACT "Project leases"), mounted next to the project routes. Acquire / renew /
 * release act as the agent named by `x-awm-agent-id` (required, of this project); force release is for UI admins.
 */
export function leaseRoutes(s: Services) {
  const app = new Hono();

  /** The acting agent: 400 when the header is missing / unknown or the agent belongs to another project. */
  const agentOf = (c: Context, projectId: string): string => {
    const actor = actorFrom(c, s);
    if (!actor?.agentId) throw new InvalidInputError(`Header ${AGENT_HEADER} must name a registered agent`);
    if (s.agents.get(actor.agentId)?.projectId !== projectId) {
      throw new InvalidInputError('The agent belongs to another project');
    }
    return actor.agentId;
  };
  const nameOf = (raw: string): string => {
    const r = LeaseNameSchema.safeParse(raw);
    if (!r.success) throw new InvalidInputError(`Invalid lease name "${raw}"`);
    return r.data;
  };

  app.get('/:id/leases', (c) => {
    const id = c.req.param('id');
    s.projects.mustGet(id);
    return c.json(s.leases.list(id));
  });

  app.post('/:id/leases/:name/acquire', async (c) => {
    const id = c.req.param('id');
    s.projects.mustGet(id);
    const name = nameOf(c.req.param('name'));
    const agentId = agentOf(c, id);
    const body = await parseBody(c, AcquireBody);
    // The request ending (client disconnect) ends the long-poll with the normal not-acquired result.
    return c.json(await s.leases.acquire(agentId, { ...body, name }, { signal: c.req.raw.signal }));
  });

  app.post('/:id/leases/:name/renew', async (c) => {
    const id = c.req.param('id');
    s.projects.mustGet(id);
    const name = nameOf(c.req.param('name'));
    const agentId = agentOf(c, id);
    const body = await parseBody(c, RenewBody);
    return c.json(s.leases.renew(agentId, { ...body, name }));
  });

  app.post('/:id/leases/:name/release', (c) => {
    const id = c.req.param('id');
    s.projects.mustGet(id);
    const name = nameOf(c.req.param('name'));
    return c.json(s.leases.release(agentOf(c, id), { name }));
  });

  app.delete('/:id/leases/:name', (c) => {
    const id = c.req.param('id');
    s.projects.mustGet(id);
    if (c.req.header(AGENT_HEADER) || !canManageUsers()) {
      throw new ForbiddenError('Only an admin can force-release a lease');
    }
    return c.json(s.leases.forceRelease(id, nameOf(c.req.param('name')), actorFrom(c, s)));
  });

  return app;
}
