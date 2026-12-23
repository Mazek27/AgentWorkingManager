import type { NoteEntry, Subtask } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { NoteEntriesList } from './NoteEntriesList';

const NOW = Date.parse('2026-10-08T12:00:00.000Z');

const entry = (over: Partial<NoteEntry> = {}): NoteEntry => ({
  id: 'e1',
  taskId: 't1',
  subtaskId: null,
  body: 'Found the bug in `lib.ts`',
  agentId: 'a1',
  agentName: 'claude-code-3f2a9c',
  userId: null,
  userName: null,
  createdAt: '2026-10-08T11:55:00.000Z',
  ...over,
});

const sub = { id: 's1', title: 'Write tests' } as Subtask;

describe('NoteEntriesList', () => {
  it('renders author, relative time, body and the subtask of each entry', () => {
    const html = renderStatic(
      <NoteEntriesList
        taskId="t1"
        entries={[entry(), entry({ id: 'e2', agentName: null, agentId: null, subtaskId: 's1', body: 'from the UI' })]}
        total={2}
        subtasks={[sub]}
        now={NOW}
      />,
    );
    expect(html).toContain('aria-label="Note entries"');
    expect(html).toContain('claude-code-3f2a9c');
    expect(html).toContain('5m ago');
    expect(html).toContain('dateTime="2026-10-08T11:55:00.000Z"');
    expect(html).toContain('Found the bug');
    expect(html).toContain('from the UI');
    expect(html).toContain('You');
    expect(html).toContain('on &quot;Write tests&quot;');
    // A title without spaces must not widen the page at 390 px.
    expect(html).toContain('<p class="mb-1 wrap-anywhere text-xs text-muted">');
    expect(html).not.toContain('older entr');
  });

  it('offers to load the entries older than the embedded window', () => {
    const html = renderStatic(<NoteEntriesList taskId="t1" entries={[entry()]} total={3} subtasks={[]} now={NOW} />);
    expect(html).toMatch(/<button[^>]*>Show 2 older entries<\/button>/);
  });

  it('renders nothing without entries', () => {
    expect(renderStatic(<NoteEntriesList taskId="t1" entries={[]} total={0} subtasks={[]} now={NOW} />)).toBe('');
  });
});
