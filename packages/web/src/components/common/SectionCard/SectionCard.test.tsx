import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SectionCard } from './SectionCard';

describe('SectionCard', () => {
  it('with an id: anchor section labelled by h-<id>, heading row with action, intro, body', () => {
    const html = renderToStaticMarkup(
      <SectionCard
        id="webhooks"
        title="Webhooks"
        action={<button type="button">New webhook</button>}
        intro="POST on events."
      >
        <p>body</p>
      </SectionCard>,
    );
    expect(html).toContain('<section id="webhooks" aria-labelledby="h-webhooks"');
    expect(html).toContain('scroll-mt-5');
    expect(html).toContain('p-5');
    expect(html).toContain('<h2 id="h-webhooks" class="text-base font-semibold">Webhooks</h2><button');
    expect(html).toContain('<p class="text-[13px] text-muted">POST on events.</p><p>body</p>');
  });

  it('without an id: headingId or a generated one; padding md = 18px', () => {
    const named = renderToStaticMarkup(<SectionCard title="Milestones" headingId="h-milestones" padding="md" />);
    expect(named).toContain('aria-labelledby="h-milestones"');
    expect(named).toContain('p-[18px]');
    expect(named).not.toContain('id="undefined"');
    const generated = renderToStaticMarkup(<SectionCard title="Agents" />);
    const label = /aria-labelledby="([^"]+)"/.exec(generated)![1];
    expect(generated).toContain(`<h2 id="${label}"`);
  });

  it('padding sm = 14/18; none = overflow-hidden card, padded head (title + intro left, action right), full-bleed body', () => {
    const sm = renderToStaticMarkup(<SectionCard title="A" padding="sm" />);
    expect(sm).toContain('px-[18px] py-[14px]');
    const none = renderToStaticMarkup(
      <SectionCard title="A" intro="i" padding="none">
        <ul>rows</ul>
      </SectionCard>,
    );
    expect(none).toContain('overflow-hidden');
    expect(none).not.toContain('p-5"');
    expect(none).toContain(
      '<div class="flex flex-wrap items-center justify-between gap-3 px-5 pt-5"><div class="flex min-w-0 flex-col gap-0.5"><h2',
    );
    expect(none).toContain('<p class="text-[13px] text-muted">i</p></div></div><ul>rows</ul>');
  });

  it('meta sits right after the h2 (outside it), in both padding branches', () => {
    for (const padding of ['lg', 'none'] as const) {
      const html = renderToStaticMarkup(
        <SectionCard id="d" title="Decisions" meta={<span>3 ADRs</span>} action={<b>f</b>} padding={padding} />,
      );
      expect(html).toContain(
        '<div class="flex min-w-0 items-baseline gap-2.5"><h2 id="h-d" class="text-base font-semibold">Decisions</h2><span>3 ADRs</span></div>',
      );
    }
  });
});
