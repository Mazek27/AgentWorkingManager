import type { ProjectNotes } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { NotesConflictAlert } from './NotesConflictAlert';

const latest = { notes: 'x', version: 7, updatedAt: '2026-10-08T10:00:00.000Z', updatedByName: 'main' } as ProjectNotes;
const noop = () => {};

describe('NotesConflictAlert', () => {
  it('names the editor and the new version and offers both actions', () => {
    const html = renderStatic(
      <NotesConflictAlert latest={latest} pending={false} onLoadLatest={noop} onOverwrite={noop} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('changed by main meanwhile');
    expect(html).toContain('(now v7)');
    expect(html).toContain('conflict: v7 on the server');
    expect(html).toContain('Reload');
    expect(html).toContain('Overwrite');
  });

  it('falls back to "someone" and disables Overwrite while saving', () => {
    const html = renderStatic(<NotesConflictAlert latest={undefined} pending onLoadLatest={noop} onOverwrite={noop} />);
    expect(html).toContain('changed by someone meanwhile');
    expect(html).not.toContain('(now v');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Overwrite/);
  });
});
