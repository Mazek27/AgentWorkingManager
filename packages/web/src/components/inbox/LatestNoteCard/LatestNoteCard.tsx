import type { TaskDetail } from '@/api/queries/taskDetail';
import { cardVariants } from '@/components/ui/Card';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { latestNoteText } from '@/lib/inbox/inbox';
import { cn } from '@/lib/utils';

/** Inbox pane card under the task / subtask cards: the newest note of the task (entry, else the legacy notes paragraph). */
export function LatestNoteCard({ task, className }: { task: TaskDetail; className?: string }) {
  const note = latestNoteText(task);
  return (
    <div className={cardVariants({ className: cn('flex min-w-0 flex-col gap-2 px-4 py-3.5', className) })}>
      <Eyebrow as="div">Latest note from the agent</Eyebrow>
      {note ? (
        <p className="whitespace-pre-wrap break-words text-fg-body">{note}</p>
      ) : (
        <p className="text-sm text-muted">No notes yet.</p>
      )}
    </div>
  );
}
