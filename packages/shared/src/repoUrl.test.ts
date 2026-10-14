import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  RegisterAgentInput,
  RegisterWorkerInput,
  canonicalRepoUrl,
  effectiveGithubRepo,
  githubRepoFromUrl,
  sameRepoUrl,
} from './index.js';

/** The one case table, shared with the plugin copy (plugin/test/hooks.test.mjs runs it against plugin/hooks/scripts/lib.mjs). */
type Cases = {
  canonical: [string, string][];
  invalid: (string | null)[];
  odd: unknown[];
  same: [string | null, string | null, boolean][];
};
const cases = JSON.parse(readFileSync(new URL('./repoUrl.cases.json', import.meta.url), 'utf8')) as Cases;

describe('canonicalRepoUrl', () => {
  it.each(cases.canonical)('%j -> %s', (raw, expected) => {
    expect(canonicalRepoUrl(raw)).toBe(expected);
  });

  it.each([...cases.invalid, undefined].map((raw) => [raw]))('%j -> null', (raw) => {
    expect(canonicalRepoUrl(raw)).toBeNull();
  });

  it('never throws on odd input', () => {
    for (const raw of [...cases.odd, 'x'.repeat(10_000)]) {
      expect(() => canonicalRepoUrl(raw as string)).not.toThrow();
    }
  });
});

describe('sameRepoUrl', () => {
  it.each(cases.same)('%j vs %j -> %s', (a, b, expected) => {
    expect(sameRepoUrl(a, b)).toBe(expected);
  });

  it('is false when either side is undefined', () => {
    expect(sameRepoUrl('https://github.com/o/r', undefined)).toBe(false);
    expect(sameRepoUrl(undefined, undefined)).toBe(false);
  });
});

describe('register inputs accept any remote form', () => {
  it.each([RegisterAgentInput, RegisterWorkerInput])('repoUrl is an optional trimmed string', (schema) => {
    const base =
      schema === RegisterAgentInput
        ? { name: 'a', project: 'p' }
        : { project: 'p', host: 'h', slot: 1, version: '1.0.0' };
    expect(schema.parse(base)).not.toHaveProperty('repoUrl');
    expect(schema.parse({ ...base, repoUrl: ' git@github.com:o/r.git ' }).repoUrl).toBe('git@github.com:o/r.git');
    expect(schema.parse({ ...base, repoUrl: 'not a url' }).repoUrl).toBe('not a url');
    expect(schema.safeParse({ ...base, repoUrl: 'x'.repeat(501) }).success).toBe(false);
  });
});

describe('github helpers stay unchanged', () => {
  it('githubRepoFromUrl and effectiveGithubRepo still read https URLs only', () => {
    expect(githubRepoFromUrl('https://github.com/o/r.git')).toBe('o/r');
    expect(githubRepoFromUrl('git@github.com:o/r.git')).toBeNull();
    expect(effectiveGithubRepo({ githubRepo: null, repoUrl: 'https://github.com/o/r' })).toBe('o/r');
  });
});
