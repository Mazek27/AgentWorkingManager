import type { TaskDetail } from '@awm/shared';
import { latestNoteParagraph } from '@/lib/inbox';
import { cardVariants } from '@/components/ui/Card';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { STATUS_STYLE, statusLabel } from '@/lib/status';

const MAX_SUBTASKS = 8;

/** The two info cards under a question: Subtasks `done / total` with a status glyph per row, and the latest note. */
export function TaskSummaryCards({ task }: { task: TaskDetail | undefined }) {
  if (!task) return null;
  const subtasks = task.subtasks.filter((s) => !s.deletedAt);
  const done = subtasks.filter((s) => s.status === 'done').length;
  const note = latestNoteParagraph(task.notes);
  const hidden = subtasks.length - MAX_SUBTASKS;
  return (
    <div className="grid max-w-[720px] grid-cols-[repeat(auto-fit,minmax(min(280px,100%),1fr))] gap-3.5">
      <div className={cardVariants({ className: 'flex flex-col gap-2 px-4 py-3.5' })}>
        <Eyebrow as="div" className="flex justify-between">
          <span>Subtasks</span>
          <span>
            {done} / {subtasks.length}
          </span>
        </Eyebrow>
        {subtasks.length === 0 && <p className="text-sm text-muted">No subtasks.</p>}
        {subtasks.slice(0, MAX_SUBTASKS).map((s) => {
          const g = STATUS_STYLE[s.status].glyph;
          return (
            <div
              key={s.id}
              className={`flex gap-2 ${s.status === 'done' ? 'text-muted' : s.status === 'in_progress' ? 'font-semibold' : ''}`}
            >
              <span className={g.className} aria-hidden>
                {g.glyph}
              </span>
              <span className="min-w-0 break-words">{s.title}</span>
              <span className="sr-only">({statusLabel(s.status)})</span>
            </div>
          );
        })}
        {hidden > 0 && <p className="text-xs text-muted">+{hidden} more on the task page</p>}
      </div>
      <div className={cardVariants({ className: 'flex flex-col gap-2 px-4 py-3.5' })}>
        <Eyebrow as="div">Latest note from the agent</Eyebrow>
        {note ? (
          <p className="whitespace-pre-wrap break-words text-fg-body">{note}</p>
        ) : (
          <p className="text-sm text-muted">No notes yet.</p>
        )}
      </div>
    </div>
  );
}
