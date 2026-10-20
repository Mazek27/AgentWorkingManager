import type { AuthMe, MyNotificationSettings } from '@awm/shared';
import { defaultNotificationSettings } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { NotificationsSection } from './NotificationsSection';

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
const settings = (muted: boolean): MyNotificationSettings => ({
  global: { kinds: {} },
  defaults,
  projects: [{ projectId: 'p1', override: { kinds: { done: { channels: ['webhook'], scope: 'all' } }, muted } }],
});

const render = (me: AuthMe, s?: MyNotificationSettings) =>
  renderStatic(<NotificationsSection projectId="p1" />, {
    data: [[keys.me(), me], ...(s ? ([[keys.notificationSettings(), s]] as const) : [])],
  });

describe('NotificationsSection', () => {
  it('is the #notifications section', () => {
    const html = render(anonymous);
    expect(html).toContain('id="notifications"');
    expect(html).toContain('>Notifications</h2>');
  });

  it('shows a notice instead of the grid when anonymous', () => {
    const html = render(anonymous);
    expect(html).toContain('Sign in as a user to set notifications for this project.');
    expect(html).not.toContain('Mute this project');
  });

  it('signed in: mute switch, the override grid and Remove override for an existing override', () => {
    const html = render(signedIn, settings(true));
    expect(html).toContain('Mute this project');
    expect(
      /<button[^>]*role="switch"[^>]*aria-checked="true"[^>]*aria-labelledby="mute-project-label"/.test(html),
    ).toBe(true);
    expect(html).toContain('Nothing from this project notifies you');
    expect(html).toContain('Project notification override');
    expect(html).toContain('data-kind="blocked" data-inherited="true"');
    expect(html).not.toMatch(/data-kind="done" data-inherited/);
    expect(html).toContain('Save override');
    expect(html).toContain('Remove override');
  });

  it('has no Remove override without an override', () => {
    const s: MyNotificationSettings = { ...settings(false), projects: [] };
    const html = render(signedIn, s);
    expect(html).toContain('Save override');
    expect(html).not.toContain('Remove override');
  });

  describe('Webhook column availability', () => {
    const webhookBtn = (html: string) => /<button[^>]*aria-label="[^"]* via Webhook"[^>]*>/.exec(html)?.[0] ?? '';
    // "done" has an override entry in settings(), so its row is editable
    const doneWebhook = (html: string) =>
      /<button[^>]*aria-label="Task done via Webhook"[^>]*>/.exec(html)?.[0] ?? webhookBtn(html);

    it('is disabled without a personal webhook in this project', () => {
      const html = render(signedIn, { ...settings(false), personalWebhookProjectIds: ['p2'] });
      expect(doneWebhook(html)).toContain('disabled=""');
      expect(html).toContain('No personal webhook yet in this project');
    });

    it('is enabled when this project has one', () => {
      const html = render(signedIn, { ...settings(false), personalWebhookProjectIds: ['p1'] });
      expect(doneWebhook(html)).not.toContain('disabled=""');
      expect(html).not.toContain('No personal webhook yet');
    });

    it('stays enabled when an older server omits the field', () => {
      const html = render(signedIn, settings(false));
      expect(doneWebhook(html)).not.toContain('disabled=""');
      expect(html).not.toContain('No personal webhook yet');
    });
  });
});
