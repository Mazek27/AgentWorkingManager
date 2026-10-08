import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PROJECTS_SHORTCUTS, ShortcutsFooter } from './ShortcutsFooter';

describe('ShortcutsFooter', () => {
  it('renders a keycap per key with the label', () => {
    const html = renderToStaticMarkup(<ShortcutsFooter />);
    expect(PROJECTS_SHORTCUTS.map((s) => s.label)).toEqual(['select', 'open', 'new project']);
    const caps = [...html.matchAll(/<kbd[^>]*>([^<]*)<\/kbd>/g)].map((m) => m[1]);
    expect(caps).toEqual(['j', 'k', 'Enter', 'n']);
    expect(html).toContain('select');
    expect(html).toContain('new project');
  });
});
