import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NotesEditor } from './NotesEditor';

const noop = () => {};

describe('NotesEditor', () => {
  it('starts with the current notes in a mono textarea, with Save notes / Cancel', () => {
    const html = renderToStaticMarkup(
      <NotesEditor notes={'line 1\nline 2'} idPrefix="task" onSave={() => Promise.resolve()} onClose={noop} />,
    );
    expect(html).toContain('<label for="task-notes-edit" class="sr-only">Notes</label>');
    expect(html).toMatch(
      /<textarea class="[^"]*font-mono text-xs" id="task-notes-edit" rows="4" maxLength="20000" autofocus="">line 1\nline 2<\/textarea>/,
    );
    expect(html).toContain('saving replaces the whole text');
    expect(html).toContain('>Save notes</button>');
    expect(html).toContain('>Cancel</button>');
  });

  it('shows pending and the save error', () => {
    const html = renderToStaticMarkup(
      <NotesEditor
        notes={null}
        idPrefix="sub-1"
        pending
        error={new Error('stale')}
        onSave={() => Promise.resolve()}
        onClose={noop}
      />,
    );
    expect(html).toMatch(/disabled="">Saving...<\/button>/);
    expect(html).toContain('<p role="alert" class="text-xs text-red-text">stale</p>');
  });
});
