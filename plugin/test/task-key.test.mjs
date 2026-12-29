import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findTaskKeys } from './helpers/lib.mjs';

describe('findTaskKeys', () => {
  it.each([
    ['feat/awm-12-x', ['AWM-12']],
    ['AWM-12: fix', ['AWM-12']],
    ['[AWM-12]', ['AWM-12']],
    ['AWM-12 and awm-12 and ORB-3', ['AWM-12', 'ORB-3']],
    ['fooAWM-12', ['FOOAWM-12']], // a longer prefix is another key; the server resolves each match
    ['AWM-12x', []],
    ['AWM-012', []],
    ['1AWM-12', []],
    ['no key here', []],
    ['', []],
  ])('%j -> %j', (text, keys) => {
    expect(findTaskKeys(text)).toEqual(keys);
  });

  it('finds what TASK_KEY_IN_TEXT_SOURCE in @awm/shared finds', () => {
    const file = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages', 'shared', 'src', 'index.ts');
    const m = /export const TASK_KEY_IN_TEXT_SOURCE =\s*'([^']+)'/.exec(readFileSync(file, 'utf8'));
    expect(m).not.toBeNull();
    const shared = new RegExp(m[1].replaceAll('\\\\', '\\'), 'g');
    const keys = (text) => [...new Set([...text.matchAll(shared)].map((k) => `${k[1].toUpperCase()}-${k[2]}`))];
    const heads = ['', ' ', 'a', '1', '_', '-', '/', 'ą'];
    const bodies = [
      'A-1',
      'AB-1',
      'a1-9',
      '1A-9',
      'ABCDEFGHIJ-1',
      'ABCDEFGHIJK-1',
      'AB-123456789',
      'AB-1234567890',
      'AB-01',
    ];
    const texts = heads.flatMap((h) => bodies.flatMap((b) => ['', 'x', '1', ' ', '-2'].map((t) => h + b + t)));
    for (const text of texts.filter((_, i) => i % 3 === 0)) {
      expect(findTaskKeys(text), JSON.stringify(text)).toEqual(keys(text));
    }
  });
});
