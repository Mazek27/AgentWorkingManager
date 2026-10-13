import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { BrowserNotificationSettings } from './BrowserNotificationSettings';

describe('BrowserNotificationSettings', () => {
  it('card variant: This browser heading, state chip, Test notification, ui/Checkbox instead of native inputs', () => {
    const html = renderStatic(<BrowserNotificationSettings showKinds={false} variant="card" intro="Intro text" />);
    expect(html).toContain('<h2 id="h-browser" class="text-base font-semibold">This browser</h2>');
    expect(html).toContain('Intro text');
    expect(html).toContain('Test notification');
    expect(html).toContain('role="checkbox"');
    expect(html).toContain('Notify me about agent activity');
    // Radix renders only an aria-hidden bubble input beside each role=checkbox button; no visible native input
    expect(html.match(/<input type="checkbox"(?! aria-hidden)/g)).toBeNull();
    expect(html).not.toContain('<legend');
  });

  it('dialog variant has no section card; showKinds adds the Events legend', () => {
    const html = renderStatic(<BrowserNotificationSettings showKinds />);
    expect(html).not.toContain('<section');
    expect(html).toContain('Test notification');
    expect(html).toContain('<legend');
  });
});
