import { useNoteEntryPages } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { NoteEntryItem } from '@/components/task/NoteEntryItem';
import { Button } from '@/components/ui/Button';
import {
  entriesOldestFirst,
  entriesTotal,
  olderEntriesLabel,
  SUBTASK_ENTRIES_FIRST_PAGE,
} from '@/lib/notes/noteEntries';

/**
 * Note entries of one subtask in its expanded details (`GET /api/tasks/:id/note-entries?subtaskId=`), oldest first,
 * the newest 20 at first and "Show N older entries" for more. Fetched while the details are open.
 */
export function SubtaskEntries({
  taskId,
  subtaskId,
  now = Date.now(),
}: {
  taskId: string;
  subtaskId: string;
  now?: number;
}) {
  const pages = useNoteEntryPages(taskId, { subtaskId, first: SUBTASK_ENTRIES_FIRST_PAGE, enabled: true });
  const loaded = pages.data?.pages ?? [];
  const entries = entriesOldestFirst(loaded);
  const older = olderEntriesLabel(entriesTotal(loaded), entries.length);
  if (pages.error && entries.length === 0)
    return <MutationError error={pages.error} size="xs" prefix="Could not load the note entries: " />;
  if (entries.length === 0) return null;

  return (
    <div className="flex flex-col gap-1.5">
      {older &&
        (pages.isFetchingNextPage ? (
          <p className="text-xs text-muted">Loading older entries...</p>
        ) : (
          <Button variant="link" className="self-start text-xs" onClick={() => void pages.fetchNextPage()}>
            Show {older}
          </Button>
        ))}
      <ol aria-label="Subtask note entries" className="flex flex-col gap-1.5">
        {entries.map((e) => (
          <NoteEntryItem key={e.id} entry={e} now={now} compact />
        ))}
      </ol>
    </div>
  );
}
