import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './Collapsible';

const tree = (open?: boolean, forceMount?: true) => (
  <Collapsible defaultOpen={open}>
    <CollapsibleTrigger>More</CollapsibleTrigger>
    <CollapsibleContent forceMount={forceMount}>Body</CollapsibleContent>
  </Collapsible>
);

describe('Collapsible', () => {
  it('renders the trigger as a button with a chevron, closed by default without content', () => {
    const html = renderToStaticMarkup(tree());
    expect(html).toContain('<button');
    expect(html).toContain('data-state="closed"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('<svg');
    expect(html).not.toContain('Body');
  });

  it('renders the content when defaultOpen', () => {
    const html = renderToStaticMarkup(tree(true));
    expect(html).toContain('data-state="open"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('Body');
  });

  it('forceMount keeps closed content in the markup, hidden', () => {
    const html = renderToStaticMarkup(tree(false, true));
    expect(html).toContain('Body');
    expect(html).toContain('hidden');
  });
});

describe('Collapsible animated', () => {
  const animated = (open: boolean) => (
    <Collapsible defaultOpen={open}>
      <CollapsibleTrigger>More</CollapsibleTrigger>
      <CollapsibleContent animated>Body</CollapsibleContent>
    </Collapsible>
  );

  it('keeps the closed body mounted but inert, with aria-expanded=false on the trigger', () => {
    const html = renderToStaticMarkup(animated(false));
    expect(html).toContain('Body');
    expect(html).toContain('inert=""');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('grid-template-rows:0fr');
  });

  it('open body is not inert', () => {
    const html = renderToStaticMarkup(animated(true));
    expect(html).not.toContain('inert');
    expect(html).toContain('aria-expanded="true"');
  });
});
