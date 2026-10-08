import { Button } from '@/components/ui/Button';
import { cn } from '@/lib/utils';

/** The bits of a TanStack infinite query the button reads (`useProjectActivity` / `useTaskActivity`). */
export interface ActivityFeedLike {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: (opts?: { cancelRefetch?: boolean }) => unknown;
}

/**
 * "Earlier activity" under a paged activity feed (the List aside, the task page): loads the next page
 * (`ACTIVITY_PAGE` entries); "Loading..." while it runs; nothing once every page is loaded.
 */
export function EarlierActivity({ feed, className }: { feed: ActivityFeedLike; className?: string }) {
  if (!feed.hasNextPage) return null;
  return (
    <Button
      variant="link"
      className={cn('self-start', className)}
      disabled={feed.isFetchingNextPage}
      // cancelRefetch: false, so a page appended while an event refetches the feed never cancels that refetch.
      onClick={() => void feed.fetchNextPage({ cancelRefetch: false })}
    >
      {feed.isFetchingNextPage ? 'Loading...' : 'Earlier activity'}
    </Button>
  );
}
