import { describe, expect, it } from 'vitest';
import { handoffMarkdown, noteMarkdown } from './handoffMarkdown';

describe('handoffMarkdown', () => {
  it('lists changed, files and remaining', () => {
    expect(handoffMarkdown({ changed: ' Did it ', files: ['a.ts', 'b/c.md'], remaining: '- fix x' })).toBe(
      '## Changed\n\nDid it\n\n## Files\n\n- `a.ts`\n- `b/c.md`\n\n## Remaining\n\n- fix x\n',
    );
  });

  it('skips an empty file list and says nothing remains', () => {
    expect(handoffMarkdown({ changed: 'x', files: [], remaining: '  ' })).toBe(
      '## Changed\n\nx\n\n## Remaining\n\nnothing\n',
    );
  });

  it('formats a note', () => {
    expect(noteMarkdown('bot', '2026-11-03T10:00:00.000Z', 'hi\n')).toBe('**bot** · 2026-11-03T10:00:00.000Z\n\nhi\n');
  });
});
