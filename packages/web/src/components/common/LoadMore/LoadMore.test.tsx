import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { autoLoadEnabled, LoadMore } from './LoadMore';

const render = (hasNextPage: boolean, isFetchingNextPage: boolean) =>
  renderToStaticMarkup(
    <LoadMore hasNextPage={hasNextPage} isFetchingNextPage={isFetchingNextPage} onLoadMore={() => {}} />,
  );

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

  it('offers a retry instead of loading by itself after a failed next page', () => {
    const html = renderToStaticMarkup(
      <LoadMore hasNextPage isFetchingNextPage={false} isError onLoadMore={() => {}} />,
    );
    expect(html).toContain('Could not load more tasks.');
    expect(html).toContain('Try again');
  });

  it('lets the sentinel load only with more pages, nothing fetching and no next-page error', () => {
    const base = { hasNextPage: true, isFetchingNextPage: false };
    expect(autoLoadEnabled(base)).toBe(true);
    expect(autoLoadEnabled({ ...base, hasNextPage: false })).toBe(false);
    expect(autoLoadEnabled({ ...base, isFetchingNextPage: true })).toBe(false);
    // A refetch of the loaded pages (live update) runs: wait for it rather than racing it.
    expect(autoLoadEnabled({ ...base, isFetching: true })).toBe(false);
    // A persistent error must not refire the observer forever.
    expect(autoLoadEnabled({ ...base, isError: true })).toBe(false);
  });

  it('renders nothing on the last page', () => {
    expect(render(false, false)).toBe('');
  });
});
