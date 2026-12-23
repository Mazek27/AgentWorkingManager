import type { WaitingItem } from '@awm/shared';
import { Link } from 'react-router';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { blocksText } from '@/lib/inbox/inbox';
import { taskPath } from '@/lib/nav/hrefs';

/** Inbox row of something only the human can do: an owner-action task, or one action of a done task's handoff. */
export function OwnerTaskRow({ item, now }: { item: WaitingItem; now: number }) {
  return (
    <Link
      to={taskPath(item.projectId, item.taskId)}
      className="flex flex-col gap-1 border-t border-line px-5 py-3.5 last:border-b hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
    >
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
        <Badge tone="purple">your action</Badge>
        <span>
          {item.kind === 'handoff' ? 'handed off' : 'created'}{' '}
          <RelativeTime iso={item.since} now={now} format="compact" />
        </span>
      </span>
      <span className="break-words text-[13.5px] font-semibold">{item.text ?? item.taskTitle}</span>
      <span className="flex min-w-0 items-center gap-2 text-xs text-fg-body">
        {item.taskKey && <span className="shrink-0 font-mono text-[11px] text-muted">{item.taskKey}</span>}
        <span className="min-w-0 truncate text-muted">{item.text ? item.taskTitle : item.projectName}</span>
      </span>
      {item.blocks.length > 0 && <span className="break-words text-xs text-amber-text">{blocksText(item.blocks)}</span>}
    </Link>
  );
}
