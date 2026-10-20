import type { AuthMe, MyNotificationSettings } from '@awm/shared';
import { defaultNotificationSettings } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { NotificationSettingsPage } from './NotificationSettingsPage';

const user = {
  id: 'u1',
  name: 'Ola',
  role: 'member',
  isBootstrap: false,
  createdAt: '',
  lastSeenAt: null,
  deactivatedAt: null,
};
const signedIn = { user, authRequired: true, canManageUsers: false } as unknown as AuthMe;
const anonymous: AuthMe = { user: null, authRequired: false, canManageUsers: true, canInvite: false };
const defaults = defaultNotificationSettings();
const settings: MyNotificationSettings = {
  global: { kinds: {} },
  defaults,
  projects: [{ projectId: 'p1', override: { kinds: {}, muted: true } }],
};

describe('NotificationSettingsPage', () => {
  it('signed in: the global grid with Save / Reset, the project overrides and the browser section', () => {
    const html = renderStatic(<NotificationSettingsPage />, {
      data: [
        [keys.me(), signedIn],
        [keys.notificationSettings(), settings],
        [keys.projects(), [{ id: 'p1', name: 'Alpha' }]],
        [keys.meta(), { name: 'awm', serverVersion: '1', protocolVersion: 1, features: { ws: true, email: true } }],
      ],
    });
    expect(html).toContain('>Notifications</h1>');
    expect(html).toContain('aria-label="Notification settings"');
    expect(html).toContain('aria-label="Task done via In-app"');
    expect(html).toContain('Save');
    expect(html).toContain('Reset to defaults');
    expect(html).toContain('Alpha');
    expect(html).toContain('>muted<');
    expect(html).toContain('href="/projects/p1/settings#notifications"');
    expect(html).toContain('This browser');
    const at = (s: string) => html.indexOf(s);
    expect(at('Everywhere')).toBeGreaterThan(-1);
    expect(at('Everywhere')).toBeLessThan(at('Project overrides'));
    expect(at('Project overrides')).toBeLessThan(at('This browser'));
    expect(at('This browser')).toBeLessThan(at('Your email address'));
    // kinds are picked in the grid, not in the browser section
    expect(html).not.toContain('<legend');
  });

  it('anonymous: a notice and the browser section with its event checkboxes, no grid', () => {
    const html = renderStatic(<NotificationSettingsPage />, { data: [[keys.me(), anonymous]] });
    expect(html).toContain('Sign in as a user to choose notifications per kind');
    expect(html).not.toContain('aria-label="Notification settings"');
    expect(html).toContain('This browser');
    expect(html).toContain('<legend');
  });

  describe('Webhook column availability', () => {
    const render = (s: MyNotificationSettings) =>
      renderStatic(<NotificationSettingsPage />, {
        data: [
          [keys.me(), signedIn],
          [keys.notificationSettings(), s],
          [keys.projects(), [{ id: 'p1', name: 'Alpha' }]],
        ],
      });
    const webhookBtn = (html: string) => /<button[^>]*aria-label="Task done via Webhook"[^>]*>/.exec(html)?.[0] ?? '';

    it('is disabled with the reason when the user has no personal webhook', () => {
      const html = render({ ...settings, personalWebhookProjectIds: [] });
      expect(webhookBtn(html)).toContain('disabled=""');
      expect(html).toContain('No personal webhook yet');
    });

    it('is enabled when the user has one, or when the server omits the field', () => {
      for (const s of [{ ...settings, personalWebhookProjectIds: ['p1'] }, settings]) {
        const html = render(s);
        expect(webhookBtn(html)).not.toContain('disabled=""');
        expect(html).not.toContain('No personal webhook yet');
      }
    });
  });
});
