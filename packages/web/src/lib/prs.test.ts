import { describe, expect, it } from 'vitest';
import { prLabel } from './prs';

describe('prLabel', () => {
  it('reads the number of a GitHub pull request or a GitLab merge request', () => {
    expect(prLabel('https://github.com/o/r/pull/12')).toBe('PR #12');
    expect(prLabel('https://github.com/o/r/pull/12/files')).toBe('PR #12');
    expect(prLabel('https://gitlab.com/g/p/-/merge_requests/7')).toBe('PR #7');
  });

  it('falls back to the last path segment, else the whole URL', () => {
    expect(prLabel('https://bitbucket.org/o/r/pull-requests/3')).toBe('3');
    expect(prLabel('https://example.com/reviews/abc/?x=1')).toBe('abc');
    expect(prLabel('https://example.com')).toBe('https://example.com');
    expect(prLabel('https://example.com/')).toBe('https://example.com/');
  });
});
