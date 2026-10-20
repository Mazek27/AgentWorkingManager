import type { NoteEntriesPage, NoteEntry } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { SUBTASK_ENTRIES_FIRST_PAGE } from '@/lib/notes/noteEntries';
import { renderStatic } from '@/test/renderStatic';
import { SubtaskEntries } from './SubtaskEntries';

const NOW = Date.parse('2026-10-08T12:00:00.000Z');

const entry = (id: string, body: string): NoteEntry => ({
  id,
  taskId: 't1',
  subtaskId: 's1',
  body,
  agentId: null,
  agentName: 'bob',
  userId: null,
  userName: null,
  createdAt: '2026-10-08T11:50:00.000Z',
});

const seeded = (page: NoteEntriesPage) =>
  [[keys.noteEntryPages('t1', 's1'), { pages: [page], pageParams: [SUBTASK_ENTRIES_FIRST_PAGE] }]] as const;

describe('SubtaskEntries', () => {
  it('renders the loaded entries oldest first, compact, with the older-entries button', () => {
    const html = renderStatic(<SubtaskEntries taskId="t1" subtaskId="s1" now={NOW} />, {
      data: seeded({ entries: [entry('e2', 'second'), entry('e1', 'first')], total: 5 }),
    });
    expect(html).toContain('aria-label="Subtask note entries"');
    expect(html.indexOf('first')).toBeLessThan(html.indexOf('second'));
    expect(html).toContain('bob');
    expect(html).toContain('10m ago');
    expect(html).toMatch(/<button[^>]*>Show 3 older entries<\/button>/);
  });

  it('renders nothing while there are no entries', () => {
    expect(
      renderStatic(<SubtaskEntries taskId="t1" subtaskId="s1" now={NOW} />, {
        data: seeded({ entries: [], total: 0 }),
      }),
    ).toBe('');
  });
});
