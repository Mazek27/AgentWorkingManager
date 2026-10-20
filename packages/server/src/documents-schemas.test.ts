import {
  AttachDocumentInput,
  AttachDocumentMcpInput,
  DOCUMENT_MAX_BYTES,
  DOCUMENT_MCP_MAX_CHARS,
  DocumentName,
  GetDocumentQuery,
  ListNoteEntriesQuery,
  utf8Bytes,
} from '@awm/shared';
import { describe, expect, it } from 'vitest';

describe('document and note-entry schemas', () => {
  it('utf8Bytes counts UTF-8 bytes', () => {
    expect(utf8Bytes('abc')).toBe(3);
    expect(utf8Bytes('ł')).toBe(2);
    expect(utf8Bytes('€')).toBe(3);
    expect(utf8Bytes('😀')).toBe(4);
    expect(utf8Bytes('')).toBe(0);
  });

  it('DocumentName accepts .md file names and rejects paths, other extensions and header-breaking characters', () => {
    for (const ok of ['spec.md', 'PLAN.MD', 'report 2026-10-08.md', 'ł-notatki.md']) {
      expect(DocumentName.safeParse(ok).success, ok).toBe(true);
    }
    expect(DocumentName.parse('  spec.md  ')).toBe('spec.md');
    for (const bad of [
      '',
      '.md',
      'a.txt',
      'a.md.txt',
      '../x.md',
      'dir/x.md',
      'dir\\x.md',
      'a\nb.md',
      'a\rb.md',
      'a"b.md',
      'C:x.md',
      `${'a'.repeat(118)}.md`,
    ]) {
      expect(DocumentName.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('AttachDocumentInput caps content at DOCUMENT_MAX_BYTES UTF-8 bytes and rejects empty content', () => {
    const ok = (content: string) => AttachDocumentInput.safeParse({ name: 'a.md', content }).success;
    expect(ok('x'.repeat(DOCUMENT_MAX_BYTES))).toBe(true);
    expect(ok('x'.repeat(DOCUMENT_MAX_BYTES + 1))).toBe(false);
    expect(ok('ł'.repeat(DOCUMENT_MAX_BYTES / 2))).toBe(true);
    expect(ok(`${'ł'.repeat(DOCUMENT_MAX_BYTES / 2)}x`)).toBe(false);
    expect(ok('')).toBe(false);
  });

  it('AttachDocumentMcpInput caps inline content at DOCUMENT_MCP_MAX_CHARS and points to the plugin script', () => {
    expect(
      AttachDocumentMcpInput.safeParse({ name: 'a.md', content: 'x'.repeat(DOCUMENT_MCP_MAX_CHARS) }).success,
    ).toBe(true);
    const tooLong = AttachDocumentMcpInput.safeParse({ name: 'a.md', content: 'x'.repeat(DOCUMENT_MCP_MAX_CHARS + 1) });
    expect(tooLong.success).toBe(false);
    expect(JSON.stringify(tooLong.error?.issues)).toContain('awm-doc.mjs');
  });

  it('ListNoteEntriesQuery defaults limit to 50, bounds it to 1..200 and normalises before to UTC', () => {
    const defaults = ListNoteEntriesQuery.parse({});
    expect(defaults.limit).toBe(50);
    expect(defaults.subtaskId).toBeUndefined();
    expect(defaults.before).toBeUndefined();
    expect(ListNoteEntriesQuery.parse({ limit: '200' }).limit).toBe(200);
    expect(ListNoteEntriesQuery.safeParse({ limit: '0' }).success).toBe(false);
    expect(ListNoteEntriesQuery.safeParse({ limit: '201' }).success).toBe(false);
    expect(ListNoteEntriesQuery.parse({ before: '2026-10-08T10:00:00+02:00' }).before).toBe('2026-10-08T08:00:00.000Z');
    expect(ListNoteEntriesQuery.safeParse({ before: 'yesterday' }).success).toBe(false);
  });

  it('GetDocumentQuery parses version and raw', () => {
    expect(GetDocumentQuery.parse({ version: '2', raw: '1' })).toEqual({ version: 2, raw: true });
    const none = GetDocumentQuery.parse({});
    expect(none.version).toBeUndefined();
    expect(none.raw).toBeUndefined();
    expect(GetDocumentQuery.safeParse({ version: '0' }).success).toBe(false);
    expect(GetDocumentQuery.parse({ raw: '' }).raw).toBeUndefined();
  });
});
