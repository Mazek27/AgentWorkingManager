import type { NoteEntry, Subtask } from '@awm/shared';
import { useState } from 'react';
import { useNoteEntryPages } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { NoteEntryItem } from '@/components/task/NoteEntryItem';
import { Button } from '@/components/ui/Button';
import { entriesOldestFirst, entriesTotal, olderEntriesLabel, TASK_ENTRIES_FIRST_PAGE } from '@/lib/notes/noteEntries';

/**
 * Note entries of a task, oldest first: the newest ones TaskDetail embeds, and once "Show N older entries" is
 * clicked, the paged list (`GET /api/tasks/:id/note-entries`, the embedded window plus a page of older entries,
 * then a page per click). Live updates refetch the loaded pages.
 */
export function NoteEntriesList({
  taskId,
  entries,
  total,
  subtasks,
  now = Date.now(),
}: {
  taskId: string;
  /** TaskDetail.noteEntries (newest NOTE_ENTRIES_IN_DETAIL, oldest first). */
  entries: NoteEntry[];
  total: number;
  subtasks: Pick<Subtask, 'id' | 'title'>[];
  now?: number;
}) {
  const [paging, setPaging] = useState(false);
  const pages = useNoteEntryPages(taskId, { first: TASK_ENTRIES_FIRST_PAGE, enabled: paging });
  const loaded = paging && pages.data ? pages.data.pages : null;
  const shown = loaded ? entriesOldestFirst(loaded) : entries;
  const older = olderEntriesLabel(loaded ? entriesTotal(loaded) : total, shown.length);
  const loading = paging && (pages.isPending || pages.isFetchingNextPage);
  if (shown.length === 0) return null;
  const subtaskTitle = (id: string | null) => (id ? subtasks.find((s) => s.id === id)?.title : undefined);

  const loadOlder = () => {
    if (!paging) setPaging(true);
    else void pages.fetchNextPage();
  };

  return (
    <div className="flex flex-col gap-2">
      {(older || loading) && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted" aria-live="polite">
          {loading ? (
            <span>Loading older entries...</span>
          ) : (
            <Button variant="link" className="text-xs" onClick={loadOlder}>
              Show {older}
            </Button>
          )}
          <MutationError error={pages.error} size="xs" prefix="Could not load older entries: " />
        </div>
      )}
      <ol aria-label="Note entries" className="flex flex-col gap-2">
        {shown.map((e) => (
          <NoteEntryItem key={e.id} entry={e} on={subtaskTitle(e.subtaskId)} now={now} />
        ))}
      </ol>
    </div>
  );
}
