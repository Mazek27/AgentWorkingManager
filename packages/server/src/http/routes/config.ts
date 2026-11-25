import { type ServerConfig, ServerSettingsPatchSchema } from '@awm/shared';
import { Hono } from 'hono';
import type { Services } from '../../services/index.js';
import { parseBody } from '../validate.js';

/** `GET/PATCH /api/config` (CONTRACT "Server config"): the board's runtime settings in the service-catalogue shape. */
export function configRoutes(s: Services) {
  const app = new Hono();
  const view = (): ServerConfig => {
    const v = s.serverSettings.get();
    return {
      service: 'awm',
      fields: [
        {
          key: 'staleAfterMin',
          label: 'Agent stale after (minutes)',
          type: 'number',
          value: v.staleAfterMin,
          min: 0,
          max: 10_080,
          description: 'An agent silent for longer is stale and its tasks become claimable; 0 disables.',
          restartRequired: false,
        },
        {
          key: 'archiveAfterDays',
          label: 'Auto-archive done tasks after (days)',
          type: 'number',
          value: v.archiveAfterDays,
          min: 0,
          max: 3650,
          description: 'Done tasks untouched for this long are archived hourly; 0 disables.',
          restartRequired: false,
        },
      ],
    };
  };
  app.get('/', (c) => c.json(view()));
  app.patch('/', async (c) => {
    s.serverSettings.update(await parseBody(c, ServerSettingsPatchSchema));
    return c.json(view());
  });
  return app;
}
