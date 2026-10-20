import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findTaskKeys, TASK_KEY_IN_TEXT_SOURCE } from '../scripts/lib/taskKey.mjs';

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

  it('the regex source equals TASK_KEY_IN_TEXT_SOURCE in @awm/shared', () => {
    const file = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages', 'shared', 'src', 'index.ts');
    const m = /export const TASK_KEY_IN_TEXT_SOURCE =\s*'([^']+)'/.exec(readFileSync(file, 'utf8'));
    expect(m).not.toBeNull();
    expect(TASK_KEY_IN_TEXT_SOURCE).toBe(m[1]);
  });
});
