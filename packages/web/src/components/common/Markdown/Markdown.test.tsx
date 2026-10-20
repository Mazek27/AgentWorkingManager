import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Markdown } from './Markdown';

const render = (source: string) => renderToStaticMarkup(<Markdown source={source} />);

describe('Markdown', () => {
  it('renders fenced code in pre > code', () => {
    const html = render('```ts\nconst a = 1;\n```');
    expect(html).toMatch(/<pre[^>]*><code[^>]*>const a = 1;\n<\/code><\/pre>/);
  });

  it('renders GFM lists, task lists, tables and strikethrough', () => {
    const html = render('- one\n- two\n\n- [x] done\n- [ ] open\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n~~gone~~');
    expect(html).toContain('<ul');
    expect(html).toContain('<li');
    expect(html).toMatch(
      /<input[^>]*type="checkbox"[^>]*checked=""[^>]*disabled=""|<input[^>]*disabled=""[^>]*checked=""/,
    );
    expect(html).toContain('<table');
    expect(html).toContain('<del>gone</del>');
  });

  it('does not emit raw html: no script element, no event handler attributes', () => {
    const html = render('<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n<b onclick="x()">bold</b>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toMatch(/\son\w+=/);
    expect(html).not.toContain('<b ');
  });

  it('renders a javascript: link without an anchor', () => {
    const html = render('[click](javascript:alert(1)) and [also](JaVaScRiPt:alert(2))');
    expect(html).not.toContain('<a');
    expect(html).not.toContain('href=');
    expect(html).toContain('click');
  });

  it('renders images as alt text and never as <img>', () => {
    const html = render('![a tracker](http://example.com/pixel.png)');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('pixel.png');
    expect(html).toContain('a tracker');
  });

  it('opens external links in a new tab with rel noopener noreferrer nofollow', () => {
    const html = render('[site](https://example.com) https://bare.example.org [mail](mailto:a@b.co) [up](#top)');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('href="https://bare.example.org"');
    expect(html).toContain('href="mailto:a@b.co"');
    expect(html).toContain('href="#top"');
    expect([...html.matchAll(/<a /g)]).toHaveLength(4);
    expect([...html.matchAll(/target="_blank"/g)]).toHaveLength(4);
    expect([...html.matchAll(/rel="noopener noreferrer nofollow"/g)]).toHaveLength(4);
  });

  it('puts a copy-link button after every link except in-page anchors', () => {
    const html = render('[site](https://example.com) https://bare.example.org [up](#top)');
    expect(html).toContain('aria-label="Copy link https://example.com"');
    expect(html).toContain('aria-label="Copy link https://bare.example.org"');
    expect(html).not.toContain('Copy link #top');
    expect([...html.matchAll(/data-tip="Copy link"/g)]).toHaveLength(2);
    // The link glows green while its copy button is hovered.
    expect(html).toMatch(/<span class="group\/link[^"]*"><a [^>]*group-has-\[button:hover\]\/link:shadow-/);
  });

  it('preserves single newlines as line breaks', () => {
    expect(render('line one\nline two')).toContain('line one<br/>\nline two');
  });

  it('keeps the [ISO timestamp] note prefix as literal text', () => {
    expect(render('[2026-10-07T20:15:00Z] did the thing')).toContain('[2026-10-07T20:15:00Z] did the thing');
  });

  it('clamps headings below h1', () => {
    const html = render('# Big');
    expect(html).not.toContain('<h1');
    expect(html).toContain('Big');
  });

  it('highlights mentions in text but not in code', () => {
    const mentions = [{ kind: 'user' as const, id: 'u1', name: 'Bob' }];
    const html = renderToStaticMarkup(<Markdown source={'hi @Bob and `@Bob`\nnext **@bob**'} mentions={mentions} />);
    expect(html.match(/<span class="rounded bg-chip px-1 font-medium text-accent-text">@Bob<\/span>/g)).toHaveLength(1);
    expect(html).toContain('<span class="rounded bg-chip px-1 font-medium text-accent-text">@bob</span>');
    expect(html).toContain('<code');
  });
});
