import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMarkNotificationsRead, useNotificationToastFeed } from '@/api/queries/notifications';
import { type Notice, stackNotices } from '@/lib/notify/stackNotices';

/**
 * Live notices for the stack: the newest unread rows of the signed-in user's feed (`useNotificationToastFeed`, refetched
 * by `notification.changed`). Rows already unread when the feed first loads are not shown (they wait in the Inbox, like
 * the desktop toasts); later ones join. `dismiss` hides the row at once and marks it read through the existing API.
 */
export function useNotificationStack(): { notices: Notice[]; dismiss: (id: string) => void } {
  const feed = useNotificationToastFeed();
  const markRead = useMarkNotificationsRead();
  const rows = feed.data?.notifications;
  // Ids present before the stack started listening; seeded from the first data only.
  const baseline = useRef<Set<string> | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  if (rows && baseline.current === null) baseline.current = new Set(rows.map((r) => r.id));

  // Forget hidden ids once the feed no longer lists them as unread.
  useEffect(() => {
    if (!rows) return;
    const unread = new Set(rows.filter((r) => r.readAt === null).map((r) => r.id));
    setHidden((prev) => {
      const next = new Set([...prev].filter((id) => unread.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [rows]);

  const notices = useMemo(() => {
    const fresh = (rows ?? []).filter((r) => !baseline.current?.has(r.id));
    return stackNotices(fresh, { hidden });
  }, [rows, hidden]);

  const mutate = markRead.mutate;
  const dismiss = useCallback(
    (id: string) => {
      setHidden((prev) => new Set(prev).add(id));
      mutate({ ids: [id] });
    },
    [mutate],
  );
  return { notices, dismiss };
}
