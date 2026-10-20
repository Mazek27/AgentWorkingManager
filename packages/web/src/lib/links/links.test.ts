import { describe, expect, it } from 'vitest';
import { commitHref, fileHref, linkCountText, linkRows, parseLinkInput, removeLinkPatch, removePrPatch } from './links';

const project = { rootPath: null, repoUrl: 'https://github.com/o/r' };

describe('commitHref / fileHref', () => {
  it('links commits to the repo when known', () => {
    expect(commitHref('abc1234', project)).toBe('https://github.com/o/r/commit/abc1234');
    expect(commitHref('abc1234', { githubRepo: 'o/r' })).toBe('https://github.com/o/r/commit/abc1234');
    expect(commitHref('abc1234', { rootPath: '/x' })).toBeNull();
    expect(commitHref('abc1234', undefined)).toBeNull();
  });

  it('opens files in the default editor (VS Code), whatever the repo', () => {
    expect(fileHref('src/a b.ts', project)).toBeNull();
    expect(fileHref('src/a.ts', { rootPath: 'C:\\repo', repoUrl: 'https://github.com/o/r' })).toBe(
      'vscode://file/C:/repo/src/a.ts',
    );
    expect(fileHref('src/a.ts', undefined)).toBeNull();
  });

  it('follows the chosen editor', () => {
    const p = { rootPath: '/home/me/repo', repoUrl: 'https://github.com/o/r' };
    expect(fileHref('src/a.ts', p, { editor: 'repo', customTemplate: '' })).toBe(
      'https://github.com/o/r/blob/HEAD/src/a.ts',
    );
    expect(fileHref('src/a.ts', p, { editor: 'none', customTemplate: '' })).toBeNull();
  });
});

describe('linkRows', () => {
  const p = { rootPath: '/home/me/repo', repoUrl: 'https://github.com/o/r' };

  it('lists files first, then commits with short SHAs', () => {
    expect(linkRows({ files: ['a.ts'], commits: ['abcdef1234'] }, p)).toEqual([
      { kind: 'files', value: 'a.ts', text: 'a.ts', href: 'vscode://file/home/me/repo/a.ts', reason: null },
      {
        kind: 'commits',
        value: 'abcdef1234',
        text: 'abcdef1',
        href: 'https://github.com/o/r/commit/abcdef1234',
        reason: null,
      },
    ]);
    expect(linkRows({ files: [], commits: [] }, undefined)).toEqual([]);
  });

  it('passes the editor prefs through and explains missing links', () => {
    const rows = linkRows(
      { files: ['a.ts'], commits: ['abcdef1'] },
      { rootPath: '/r' },
      { editor: 'repo', customTemplate: '' },
    );
    expect(rows[0]).toMatchObject({ href: null, reason: expect.stringContaining('Repository URL') as string });
    expect(rows[1]).toMatchObject({
      href: null,
      reason: 'Set the Repository URL in Settings → General to link commits.',
    });
  });
});

describe('linkCountText', () => {
  it('counts files and commits', () => {
    expect(linkCountText({ files: ['a', 'b'], commits: ['c'] })).toBe('2 files · 1 commit');
    expect(linkCountText({ files: ['a'], commits: [] })).toBe('1 file');
    expect(linkCountText({ files: [], commits: ['c', 'd'] })).toBe('2 commits');
    expect(linkCountText({ files: [], commits: [] })).toBe('');
  });
});

describe('removeLinkPatch', () => {
  it('drops one value from its list', () => {
    const links = { files: ['a', 'b'], commits: ['c'] };
    expect(removeLinkPatch(links, 'files', 'a')).toEqual({ files: ['b'] });
    expect(removeLinkPatch(links, 'commits', 'c')).toEqual({ commits: [] });
    expect(removeLinkPatch(links, 'files', 'zzz')).toEqual({ files: ['a', 'b'] });
  });
});

describe('parseLinkInput', () => {
  it('splits the fields into files and commits', () => {
    expect(parseLinkInput(' a.ts \n\nb.ts', 'abcdef1\n')).toEqual({
      links: { files: ['a.ts', 'b.ts'], commits: ['abcdef1'], prs: [] },
      error: null,
    });
    expect(parseLinkInput('', '  ')).toEqual({ links: { files: [], commits: [], prs: [] }, error: null });
  });

  it('rejects anything that is not a commit SHA', () => {
    expect(parseLinkInput('a.ts', 'abcdef1\nnope\n123')).toEqual({
      links: null,
      error: 'Not a commit SHA (7-40 hex chars): nope, 123',
    });
  });

  it('reads pull request URLs and rejects what PrUrlSchema rejects', () => {
    expect(parseLinkInput('', '', ' https://github.com/o/r/pull/12 \n\nhttp://git.local/mr/3')).toEqual({
      links: { files: [], commits: [], prs: ['https://github.com/o/r/pull/12', 'http://git.local/mr/3'] },
      error: null,
    });
    expect(parseLinkInput('', '', 'https://github.com/o/r/pull/1\nftp://x/y\nnot a url')).toEqual({
      links: null,
      error: 'Not a pull request URL (http/https): ftp://x/y, not a url',
    });
    expect(parseLinkInput('', '', `https://x.io/${'a'.repeat(500)}`).error).toMatch(/^Not a pull request URL/);
  });
});

describe('removePrPatch', () => {
  it('drops one URL from the task PRs', () => {
    expect(removePrPatch(['https://a/pull/1', 'https://a/pull/2'], 'https://a/pull/1')).toEqual({
      prs: ['https://a/pull/2'],
    });
    expect(removePrPatch(['https://a/pull/1'], 'https://zzz')).toEqual({ prs: ['https://a/pull/1'] });
  });
});
