import { useInfiniteScroll } from '../hooks/useInfiniteScroll';
import { btnLink, mutedText } from '../lib/ui';

/**
 * End of a paged list (List tab, each Board column): an invisible sentinel that loads the next page when it scrolls
 * into view, "Loading more..." while a page loads, and a "Load more" button (keyboard / screen readers, browsers
 * without IntersectionObserver). Renders nothing on the last page.
 */
export function LoadMore({
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
  className = '',
}: {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadMore: () => void;
  className?: string;
}) {
  const sentinel = useInfiniteScroll<HTMLDivElement>({ enabled: hasNextPage && !isFetchingNextPage, onLoadMore });
  if (!hasNextPage && !isFetchingNextPage) return null;
  return (
    <div ref={sentinel} className={`flex justify-center py-2 text-xs ${mutedText} ${className}`} aria-live="polite">
      {isFetchingNextPage ? (
        <span>Loading more...</span>
      ) : (
        <button type="button" className={btnLink} onClick={onLoadMore}>
          Load more
        </button>
      )}
    </div>
  );
}
