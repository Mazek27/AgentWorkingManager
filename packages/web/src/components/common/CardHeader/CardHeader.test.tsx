import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CardHeader } from './CardHeader';

describe('CardHeader', () => {
  it('renders an h3 title, mono count and right-aligned action', () => {
    const html = renderToStaticMarkup(
      <CardHeader title="Agents" count={3} action={<button type="button">All</button>} />,
    );
    expect(html).toContain('border-b border-divider px-4 py-3');
    expect(html).toContain('<h3 class="text-[13px] font-bold">Agents</h3>');
    expect(html).toContain('<span class="font-mono text-[11px] text-muted">3</span>');
    expect(html).toContain('ml-auto');
    expect(html).toContain('<button');
  });

  it('heading level, id and className; no count or action when omitted', () => {
    const html = renderToStaticMarkup(<CardHeader title="Activity" as="h2" id="h-a" className="extra" />);
    expect(html).toContain('<h2 id="h-a"');
    expect(html).toContain('extra');
    expect(html).not.toContain('font-mono');
    expect(html).not.toContain('ml-auto');
  });
});
