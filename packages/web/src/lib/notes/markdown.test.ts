import { describe, expect, it } from 'vitest';
import type { RawStorage } from './markdown';
import { RAW_PREF_KEY, readRaw, safeUrl, writeRaw } from './markdown';

describe('safeUrl', () => {
  it('allows http, https, mailto and #anchor', () => {
    expect(safeUrl('http://example.com/a?b=1')).toBe('http://example.com/a?b=1');
    expect(safeUrl('https://example.com')).toBe('https://example.com');
    expect(safeUrl('HTTPS://EXAMPLE.COM')).toBe('HTTPS://EXAMPLE.COM');
    expect(safeUrl('mailto:me@example.com')).toBe('mailto:me@example.com');
    expect(safeUrl('#section-1')).toBe('#section-1');
    expect(safeUrl('  https://example.com  ')).toBe('https://example.com');
  });

  it('rejects javascript: in every obfuscated variant', () => {
    for (const url of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      '  javascript:alert(1)',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      '\u0001javascript:alert(1)',
      'java\u200bscript:alert(1)',
      'jav&#x61;script:alert(1)',
    ]) {
      expect(safeUrl(url), JSON.stringify(url)).toBeNull();
    }
  });

  it('rejects data:, vbscript:, file:, protocol-relative, relative and empty urls', () => {
    for (const url of [
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'ftp://example.com',
      '//example.com/x',
      '/relative/path',
      'relative/path',
      'example.com',
      '',
    ]) {
      expect(safeUrl(url), JSON.stringify(url)).toBeNull();
    }
    expect(safeUrl(null)).toBeNull();
    expect(safeUrl(undefined)).toBeNull();
  });
});

function fakeStorage(): RawStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

const throwing: RawStorage = {
  getItem() {
    throw new Error('blocked');
  },
  setItem() {
    throw new Error('blocked');
  },
};

describe('raw preference storage', () => {
  it('defaults to Rendered and round-trips the choice', () => {
    const storage = fakeStorage();
    expect(readRaw(storage)).toBe(false);
    expect(writeRaw(true, storage)).toBe(true);
    expect(storage.data.get(RAW_PREF_KEY)).toBe('1');
    expect(readRaw(storage)).toBe(true);
    writeRaw(false, storage);
    expect(readRaw(storage)).toBe(false);
  });

  it('tolerates a throwing localStorage', () => {
    expect(readRaw(throwing)).toBe(false);
    expect(writeRaw(true, throwing)).toBe(false);
  });

  it('tolerates a missing localStorage (node)', () => {
    expect(readRaw()).toBe(false);
    expect(writeRaw(true)).toBe(false);
  });
});
