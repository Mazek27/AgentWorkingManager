import { NOTE_ENTRIES_IN_DETAIL, NOTE_ENTRIES_PAGE_DEFAULT, type NoteEntriesPage, type NoteEntry } from '@awm/shared';
import { countLabel } from '@/lib/format';

/** Page param of a paged note-entry list: the oldest entry loaded so far (absent on the first page) and the size. */
export interface NoteEntriesParam {
  beforeId?: string;
  limit: number;
}

/**
 * First page of the task's entry list once "Load older entries" is clicked: the newest NOTE_ENTRIES_IN_DETAIL (what
 * TaskDetail already shows) plus one page of older ones, in one request.
 */
export const TASK_ENTRIES_FIRST_PAGE: NoteEntriesParam = { limit: NOTE_ENTRIES_IN_DETAIL + NOTE_ENTRIES_PAGE_DEFAULT };

/** First page of a subtask's entries in its row details. */
export const SUBTASK_ENTRIES_FIRST_PAGE: NoteEntriesParam = { limit: 20 };

/** Query string of `GET /api/tasks/:id/note-entries` for one page. */
export function noteEntriesQuery(param: NoteEntriesParam, subtaskId?: string): string {
  const q = new URLSearchParams({ limit: String(param.limit) });
  if (param.beforeId) q.set('beforeId', param.beforeId);
  if (subtaskId) q.set('subtaskId', subtaskId);
  return `?${q.toString()}`;
}

/** Next page after the loaded ones (newest first): from the oldest entry loaded; undefined when all are loaded. */
export function nextNoteEntriesParam(
  pages: NoteEntriesPage[],
  limit = NOTE_ENTRIES_PAGE_DEFAULT,
): NoteEntriesParam | undefined {
  const last = pages.at(-1);
  const oldest = last?.entries.at(-1);
  if (!last || !oldest) return undefined;
  const loaded = pages.reduce((n, p) => n + p.entries.length, 0);
  return loaded < last.total ? { beforeId: oldest.id, limit } : undefined;
}

/** The loaded pages (each newest first) as one list, oldest first, the way the timeline shows them. */
export function entriesOldestFirst(pages: NoteEntriesPage[]): NoteEntry[] {
  return pages.flatMap((p) => p.entries).reverse();
}

/** "1 older entry" / "N older entries" when only the newest `shown` of `total` entries are shown; '' when all are. */
export function olderEntriesLabel(total: number, shown: number): string {
  const n = total - shown;
  return n > 0 ? countLabel(n, 'older entry', 'older entries') : '';
}

/** Total of the newest loaded page (counts every visible entry; 0 before anything is loaded). */
export function entriesTotal(pages: NoteEntriesPage[]): number {
  return pages[0]?.total ?? 0;
}
