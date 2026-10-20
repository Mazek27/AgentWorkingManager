import type { MyNotificationSettings } from '@awm/shared';
import { defaultNotificationSettings } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { GlobalNotificationCard } from './GlobalNotificationCard';

const settings: MyNotificationSettings = {
  global: { kinds: {} },
  defaults: defaultNotificationSettings(),
  projects: [],
};

describe('GlobalNotificationCard', () => {
  it('Everywhere title, grid, muted Web Push chip and Save / Reset in the footer', () => {
    const html = renderStatic(<GlobalNotificationCard settings={settings} />);
    expect(html).toContain('Everywhere');
    expect(html).toContain('aria-label="Notification settings"');
    expect(html).toContain('Web Push: off');
    expect(html).toContain('justify-end');
    expect(html).toContain('Reset to defaults');
    expect(html).toContain('Save');
  });
});
