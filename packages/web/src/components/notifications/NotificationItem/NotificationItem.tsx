import type { InAppNotification, NotifyKind } from '@awm/shared';
import { Link } from 'react-router';
import { WarningIcon } from '@/components/common/BadgeIcons';
import { RelativeTime } from '@/components/common/RelativeTime';
import { DueChip } from '@/components/tasks/DueChip';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Dot } from '@/components/ui/Dot';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import type { DotTone } from '@/lib/common/tones';
import { cn } from '@/lib/utils';

/** Dot hue of each notification kind (same hues as the status / activity dots). */
export const NOTIFICATION_KIND_TONES: Record<NotifyKind, DotTone> = {
  needsInput: 'purple',
  blocked: 'amber',
  done: 'green',
  inReview: 'accent',
  agentRegistered: 'neutral',
  orphaned: 'red',
  agentStale: 'red',
  statusChanged: 'accent',
  mentioned: 'purple',
  due: 'amber',
  projectDigest: 'neutral',
};

/**
 * The due chip of a `due` notification, in the shared DueChip form. The notification carries no due date field, so the
 * date is read from the overdue body (`(due YYYY-MM-DD)`); without it the chip is the same Alert / soon form from the
 * title ("Task overdue" / "Task due soon").
 */
function DueNotificationChip({ notification: n }: { notification: InAppNotification }) {
  const date = /\(due (\d{4}-\d{2}-\d{2})\)/.exec(n.body ?? '')?.[1];
  if (date) return <DueChip task={{ dueDate: date, status: 'todo' }} />;
  return /overdue/i.test(n.title) ? (
    <Badge tone="red" semantic icon={<WarningIcon />}>
      overdue
    </Badge>
  ) : (
    <Badge tone="amber">due soon</Badge>
  );
}

/**
 * One row of the Notifications tab: kind dot, title, body (2 lines), actor and time. The text links to the
 * notification's `url` and marks it read on click; unread rows have an accent dot, a bold title and a "Mark read"
 * icon button.
 */
export function NotificationItem({
  notification: n,
  now,
  onRead,
  disabled = false,
}: {
  notification: InAppNotification;
  now: number;
  /** Marks the row read (click on the link, or the icon button). */
  onRead: (id: string) => void;
  disabled?: boolean;
}) {
  const unread = n.readAt === null;
  return (
    <li
      className={cn('flex items-start gap-3 border-b border-line px-5 py-3', unread && 'bg-accent-bg/40')}
      data-unread={unread || undefined}
    >
      <span className="mt-1.5">
        <Dot tone={NOTIFICATION_KIND_TONES[n.kind]} />
      </span>
      <Link
        to={n.url}
        onClick={unread ? () => onRead(n.id) : undefined}
        className="min-w-0 flex-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <p className="flex flex-wrap items-center gap-2">
          <span className={cn('text-sm', unread ? 'font-semibold' : 'font-medium text-fg-body')}>{n.title}</span>
          {n.kind === 'due' && <DueNotificationChip notification={n} />}
        </p>
        {n.body && <p className="line-clamp-2 whitespace-pre-line text-[13px] text-fg-body">{n.body}</p>}
        <p className="mt-0.5 text-xs text-muted">
          {n.actorName && <span>{n.actorName} · </span>}
          <RelativeTime iso={n.createdAt} now={now} format="short" />
        </p>
      </Link>
      {unread && (
        <>
          <Dot tone="accent" label="Unread" className="mt-1.5" />
          <Tip content="Mark read">
            <Button variant="icon" aria-label="Mark read" disabled={disabled} onClick={() => onRead(n.id)}>
              <Icon name="check" />
            </Button>
          </Tip>
        </>
      )}
    </li>
  );
}
