import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Keycap } from './Keycap';

describe('Keycap', () => {
  it('is a mono kbd', () => {
    const html = renderToStaticMarkup(<Keycap>↑</Keycap>);
    expect(html).toMatch(/^<kbd/);
    expect(html).toContain('font-mono');
    expect(html).toContain('rounded-key');
    expect(html).toContain('text-[11px]');
  });
});
