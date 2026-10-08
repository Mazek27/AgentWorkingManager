import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Keycap } from './Keycap';

describe('Keycap', () => {
  it('keycap is a mono kbd; selected uses the purple option border', () => {
    const html = renderToStaticMarkup(<Keycap>1</Keycap>);
    expect(html).toMatch(/^<kbd/);
    expect(html).toContain('font-mono');
    expect(html).toContain('rounded-key');
    expect(html).toContain('text-[11px]');
    expect(renderToStaticMarkup(<Keycap selected>2</Keycap>)).toContain('border-purple-option');
  });

  it('md is the ShortcutHelp cheat-sheet key', () => {
    const html = renderToStaticMarkup(<Keycap size="md">?</Keycap>);
    expect(html).toContain(
      'class="inline-block min-w-6 rounded-key border border-line-input bg-bg px-1.5 py-0.5 text-center font-mono text-xs"',
    );
  });
});
