import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { Checkbox } from './Checkbox';

describe('Checkbox', () => {
  it('renders a role=checkbox button with aria-checked for each state', () => {
    const off = renderStatic(<Checkbox checked={false} aria-label="Select A" />);
    expect(off).toContain('role="checkbox"');
    expect(off).toContain('aria-checked="false"');
    expect(off).toContain('aria-label="Select A"');
    expect(renderStatic(<Checkbox checked aria-label="x" />)).toContain('aria-checked="true"');
    const mixed = renderStatic(<Checkbox checked="indeterminate" aria-label="x" />);
    expect(mixed).toContain('aria-checked="mixed"');
    expect(mixed).toContain('data-state="indeterminate"');
  });
});
