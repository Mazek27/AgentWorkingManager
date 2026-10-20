import { formatGithubRef } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  externalRefChip,
  externalRefLabel,
  externalRefUrl,
  GITHUB_SETUP_HINT,
  githubUnavailableReason,
  importResultText,
  labelsParam,
  parseRepoInput,
} from './github';

describe('externalRef helpers', () => {
  it('format and parse round-trip into label, chip and URL', () => {
    const ref = formatGithubRef('octo/demo', 42);
    expect(externalRefLabel(ref)).toBe('octo/demo#42');
    expect(externalRefChip(ref)).toBe('#42');
    expect(externalRefUrl(ref)).toBe('https://github.com/octo/demo/issues/42');
  });

  it('unlinked is null; an unknown format keeps its raw label but has no chip / URL', () => {
    expect(externalRefLabel(null)).toBeNull();
    expect(externalRefChip(undefined)).toBeNull();
    expect(externalRefLabel('jira:ABC-1')).toBe('jira:ABC-1');
    expect(externalRefChip('jira:ABC-1')).toBeNull();
    expect(externalRefUrl('github:bad#1')).toBeNull();
  });
});

describe('parseRepoInput', () => {
  it('accepts owner/repo and github.com URLs', () => {
    expect(parseRepoInput(' octo/demo ')).toBe('octo/demo');
    expect(parseRepoInput('octo/demo.git')).toBe('octo/demo');
    expect(parseRepoInput('https://github.com/Octo/Demo/issues')).toBe('Octo/Demo');
  });

  it('rejects anything else', () => {
    for (const bad of ['', 'octo', 'octo/demo/x', 'https://gitlab.com/o/r', 'o r/x'])
      expect(parseRepoInput(bad)).toBeNull();
  });
});

describe('other helpers', () => {
  it('labelsParam cleans a comma list', () => {
    expect(labelsParam(' bug, ,p1,bug ')).toBe('bug,p1');
    expect(labelsParam('')).toBe('');
  });

  it('importResultText', () => {
    expect(importResultText({ created: [{ number: 1, taskId: 'a' }], skipped: [], errors: [] })).toBe(
      'Imported 1, skipped 0',
    );
    expect(
      importResultText({
        created: [],
        skipped: [{ number: 1, taskId: 'a' }],
        errors: [
          { number: 2, error: 'x' },
          { number: 3, error: 'y' },
        ],
      }),
    ).toBe('Imported 0, skipped 1, 2 errors');
  });

  it('githubUnavailableReason', () => {
    expect(githubUnavailableReason(undefined)).toBeNull();
    expect(githubUnavailableReason({ enabled: true, configured: true, tokenSource: 'env', reason: null })).toBeNull();
    expect(githubUnavailableReason({ enabled: true, configured: false, tokenSource: null, reason: 'x' })).toBe(
      GITHUB_SETUP_HINT,
    );
    expect(githubUnavailableReason({ enabled: false, configured: false, tokenSource: null, reason: 'off' })).toBe(
      'off',
    );
  });
});
