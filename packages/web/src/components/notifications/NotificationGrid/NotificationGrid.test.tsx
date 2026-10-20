import type { NotificationSettings } from '@awm/shared';
import { defaultNotificationSettings } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import type { ChannelAvailability } from './NotificationGrid';
import { NotificationGrid } from './NotificationGrid';

const defaults = defaultNotificationSettings();
const channels: ChannelAvailability[] = [
  { channel: 'inApp', available: true },
  { channel: 'push', available: false, reason: 'Web Push is off on this server' },
  { channel: 'webhook', available: true },
];
const noop = () => {};

const render = (props: Partial<Parameters<typeof NotificationGrid>[0]> = {}) =>
  renderStatic(
    <NotificationGrid
      mode="global"
      value={defaults}
      defaults={defaults}
      onChange={noop}
      channels={channels}
      {...props}
    />,
  );

describe('NotificationGrid', () => {
  it('has a row per kind with a checkbox per channel and a scope select for task kinds', () => {
    const html = render();
    expect(html).toContain('data-kind="needsInput"');
    expect(html).toContain('data-kind="agentStale"');
    expect(html).toContain('aria-label="Task done via In-app"');
    expect(html).toContain('aria-label="Task done via Webhook"');
    expect(html).toContain('aria-label="Task done: which tasks"');
    expect(html).not.toContain('aria-label="Agent went stale: which tasks"');
    expect(html).toContain('data-kind="due"');
    expect(html).toContain('aria-label="Task due soon or overdue via In-app"');
    expect(html).toContain('aria-label="Task due soon or overdue: which tasks"');
  });

  it('checks the channels of the value and disables an unavailable column with its tip', () => {
    const html = render();
    const doneInApp = /<button[^>]*aria-label="Task done via In-app"[^>]*>/.exec(html)?.[0] ?? '';
    expect(doneInApp).toContain('aria-checked="true"');
    const donePush = /<button[^>]*aria-label="Task done via Push"[^>]*>/.exec(html)?.[0] ?? '';
    expect(donePush).toContain('disabled=""');
    expect(html).toContain('data-tip="Web Push is off on this server"');
  });

  it('is a flat grid: no "Event" header, hairline row dividers instead of boxed rows, scope column after the channels', () => {
    const html = render();
    expect(html).not.toContain('>Event<');
    expect(/<div data-kind="[^"]*"[^>]*class="[^"]*(rounded|px-3)/.test(html)).toBe(false);
    expect(html).toContain('border-b border-line');
    expect(html).toContain('last:border-b-0');
    expect(html.indexOf('>Tasks<')).toBeGreaterThan(html.indexOf('>Webhook<'));
    expect(html.indexOf('aria-label="Task done: which tasks"')).toBeGreaterThan(
      html.indexOf('aria-label="Task done via Webhook"'),
    );
  });

  it('is a stacked card below sm (grid-cols-1 with the table columns from sm)', () => {
    const html = render();
    expect(html).toContain('grid-cols-1');
    expect(html).toContain('sm:grid-cols-');
  });

  it('override mode: rows without an entry are inherited and disabled; an entry is editable', () => {
    const value: NotificationSettings = { kinds: { done: { channels: ['webhook'], scope: 'all' } } };
    const html = render({ mode: 'override', value, global: defaults });
    expect(html).toContain('Inherit');
    expect(html).toMatch(/data-kind="blocked" data-inherited="true"/);
    expect(html).not.toMatch(/data-kind="done" data-inherited/);
    const blockedInApp = /<button[^>]*aria-label="Task or subtask blocked via In-app"[^>]*>/.exec(html)?.[0] ?? '';
    expect(blockedInApp).toContain('disabled=""');
    const doneWebhook = /<button[^>]*aria-label="Task done via Webhook"[^>]*>/.exec(html)?.[0] ?? '';
    expect(doneWebhook).toContain('aria-checked="true"');
    expect(doneWebhook).not.toContain('disabled=""');
  });

  it('an inherited row shows the global value', () => {
    const global: NotificationSettings = { kinds: { done: { channels: ['webhook'], scope: 'all' } } };
    const html = render({ mode: 'override', value: { kinds: {} }, global });
    const doneWebhook = /<button[^>]*aria-label="Task done via Webhook"[^>]*>/.exec(html)?.[0] ?? '';
    expect(doneWebhook).toContain('aria-checked="true"');
  });

  describe('email', () => {
    const withEmail = (available: boolean): ChannelAvailability[] => [
      ...channels,
      { channel: 'email', available, reason: available ? undefined : 'Add your email address' },
    ];

    it('no email column or digest row without the email channel', () => {
      const html = render();
      expect(html).not.toContain('via Email');
      expect(html).not.toContain('data-kind="projectDigest"');
      expect(html).toContain('repeat(3,5.625rem)');
    });

    it('with the email channel: a column per kind, the digest row with only the email checkbox', () => {
      const html = render({ channels: withEmail(true) });
      expect(html).toContain('aria-label="Task done via Email"');
      expect(html).toContain('repeat(4,5.625rem)');
      expect(html).toContain('data-kind="projectDigest"');
      expect(html).toContain('Project digest (email)');
      expect(html).toContain('aria-label="Project digest (email) via Email"');
      expect(html).not.toContain('Project digest (email) via In-app');
      expect(html).not.toContain('Project digest (email): which tasks');
    });

    it('without an address the email checkboxes are disabled with the tip', () => {
      const html = render({ channels: withEmail(false) });
      const cell = /<button[^>]*aria-label="Task done via Email"[^>]*>/.exec(html)?.[0] ?? '';
      expect(cell).toContain('disabled=""');
      expect(html).toContain('data-tip="Add your email address"');
    });
  });
});
