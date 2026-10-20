import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Icon } from './Icon';

describe('Icon', () => {
  it('renders a decorative 24x24 stroke svg, size-4 unless overridden', () => {
    const html = renderToStaticMarkup(<Icon name="chevron-down" />);
    expect(html).toMatch(/^<svg/);
    expect(html).toContain('viewBox="0 0 24 24"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('stroke="currentColor"');
    expect(html).toContain('class="size-4"');
    expect(renderToStaticMarkup(<Icon name="menu" className="size-5" />)).toContain('class="size-5"');
  });

  it('bell-off is the bell with the strike-through', () => {
    const bell = renderToStaticMarkup(<Icon name="bell" />);
    const off = renderToStaticMarkup(<Icon name="bell-off" />);
    expect([...bell.matchAll(/<path/g)]).toHaveLength(2);
    expect([...off.matchAll(/<path/g)]).toHaveLength(3);
    expect(off).toContain('M3 3l18 18');
  });

  it.each(['inbox', 'overview', 'agents', 'users', 'board', 'list', 'flag', 'clock', 'chart', 'plus', 'grid'] as const)(
    '%s is a 14x14 nav glyph',
    (name) => {
      const html = renderToStaticMarkup(<Icon name={name} />);
      expect(html).toContain('viewBox="0 0 14 14"');
      expect(html).toContain('stroke-width="1.3"');
      expect(html).toContain('aria-hidden="true"');
    },
  );

  it('person is a 12x12 glyph, size-3 by default', () => {
    const html = renderToStaticMarkup(<Icon name="person" />);
    expect(html).toContain('viewBox="0 0 12 12"');
    expect(html).toContain('class="size-3"');
    expect(html).toContain('stroke-width="1.3"');
    expect(html).toContain('aria-hidden="true"');
  });

  it.each(['github', 'git-branch', 'folder'] as const)('%s is a 12x12 glyph, size-3 by default', (name) => {
    const html = renderToStaticMarkup(<Icon name={name} />);
    expect(html).toContain('viewBox="0 0 12 12"');
    expect(html).toContain('class="size-3"');
    expect(html).toContain('<path');
    expect(html).toContain('aria-hidden="true"');
  });
});
