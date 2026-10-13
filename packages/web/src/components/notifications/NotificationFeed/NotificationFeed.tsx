import { useMarkNotificationsRead, useNotificationFeed } from '@/api/queries/notifications';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { LoadMore } from '@/components/common/LoadMore';
import { MutationError } from '@/components/common/MutationError';
import { NotificationItem } from '@/components/notifications/NotificationItem';
import { Button } from '@/components/ui/Button';
import { useTick } from '@/hooks/useTick';

/**
 * The signed-in user's in-app notifications (Inbox "Notifications" tab): newest first, infinite scroll, "Mark all
 * read". New rows arrive through `notification.changed` live events.
 */
export function NotificationFeed() {
  const feed = useNotificationFeed();
  const mark = useMarkNotificationsRead();
  const now = useTick();
  const rows = feed.data?.pages.flatMap((p) => p.notifications) ?? [];
  const unreadCount = feed.data?.pages[0]?.unreadCount ?? 0;
  return (
    <section aria-label="Notifications" className="flex min-w-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-3 px-5 pb-3 md:px-8">
        <p className="text-sm text-muted">{unreadCount > 0 ? `${unreadCount} unread` : 'All caught up'}</p>
        <Button disabled={unreadCount === 0 || mark.isPending} onClick={() => mark.mutate({ all: true })}>
          Mark all read
        </Button>
      </div>
      <MutationError error={mark.error} className="px-5 pb-2 md:px-8" />
      <MutationError error={feed.error} className="px-5 pb-2 md:px-8" />
      {feed.isPending && !feed.error && (
        <div className="px-5 md:px-8">
          <Loading />
        </div>
      )}
      {!feed.isPending && !feed.error && rows.length === 0 && (
        <div className="w-full max-w-[720px] px-5 md:px-8">
          <EmptyState title="No notifications yet" description="Changes to the tasks you watch, and anything addressed to you, show up here." />
        </div>
      )}
      {rows.length > 0 && (
        <ul className="max-w-[820px] border-t border-line">
          {rows.map((n) => (
            <NotificationItem key={n.id} notification={n} now={now} disabled={mark.isPending} onRead={(id) => mark.mutate({ ids: [id] })} />
          ))}
        </ul>
      )}
      <LoadMore
        hasNextPage={feed.hasNextPage}
        isFetchingNextPage={feed.isFetchingNextPage}
        isFetching={feed.isFetching}
        isError={feed.isFetchNextPageError}
        onLoadMore={() => void feed.fetchNextPage()}
      />
    </section>
  );
}
