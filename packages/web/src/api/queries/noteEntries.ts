import { NOTE_ENTRIES_PAGE_DEFAULT, type NoteEntriesPage } from '@awm/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';
import { type NoteEntriesParam, nextNoteEntriesParam, noteEntriesQuery } from '@/lib/notes/noteEntries';

/**
 * Note entries of a task (all) or of one subtask, newest first (`GET /api/tasks/:id/note-entries`, `beforeId` = the
 * oldest entry loaded). Lazy: fetched only while `enabled`. Lives under `keys.noteEntries(taskId)`, which
 * `task.changed` invalidates; a refetch reloads the loaded pages from the newest one.
 */
export function useNoteEntryPages(
  taskId: string,
  { subtaskId, first, enabled }: { subtaskId?: string; first: NoteEntriesParam; enabled: boolean },
) {
  return useInfiniteQuery({
    queryKey: keys.noteEntryPages(taskId, subtaskId),
    initialPageParam: first,
    queryFn: ({ pageParam }) =>
      apiFetch<NoteEntriesPage>(
        `/api/tasks/${encodeURIComponent(taskId)}/note-entries${noteEntriesQuery(pageParam, subtaskId)}`,
      ),
    getNextPageParam: (_last, pages) => nextNoteEntriesParam(pages, NOTE_ENTRIES_PAGE_DEFAULT),
    enabled,
  });
}
