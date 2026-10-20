import {
  MarkNotificationsReadInput,
  NotificationFeedQuery,
  NotificationSettingsSchema,
  ProjectNotificationOverrideSchema,
  SetMyEmailInput,
} from '@awm/shared';
import { Hono } from 'hono';
import { ConflictError } from '../../errors.js';
import { currentUser, type Services } from '../../services/index.js';
import { parseBody, parseQuery } from '../validate.js';

/**
 * `/api/me`: the signed-in user's notification feed and settings (CONTRACT "Watchers and notifications"). Viewers may
 * use it (personal settings); an anonymous request gets 409.
 */
export function meRoutes(s: Services) {
  const app = new Hono();

  const userId = (): string => {
    const user = currentUser();
    if (!user) throw new ConflictError('Notifications need a signed-in user');
    return user.id;
  };

  /** The signed-in user's own email address (CONTRACT "Email"); null clears it. Open to viewers (`/api/me/` exemption). */
  app.put('/email', async (c) => {
    const id = userId();
    const { email } = await parseBody(c, SetMyEmailInput);
    return c.json(s.users.setEmail(id, email));
  });

  app.get('/notifications', (c) => {
    const id = userId();
    const { unread, limit, before, kind } = parseQuery(c, NotificationFeedQuery);
    return c.json(
      s.notifications.feed(id, {
        limit,
        ...(unread !== undefined ? { unread } : {}),
        ...(before !== undefined ? { before } : {}),
        ...(kind !== undefined ? { kind } : {}),
      }),
    );
  });

  /** The feed's `unreadCount` without the feed (the shell / inbox badge). */
  app.get('/notifications/unread-count', (c) => c.json({ unreadCount: s.notifications.unreadCount(userId()) }));

  app.post('/notifications/read', async (c) => {
    const id = userId();
    return c.json(s.notifications.markRead(id, await parseBody(c, MarkNotificationsReadInput)));
  });

  app.get('/notification-settings', (c) => c.json(s.notifications.getSettings(userId())));

  app.put('/notification-settings', async (c) => {
    const id = userId();
    return c.json(s.notifications.setGlobal(id, await parseBody(c, NotificationSettingsSchema)));
  });

  app.put('/notification-settings/projects/:projectId', async (c) => {
    const id = userId();
    const override = await parseBody(c, ProjectNotificationOverrideSchema);
    return c.json(s.notifications.setProjectOverride(id, c.req.param('projectId'), override));
  });

  app.delete('/notification-settings/projects/:projectId', (c) =>
    c.json(s.notifications.deleteProjectOverride(userId(), c.req.param('projectId'))),
  );

  return app;
}
