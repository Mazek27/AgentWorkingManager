import type { NoteEntriesPage, NoteEntry } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  entriesOldestFirst,
  entriesTotal,
  nextNoteEntriesParam,
  noteEntriesQuery,
  olderEntriesLabel,
  TASK_ENTRIES_FIRST_PAGE,
} from './noteEntries';

const e = (id: string) => ({ id }) as NoteEntry;
const page = (ids: string[], total: number): NoteEntriesPage => ({ entries: ids.map(e), total });

describe('note entry paging', () => {
  it('builds the query string of a page', () => {
    expect(noteEntriesQuery({ limit: 20 })).toBe('?limit=20');
    expect(noteEntriesQuery({ limit: 50, beforeId: 'e9' }, 's1')).toBe('?limit=50&beforeId=e9&subtaskId=s1');
    expect(TASK_ENTRIES_FIRST_PAGE.limit).toBe(150);
  });

  it('continues from the oldest loaded entry until the total is loaded', () => {
    expect(nextNoteEntriesParam([page(['e5', 'e4'], 5)], 2)).toEqual({ beforeId: 'e4', limit: 2 });
    expect(nextNoteEntriesParam([page(['e5', 'e4'], 5), page(['e3', 'e2'], 5)], 2)).toEqual({
      beforeId: 'e2',
      limit: 2,
    });
    expect(nextNoteEntriesParam([page(['e5', 'e4'], 5), page(['e3', 'e2'], 5), page(['e1'], 5)], 2)).toBeUndefined();
    expect(nextNoteEntriesParam([page([], 0)])).toBeUndefined();
    expect(nextNoteEntriesParam([])).toBeUndefined();
  });

  it('flattens the pages oldest first and reads the total', () => {
    const pages = [page(['e5', 'e4'], 5), page(['e3'], 5)];
    expect(entriesOldestFirst(pages).map((x) => x.id)).toEqual(['e3', 'e4', 'e5']);
    expect(entriesTotal(pages)).toBe(5);
    expect(entriesTotal([])).toBe(0);
  });

  it('labels the entries not shown', () => {
    expect(olderEntriesLabel(100, 100)).toBe('');
    expect(olderEntriesLabel(101, 100)).toBe('1 older entry');
    expect(olderEntriesLabel(250, 100)).toBe('150 older entries');
  });
});
