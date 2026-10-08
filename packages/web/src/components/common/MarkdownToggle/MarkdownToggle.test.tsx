import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarkdownToggle } from './MarkdownToggle';

describe('MarkdownToggle', () => {
  it('is a Rendered / Raw radio group (Rendered active by default) in the hairline segment box', () => {
    const html = renderToStaticMarkup(<MarkdownToggle className="self-start" />);
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="Notes view"');
    expect(html).toContain('inline-flex shrink-0 overflow-hidden rounded border border-line self-start');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Rendered</);
    expect(html).toMatch(/role="radio" aria-checked="false"[^>]*>Raw</);
  });
});
