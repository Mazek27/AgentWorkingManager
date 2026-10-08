import { describe, expect, it } from 'vitest';
import type { DocumentMeta, NoteEntry, Subtask } from '@awm/shared';
import { renderStatic } from '@/test/renderStatic';
import { NoteEntriesList, documentsLabel, olderEntriesLabel } from './NoteEntriesList';

const NOW = Date.parse('2026-10-08T12:00:00.000Z');

const entry = (over: Partial<NoteEntry> = {}): NoteEntry => ({
  id: 'e1',
  taskId: 't1',
  subtaskId: null,
  body: 'Found the bug in `lib.ts`',
  agentId: 'a1',
  agentName: 'claude-code-3f2a9c',
  createdAt: '2026-10-08T11:55:00.000Z',
  ...over,
});

const doc = (id: string): DocumentMeta => ({
  id,
  taskId: 't1',
  subtaskId: null,
  name: `${id}.md`,
  size: 10,
  version: 1,
  agentId: null,
  agentName: null,
  createdAt: '2026-10-08T11:00:00.000Z',
  updatedAt: '2026-10-08T11:00:00.000Z',
});

const sub = { id: 's1', title: 'Write tests' } as Subtask;

describe('NoteEntriesList', () => {
  it('labels older entries and documents', () => {
    expect(olderEntriesLabel(100, 100)).toBe('');
    expect(olderEntriesLabel(101, 100)).toBe('1 older entry');
    expect(olderEntriesLabel(250, 100)).toBe('150 older entries');
    expect(documentsLabel(0)).toBe('');
    expect(documentsLabel(1)).toBe('1 document');
    expect(documentsLabel(3)).toBe('3 documents');
  });

  it('renders author, relative time, body and the subtask of each entry', () => {
    const html = renderStatic(
      <NoteEntriesList
        entries={[entry(), entry({ id: 'e2', agentName: null, agentId: null, subtaskId: 's1', body: 'from the UI' })]}
        total={2}
        documents={[]}
        subtasks={[sub]}
        now={NOW}
      />,
    );
    expect(html).toContain('claude-code-3f2a9c');
    expect(html).toContain('5m ago');
    expect(html).toContain('dateTime="2026-10-08T11:55:00.000Z"');
    expect(html).toContain('Found the bug');
    expect(html).toContain('from the UI');
    expect(html).toContain('You');
    expect(html).toContain('Write tests');
    expect(html).not.toContain('older entr');
  });

  it('shows the older-entries hint and the document count', () => {
    const html = renderStatic(<NoteEntriesList entries={[entry()]} total={3} documents={[doc('a'), doc('b')]} subtasks={[]} now={NOW} />);
    expect(html).toContain('2 older entries');
    expect(html).toContain('2 documents');
  });

  it('links each document name to its raw download', () => {
    const html = renderStatic(<NoteEntriesList entries={[]} total={0} documents={[doc('a'), doc('b')]} subtasks={[]} now={NOW} />);
    expect(html).toContain('href="/api/documents/a?raw=1"');
    expect(html).toContain('href="/api/documents/b?raw=1"');
    expect(html).toMatch(/<a [^>]*>a\.md<\/a>/);
    expect(html).toMatch(/<a [^>]*>b\.md<\/a>/);
  });

  it('renders nothing without entries and documents', () => {
    expect(renderStatic(<NoteEntriesList entries={[]} total={0} documents={[]} subtasks={[]} now={NOW} />)).toBe('');
  });
});
