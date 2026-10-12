import { describe, expect, it } from 'vitest';
import { isSameAsCurrent, notePreview, replacedByLabel } from './noteHistory';

describe('notePreview', () => {
  it('returns short text unchanged', () => {
    expect(notePreview('Just one line')).toEqual({ text: 'Just one line', truncated: false });
    expect(notePreview('a\nb')).toEqual({ text: 'a\nb', truncated: false });
  });

  it('keeps the first non-blank lines and marks the rest as truncated', () => {
    const body = '[2026-10-08T10:00:00Z] one\n\n[2026-10-08T11:00:00Z] two\n\n[2026-10-08T12:00:00Z] three';
    expect(notePreview(body)).toEqual({
      text: '[2026-10-08T10:00:00Z] one\n[2026-10-08T11:00:00Z] two…',
      truncated: true,
    });
  });

  it('trims surrounding blank lines and CRLF line ends', () => {
    expect(notePreview('\r\n  \r\nfirst  \r\nsecond\r\n\r\n')).toEqual({ text: 'first\nsecond', truncated: false });
  });

  it('cuts long text at the character limit', () => {
    const { text, truncated } = notePreview('x'.repeat(500), 2, 100);
    expect(truncated).toBe(true);
    expect(text).toHaveLength(100);
    expect(text.endsWith('…')).toBe(true);
  });

  it('respects a custom line count', () => {
    expect(notePreview('a\nb\nc', 1)).toEqual({ text: 'a…', truncated: true });
    expect(notePreview('a\nb\nc', 3)).toEqual({ text: 'a\nb\nc', truncated: false });
  });
});

describe('replacedByLabel', () => {
  it('names the agent, an unnamed agent, the named user, or the UI', () => {
    expect(replacedByLabel({ agentId: 'a1', agentName: 'claude-code', userName: null })).toBe('claude-code');
    expect(replacedByLabel({ agentId: 'a1', agentName: null, userName: null })).toBe('an agent');
    expect(replacedByLabel({ agentId: null, agentName: null, userName: 'Karol' })).toBe('Karol');
    expect(replacedByLabel({ agentId: null, agentName: null, userName: null })).toBe('you (UI)');
  });
});

describe('isSameAsCurrent', () => {
  it('compares ignoring surrounding whitespace; null current is empty', () => {
    expect(isSameAsCurrent('text', 'text')).toBe(true);
    expect(isSameAsCurrent(' text\n', 'text')).toBe(true);
    expect(isSameAsCurrent('text', 'other')).toBe(false);
    expect(isSameAsCurrent('text', null)).toBe(false);
    expect(isSameAsCurrent('  ', undefined)).toBe(true);
  });
});
