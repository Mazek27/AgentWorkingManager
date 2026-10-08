import type { Status, TaskDetail } from '@awm/shared';
import { statusLabel } from '../../lib/format';
import { latestNoteParagraph } from '../../lib/inbox';
import { card, eyebrow } from '../../lib/ui';

/** Glyph per subtask status: ✓ green done, ● accent in progress (row 600), ● amber blocked, ○ grey to do. */
const GLYPHS: Record<Status, { glyph: string; className: string }> = {
  done: { glyph: '✓', className: 'font-bold text-green' },
  in_progress: { glyph: '●', className: 'text-accent' },
  blocked: { glyph: '●', className: 'text-amber' },
  todo: { glyph: '○', className: 'text-col-todo' },
};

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
      <div className={`${card} flex flex-col gap-2 px-4 py-3.5`}>
        <div className={`flex justify-between ${eyebrow}`}>
          <span>Subtasks</span>
          <span>
            {done} / {subtasks.length}
          </span>
        </div>
        {subtasks.length === 0 && <p className="text-sm text-muted">No subtasks.</p>}
        {subtasks.slice(0, MAX_SUBTASKS).map((s) => {
          const g = GLYPHS[s.status];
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
      <div className={`${card} flex flex-col gap-2 px-4 py-3.5`}>
        <div className={eyebrow}>Latest note from the agent</div>
        {note ? (
          <p className="whitespace-pre-wrap break-words text-fg-body">{note}</p>
        ) : (
          <p className="text-sm text-muted">No notes yet.</p>
        )}
      </div>
    </div>
  );
}
