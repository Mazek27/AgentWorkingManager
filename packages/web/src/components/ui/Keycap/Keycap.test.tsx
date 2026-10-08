import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Keycap } from './Keycap';


describe('Keycap', () => {
  it('keycap is a mono kbd; selected uses the purple option border', () => {
    const html = renderToStaticMarkup(<Keycap>1</Keycap>);
    expect(html).toMatch(/^<kbd/);
    expect(html).toContain('font-mono');
    expect(html).toContain('rounded-key');
    expect(renderToStaticMarkup(<Keycap selected>2</Keycap>)).toContain('border-purple-option');
  });
});
