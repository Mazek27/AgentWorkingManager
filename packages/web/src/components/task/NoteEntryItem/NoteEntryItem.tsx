import type { NoteEntry } from '@awm/shared';
import { MarkdownText } from '@/components/common/MarkdownText';
import { MessageActions } from '@/components/common/MessageActions';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Card } from '@/components/ui/Card';
import { noteMarkdown } from '@/lib/tasks/handoffMarkdown';
import { cn } from '@/lib/utils';

/**
 * One note entry as a list item: author ("You" for the UI), relative time, the subtask it is about (`on`), and the
 * Markdown body. `compact` = the smaller variant inside a subtask's details.
 */
export function NoteEntryItem({
  entry,
  on,
  now,
  compact = false,
}: {
  entry: NoteEntry;
  on?: string;
  now: number;
  compact?: boolean;
}) {
  return (
    <Card
      as="li"
      id={`note-${entry.id}`}
      className={cn('group/msg text-fg-body', compact ? 'px-3 py-2 text-xs' : 'px-4 py-3 text-[13px] leading-[19px]')}
    >
      <p className="mb-1 wrap-anywhere text-xs text-muted">
        {entry.agentName ?? entry.userName ?? 'You'} · <RelativeTime iso={entry.createdAt} now={now} />
        {on ? ` · on "${on}"` : ''}
      </p>
      <MarkdownText source={entry.body} />
      <MessageActions
        label="Note actions"
        markdown={noteMarkdown(entry.agentName ?? entry.userName ?? 'You', entry.createdAt, entry.body)}
        href={`#note-${entry.id}`}
      />
    </Card>
  );
}
