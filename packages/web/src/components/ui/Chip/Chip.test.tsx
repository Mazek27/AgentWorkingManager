import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { chip, chipTone } from '@/lib/ui';
import { Chip } from './Chip';

const classOf = (html: string) => /class="([^"]*)"/.exec(html)![1]!.split(/\s+/);

/** Transitional shim (WCR-11 deletes it with its test); the Chip cases live in ui/Badge. */
describe('Chip (shim on Badge)', () => {
  it('renders the same classes as before (plain join, no tailwind-merge)', () => {
    const html = renderToStaticMarkup(
      <Chip tone="purple-solid" semantic className="px-2.5 py-0.5">
        2
      </Chip>,
    );
    const cls = classOf(html);
    for (const c of [...chip.split(' '), ...chipTone('purple-solid').split(' '), 'font-semibold', 'px-2.5', 'py-0.5']) expect(cls).toContain(c);
    // The base padding stays: CSS order decides as before (py-px beats py-0.5).
    expect(cls).toContain('py-px');
  });

  it('turns `title` into a tooltip (data-tip)', () => {
    const html = renderToStaticMarkup(<Chip title="Milestone: v1">v1</Chip>);
    expect(html).toContain('data-tip="Milestone: v1"');
    expect(html).not.toContain('title=');
    expect(renderToStaticMarkup(<Chip>plain</Chip>)).not.toContain('data-tip');
  });
});
