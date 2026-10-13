import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { Switch } from './Switch';

describe('Switch', () => {
  it('renders a role=switch button with aria-checked and data-state', () => {
    const off = renderStatic(<Switch checked={false} aria-label="Notify" />);
    expect(off).toContain('role="switch"');
    expect(off).toContain('aria-checked="false"');
    expect(off).toContain('data-state="unchecked"');
    expect(off).toContain('aria-label="Notify"');
    const on = renderStatic(<Switch checked aria-label="Notify" />);
    expect(on).toContain('aria-checked="true"');
    expect(on).toContain('data-state="checked"');
  });

  it('can be disabled', () => {
    const html = renderStatic(<Switch checked={false} disabled aria-label="x" />);
    expect(html).toContain('disabled=""');
    expect(html).toContain('data-disabled=""');
  });
});
