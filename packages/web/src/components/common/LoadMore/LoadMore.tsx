import { Button } from '@/components/ui/Button';
import { useInfiniteScroll } from '@/hooks/useInfiniteScroll';
import { cn } from '@/lib/utils';

/**
 * Whether the sentinel may load the next page by itself: more pages, no fetch running (a next page, or a refetch of
 * the loaded ones) and the last next-page fetch did not fail (a persistent error would otherwise refire forever;
 * "Load more" retries).
 */
export function autoLoadEnabled({
  hasNextPage,
  isFetching = false,
  isFetchingNextPage,
  isError = false,
}: {
  hasNextPage: boolean;
  isFetching?: boolean;
  isFetchingNextPage: boolean;
  isError?: boolean;
}): boolean {
  return hasNextPage && !isFetching && !isFetchingNextPage && !isError;
}

/**
 * End of a paged list (List tab, each Board column): an invisible sentinel that loads the next page when it scrolls
 * into view, "Loading more..." while a page loads, and a "Load more" button (keyboard / screen readers, browsers
 * without IntersectionObserver, retry after an error). Renders nothing on the last page.
 */
export function LoadMore({
  hasNextPage,
  isFetchingNextPage,
  isFetching = false,
  isError = false,
  onLoadMore,
  className,
}: {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  /** A refetch of the loaded pages runs: the sentinel waits for it (then fires again if still in view). */
  isFetching?: boolean;
  /** The last next-page fetch failed: no automatic retries. */
  isError?: boolean;
  onLoadMore: () => void;
  className?: string;
}) {
  const sentinel = useInfiniteScroll<HTMLDivElement>({
    enabled: autoLoadEnabled({ hasNextPage, isFetching, isFetchingNextPage, isError }),
    onLoadMore,
  });
  if (!hasNextPage && !isFetchingNextPage) return null;
  return (
    <div
      ref={sentinel}
      className={cn('flex justify-center gap-2 py-2 text-xs text-muted', className)}
      aria-live="polite"
    >
      {isFetchingNextPage ? (
        <span>Loading more...</span>
      ) : (
        <>
          {isError && <span className="text-red-text">Could not load more tasks.</span>}
          <Button variant="link" onClick={onLoadMore}>
            {isError ? 'Try again' : 'Load more'}
          </Button>
        </>
      )}
    </div>
  );
}
