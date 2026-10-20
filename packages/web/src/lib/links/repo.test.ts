import { describe, expect, it } from 'vitest';
import { blobHref, commitHref, repoBase, repoHost } from './repo';

describe('repoBase', () => {
  it('prefers repoUrl, falls back to githubRepo, else null', () => {
    expect(repoBase({ repoUrl: 'https://gitlab.com/g/p', githubRepo: 'o/r' })).toBe('https://gitlab.com/g/p');
    expect(repoBase({ repoUrl: null, githubRepo: 'o/r' })).toBe('https://github.com/o/r');
    expect(repoBase({ repoUrl: null, githubRepo: null })).toBeNull();
    expect(repoBase(undefined)).toBeNull();
  });
});

describe('repoHost', () => {
  it('detects GitLab by hostname and Bitbucket Cloud; everything else is GitHub-style', () => {
    expect(repoHost('https://gitlab.com/g/p')).toBe('gitlab');
    expect(repoHost('https://gitlab.example.org/g/p')).toBe('gitlab');
    expect(repoHost('https://git.example.org/gitlab-mirror/p')).toBe('github');
    expect(repoHost('https://bitbucket.org/w/r')).toBe('bitbucket');
    expect(repoHost('https://github.com/o/r')).toBe('github');
    expect(repoHost('https://gitea.example.org/o/r')).toBe('gitea');
    expect(repoHost('https://codeberg.org/o/r')).toBe('gitea');
    expect(repoHost('https://git.forgejo.example.org/o/r')).toBe('gitea');
    expect(repoHost('https://git.example.org/o/r')).toBe('github');
    expect(repoHost('not a url')).toBe('github');
  });
});

describe('commitHref', () => {
  it('uses the commit URL layout of the host', () => {
    expect(commitHref('abc1234', { repoUrl: 'https://github.com/o/r' })).toBe('https://github.com/o/r/commit/abc1234');
    expect(commitHref('abc1234', { repoUrl: 'https://gitea.example.org/o/r' })).toBe(
      'https://gitea.example.org/o/r/commit/abc1234',
    );
    expect(commitHref('abc1234', { repoUrl: 'https://gitlab.com/g/p' })).toBe(
      'https://gitlab.com/g/p/-/commit/abc1234',
    );
    expect(commitHref('abc1234', { repoUrl: 'https://bitbucket.org/w/r' })).toBe(
      'https://bitbucket.org/w/r/commits/abc1234',
    );
  });

  it('falls back to github.com/<githubRepo> and is null without a repository', () => {
    expect(commitHref('abc1234', { githubRepo: 'o/r' })).toBe('https://github.com/o/r/commit/abc1234');
    expect(commitHref('abc1234', {})).toBeNull();
    expect(commitHref('abc1234', null)).toBeNull();
  });
});

describe('blobHref', () => {
  it('uses the blob URL layout of the host and encodes each segment', () => {
    expect(blobHref('src/a b.ts', { repoUrl: 'https://github.com/o/r' })).toBe(
      'https://github.com/o/r/blob/HEAD/src/a%20b.ts',
    );
    expect(blobHref('a.ts', { repoUrl: 'https://gitlab.com/g/p' })).toBe('https://gitlab.com/g/p/-/blob/HEAD/a.ts');
    expect(blobHref('a.ts', { repoUrl: 'https://bitbucket.org/w/r' })).toBe('https://bitbucket.org/w/r/src/HEAD/a.ts');
    expect(blobHref('a b.ts', { repoUrl: 'https://codeberg.org/o/r' })).toBe(
      'https://codeberg.org/o/r/src/branch/HEAD/a%20b.ts',
    );
    expect(commitHref('abc1234', { repoUrl: 'https://codeberg.org/o/r' })).toBe(
      'https://codeberg.org/o/r/commit/abc1234',
    );
    expect(blobHref('a.ts', {})).toBeNull();
  });
});
