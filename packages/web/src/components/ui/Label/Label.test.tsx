import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { label } from '@/test/referenceClasses';
import { Label, labelVariants } from './Label';

describe('Label', () => {
  it('default = lib/ui label; strong and inline variants', () => {
    expect(labelVariants()).toBe(label);
    expect(labelVariants({ variant: 'strong' })).toBe('text-xs font-semibold text-fg-body');
    expect(labelVariants({ variant: 'inline' })).toContain('flex items-center gap-1.5');
  });

  it('renders a native label bound to its control', () => {
    const html = renderToStaticMarkup(<Label htmlFor="ms-name">Name</Label>);
    expect(html).toMatch(/^<label/);
    expect(html).toContain('for="ms-name"');
    expect(html).toContain('text-muted');
  });
});
