import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ShimmerText, Skeleton } from './Skeleton';

describe('Skeleton', () => {
  it('sizes by number (px) or CSS length and is decorative', () => {
    const html = renderToStaticMarkup(<Skeleton width={120} height="2rem" radius={4} />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('awm-shimmer');
    expect(html).toContain('width:120px');
    expect(html).toContain('height:2rem');
    expect(html).toContain('border-radius:4px');
  });
  it('circle is round and as wide as it is high', () => {
    const html = renderToStaticMarkup(<Skeleton circle height={24} />);
    expect(html).toContain('border-radius:9999px');
    expect(html).toContain('width:24px');
  });
  it('ShimmerText wraps the text', () => {
    expect(renderToStaticMarkup(<ShimmerText>Thinking</ShimmerText>)).toContain('awm-shimmer-text');
  });
});
