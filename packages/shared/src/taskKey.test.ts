import { describe, expect, it } from 'vitest';
import {
  deriveProjectKey,
  findTaskKeys,
  formatTaskKey,
  PROJECT_KEY_RE,
  ProjectKeySchema,
  parseTaskKey,
} from './index.js';

describe('findTaskKeys', () => {
  it.each([
    ['feat/awm-12-x', ['AWM-12']],
    ['AWM-12: fix', ['AWM-12']],
    ['[AWM-12]', ['AWM-12']],
    ['(awm-3)', ['AWM-3']],
    ['fooAWM-12', ['FOOAWM-12']],
    ['abcdefghijkAWM-12', []],
    ['1AWM-12', []],
    ['AWM-12x', []],
    ['AWM-012', []],
    ['a-1', []],
    ['AWM-0', []],
    ['AWM-1234567890', []],
    ['', []],
  ])('%j -> %j', (text, expected) => {
    expect(findTaskKeys(text)).toEqual(expected);
  });

  it('finds several keys in order and de-duplicates', () => {
    expect(findTaskKeys('fix ORB-7 and awm-12, see AWM-12 again; also x2-5')).toEqual(['ORB-7', 'AWM-12', 'X2-5']);
  });

  it('is stateless across calls', () => {
    expect(findTaskKeys('AWM-1')).toEqual(['AWM-1']);
    expect(findTaskKeys('AWM-1')).toEqual(['AWM-1']);
  });
});

describe('parseTaskKey / formatTaskKey', () => {
  it('parses and upper-cases', () => {
    expect(parseTaskKey('AWM-12')).toEqual({ projectKey: 'AWM', number: 12 });
    expect(parseTaskKey('awm-12')).toEqual({ projectKey: 'AWM', number: 12 });
    expect(parseTaskKey('  Awm-1 ')).toEqual({ projectKey: 'AWM', number: 1 });
  });
  it.each(['#AWM-12', 'AWM-012', 'AWM-0', 'AWM-', 'A-1', 'AWM-12x', 'x AWM-12', 'AWM-1234567890', 'abc', ''])(
    'rejects %j',
    (ref) => {
      expect(parseTaskKey(ref)).toBeNull();
    },
  );
  it('formats', () => {
    expect(formatTaskKey('AWM', 12)).toBe('AWM-12');
    expect(parseTaskKey(formatTaskKey('AB1', 999999999))).toEqual({ projectKey: 'AB1', number: 999999999 });
  });
});

describe('ProjectKeySchema', () => {
  it('trims and upper-cases', () => {
    expect(ProjectKeySchema.parse(' awm ')).toBe('AWM');
  });
  it.each(['a', '1ab', 'ab-c', 'abcdefghijk', ''])('rejects %j', (v) => {
    const r = ProjectKeySchema.safeParse(v);
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error.issues[0]!.message).toBe('Project key must be 2-10 letters/digits starting with a letter');
    }
  });
});

describe('deriveProjectKey', () => {
  it.each([
    ['AgentWorkingManager', 'AWM'],
    ['my project', 'MP'],
    ['board', 'BOA'],
    ['42 things', 'P4T'],
    ['2024', 'P202'],
    ['a', 'AX'],
    ['', 'PX'],
    ['!!!', 'PX'],
    ['Café Münster', 'CM'],
    ['one two three four five six seven', 'OTTFF'],
    ['XMLParser', 'XP'],
    ['agent-working_manager', 'AWM'],
  ])('%j -> %s', (name, key) => {
    const got = deriveProjectKey(name, []);
    expect(got).toBe(key);
    expect(got).toMatch(PROJECT_KEY_RE);
  });

  it('appends 2, 3, ... on collision (case-insensitive)', () => {
    expect(deriveProjectKey('AgentWorkingManager', ['awm'])).toBe('AWM2');
    expect(deriveProjectKey('AgentWorkingManager', ['AWM', 'AWM2'])).toBe('AWM3');
    expect(deriveProjectKey('board', new Set(['BOA']))).toBe('BOA2');
  });

  it('keeps the key within 10 characters', () => {
    expect(deriveProjectKey('a b c d e f', ['ABCDE'])).toBe('ABCDE2');
    const many = ['AWM', ...Array.from({ length: 8 }, (_, i) => `AWM${i + 2}`)];
    expect(deriveProjectKey('AgentWorkingManager', many)).toBe('AWM10');
  });
});
