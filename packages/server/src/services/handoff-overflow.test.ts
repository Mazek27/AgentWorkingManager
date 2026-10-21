import { SUMMARY_TEXT_MAX } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { cutSummaryText, handoffDocument } from './handoff-overflow.js';

describe('cutSummaryText', () => {
  it('returns text within the limit unchanged', () => {
    const t = 'a'.repeat(SUMMARY_TEXT_MAX);
    expect(cutSummaryText(t, 'h.md')).toBe(t);
  });

  it('cuts at the last paragraph boundary and appends the pointer', () => {
    const t = `${'a'.repeat(1000)}\n\n${'b'.repeat(500)}\n\n${'c'.repeat(3000)}`;
    const out = cutSummaryText(t, 'handoff-x.md');
    expect(out).toBe(`${'a'.repeat(1000)}\n\n${'b'.repeat(500)}\n\n(full text in document \`handoff-x.md\`)`);
    expect(out.length).toBeLessThanOrEqual(SUMMARY_TEXT_MAX);
  });

  it('falls back to newline, space, then a hard cut', () => {
    const a = 'a'.repeat(100);
    expect(cutSummaryText(`${a}\n${'b'.repeat(3000)}`, 'd').startsWith(`${a}\n\n(full`)).toBe(true);
    expect(cutSummaryText(`${a} ${'b'.repeat(3000)}`, 'd').startsWith(`${a}\n\n(full`)).toBe(true);
    const hard = cutSummaryText('z'.repeat(5000), 'd');
    expect(hard.startsWith('z'.repeat(1800))).toBe(true);
    expect(hard.length).toBeLessThanOrEqual(SUMMARY_TEXT_MAX);
  });
});

describe('handoffDocument', () => {
  it('renders the sections', () => {
    expect(handoffDocument('2026-01-02', { changed: 'C', remaining: '', files: ['a.ts'] })).toBe(
      '# Handoff 2026-01-02\n\n## Changed\n\nC\n\n## Remaining\n\nNone\n\n## Files\n\n- `a.ts`\n',
    );
  });
});
