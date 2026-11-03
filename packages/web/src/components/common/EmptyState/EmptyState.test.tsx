import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { EmptyState } from './EmptyState';

describe('EmptyState', () => {
  it('renders the illustration inside an aria-hidden wrapper, above the title', () => {
    const html = renderStatic(<EmptyState title="Nothing here" illustration={<svg data-testid="art" />} />);
    expect(html).toContain('aria-hidden="true"');
    expect(html.indexOf('data-testid="art"')).toBeLessThan(html.indexOf('Nothing here'));
  });

  it('renders no illustration wrapper when none is given', () => {
    const html = renderStatic(<EmptyState title="Nothing here" description="Plain" />);
    expect(html).not.toContain('aria-hidden');
    expect(html).toContain('Nothing here');
    expect(html).toContain('Plain');
  });
});
