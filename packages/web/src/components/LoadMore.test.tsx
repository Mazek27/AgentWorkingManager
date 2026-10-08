import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LoadMore } from './LoadMore';

const render = (hasNextPage: boolean, isFetchingNextPage: boolean) =>
  renderToStaticMarkup(<LoadMore hasNextPage={hasNextPage} isFetchingNextPage={isFetchingNextPage} onLoadMore={() => {}} />);

describe('LoadMore', () => {
  it('offers a "Load more" button while more pages exist (also without IntersectionObserver)', () => {
    const html = render(true, false);
    expect(html).toContain('Load more');
    expect(html).toContain('<button');
  });

  it('shows "Loading more..." while the next page loads', () => {
    const html = render(true, true);
    expect(html).toContain('Loading more...');
    expect(html).not.toContain('<button');
  });

  it('renders nothing on the last page', () => {
    expect(render(false, false)).toBe('');
  });
});
