import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { INBOX_SHORTCUTS, LIST_SHORTCUTS, PROJECTS_SHORTCUTS } from '@/lib/shortcuts';
import { ShortcutsFooter } from './ShortcutsFooter';

describe('ShortcutsFooter', () => {
  it('renders a keycap per key with the label (Projects)', () => {
    const html = renderToStaticMarkup(<ShortcutsFooter shortcuts={PROJECTS_SHORTCUTS} />);
    expect(PROJECTS_SHORTCUTS.map((s) => s.label)).toEqual(['select', 'open', 'new project']);
    const caps = [...html.matchAll(/<kbd[^>]*>([^<]*)<\/kbd>/g)].map((m) => m[1]);
    expect(caps).toEqual(['j', 'k', 'Enter', 'n']);
    expect(html).toContain('aria-label="Keyboard shortcuts"');
    expect(html).toContain('select');
    expect(html).toContain('new project');
  });

  it('List shortcuts with an extra trailing item; className merges (gap-4 replaces the 18px gap)', () => {
    const html = renderToStaticMarkup(
      <ShortcutsFooter shortcuts={LIST_SHORTCUTS} className="gap-4">
        <li>Drag a row to reorder</li>
      </ShortcutsFooter>,
    );
    const caps = [...html.matchAll(/<kbd[^>]*>([^<]*)<\/kbd>/g)].map((m) => m[1]);
    expect(caps).toEqual(['j', 'k', 'o', 'Enter', 'n', '/', 't', 'g', 'v']);
    expect(html).toContain('<li>Drag a row to reorder</li>');
    expect(html).toContain('gap-4');
    expect(html).not.toContain('gap-x-[18px]');
  });

  it('text variant: bold key text, no keycaps (Inbox)', () => {
    const html = renderToStaticMarkup(<ShortcutsFooter shortcuts={INBOX_SHORTCUTS} variant="text" />);
    expect(html).not.toContain('<kbd');
    expect(html).toContain('<strong class="font-semibold text-fg">j / k</strong> next, previous');
    expect(html).toContain('<strong class="font-semibold text-fg">1–9</strong> pick an option');
    expect(html).toContain('<strong class="font-semibold text-fg">Ctrl Enter</strong> send');
  });
});
