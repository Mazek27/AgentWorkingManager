import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { NotesHeaderMeta } from './NotesHeaderMeta';

const NOW = Date.parse('2026-10-08T12:00:00Z');

describe('NotesHeaderMeta', () => {
  it('renders the version and the edited chip', () => {
    const html = renderStatic(
      <NotesHeaderMeta
        notes={{ version: 3, updatedByName: 'Karol', updatedAt: new Date(NOW - 2 * 3_600_000).toISOString() }}
        now={NOW}
      />,
    );
    expect(html).toContain('v3');
    expect(html).toContain('edited 2h ago by Karol');
  });

  it('renders nothing for never-written notes', () => {
    expect(
      renderStatic(<NotesHeaderMeta notes={{ version: 0, updatedByName: null, updatedAt: null }} now={NOW} />),
    ).toBe('');
  });
});
