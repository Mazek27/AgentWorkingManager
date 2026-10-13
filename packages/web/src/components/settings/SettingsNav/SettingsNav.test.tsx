import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SettingsNav } from './SettingsNav';

describe('SettingsNav', () => {
  it('marks the active section with the blue accent row (V14 .ni.on)', () => {
    const html = renderStatic(<SettingsNav active="webhooks" />);
    expect(html).toMatch(/<a[^>]*aria-current="true"[^>]*class="[^"]*bg-accent-bg[^"]*text-accent-text/);
    expect(html).not.toContain('bg-surface-muted');
  });

  it('shows the disabled webhooks as a red chip with the reason tooltip, none without', () => {
    const html = renderStatic(<SettingsNav active="general" disabledWebhooks={2} />);
    expect(html).toContain('data-tip="Disabled by the server after repeated failures"');
    expect(html).toMatch(/<span[^>]*class="[^"]*text-red-text[^"]*"[^>]*>2 disabled<\/span>/);
    expect(renderStatic(<SettingsNav active="general" />)).not.toContain('disabled</span>');
  });
});
