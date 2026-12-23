import type { TaskIndex } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { archivableCount, epicsOf, NO_COUNTS, reorderHint, taskIndexOf } from './projectTasks';
import { EMPTY_FILTERS } from './taskFilters';

const t = (
  id: string,
  status: 'todo' | 'in_progress' | 'blocked' | 'done',
  extra: Partial<{ orphaned: boolean; openQuestions: number; archivedAt: string | null }> = {},
) => ({
  id,
  title: `Task ${id}`,
  status,
  orphaned: false,
  openQuestions: 0,
  archivedAt: null,
  ...extra,
});

describe('archivableCount', () => {
  it('is the done tasks not archived yet, never negative', () => {
    expect(archivableCount({ done: 5, archived: 2 })).toBe(3);
    expect(archivableCount(NO_COUNTS)).toBe(0);
    expect(archivableCount({ done: 0, archived: 2 })).toBe(0);
  });
});

describe('taskIndexOf', () => {
  it('maps ids to task refs (title + status)', () => {
    const index = taskIndexOf([t('a', 'todo'), t('b', 'done')]);
    expect(index.get('b')).toEqual({ id: 'b', title: 'Task b', status: 'done' });
    expect(index.has('zzz')).toBe(false);
  });

  it('takes the task index entries of GET /tasks/index', () => {
    const entries: TaskIndex['tasks'] = [
      {
        id: 'x',
        title: 'X',
        status: 'blocked',
        archivedAt: null,
        priority: 'p2',
        assignedAgentId: null,
        parentId: null,
        milestoneId: null,
        labelIds: [],
      },
    ];
    const index = taskIndexOf(entries);
    expect(index.get('x')).toEqual({ id: 'x', title: 'X', status: 'blocked' });
  });
});

describe('reorderHint', () => {
  it('names what to undo to get the full list in board order back', () => {
    expect(reorderHint(EMPTY_FILTERS, true)).toBe('Clear the filters to reorder');
    expect(reorderHint({ ...EMPTY_FILTERS, archived: true }, true)).toBe(
      'Clear the filters and hide archived tasks to reorder',
    );
    expect(reorderHint({ ...EMPTY_FILTERS, archived: true }, false)).toBe('Hide archived tasks to reorder');
    expect(reorderHint({ ...EMPTY_FILTERS, sort: 'priority' }, false)).toBe('Sort by board order to reorder');
    expect(reorderHint({ ...EMPTY_FILTERS, sort: 'priority' }, true)).toBe(
      'Clear the filters and sort by board order to reorder',
    );
    expect(reorderHint({ ...EMPTY_FILTERS, sort: 'due' }, false)).toBe('Sort by board order to reorder');
    expect(reorderHint({ ...EMPTY_FILTERS, sort: 'field:f1' }, false)).toBe('Sort by board order to reorder');
  });
});

describe('epicsOf', () => {
  it('lists the indexed tasks that are the parent of another indexed task, in index order', () => {
    const tasks = [
      { id: 'c1', title: 'Child 1', parentId: 'e2' },
      { id: 'e1', title: 'Epic 1', parentId: null },
      { id: 'e2', title: 'Epic 2', parentId: 'e1' },
      { id: 'c2', title: 'Orphan', parentId: 'gone' },
    ];
    expect(epicsOf(tasks)).toEqual([
      { id: 'e1', title: 'Epic 1' },
      { id: 'e2', title: 'Epic 2' },
    ]);
    expect(epicsOf([])).toEqual([]);
  });
});
