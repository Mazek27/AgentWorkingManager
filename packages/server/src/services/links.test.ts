import { describe, expect, it } from 'vitest';
import { isAbsolutePath, isUnderRoot, normalizeFile, samePath } from './links.js';

describe('normalizeFile', () => {
  const win = 'C:\\Users\\me\\repo';
  const posix = '/home/me/repo';

  it('makes Windows paths under rootPath relative (case-insensitive drive, either separator)', () => {
    expect(normalizeFile('C:\\Users\\me\\repo\\packages\\x.ts', win)).toBe('packages/x.ts');
    expect(normalizeFile('c:/users/ME/repo/packages/x.ts', win)).toBe('packages/x.ts');
    expect(normalizeFile('C:\\Users\\me\\repo\\docs\\', `${win}\\`)).toBe('docs');
  });

  it('makes POSIX paths under rootPath relative (case-sensitive)', () => {
    expect(normalizeFile('/home/me/repo/src/a.ts', posix)).toBe('src/a.ts');
    expect(normalizeFile('/HOME/me/repo/src/a.ts', posix)).toBe('/HOME/me/repo/src/a.ts');
  });

  it('strips a .claude/worktrees/<name>/ segment directly under rootPath', () => {
    expect(normalizeFile('C:\\Users\\me\\repo\\.claude\\worktrees\\foo\\packages\\x.ts', win)).toBe('packages/x.ts');
    expect(normalizeFile('c:/users/me/repo/.Claude/Worktrees/agent-1/packages/x.ts', win)).toBe('packages/x.ts');
    expect(normalizeFile('/home/me/repo/.claude/worktrees/foo/src/a.ts', posix)).toBe('src/a.ts');
    // POSIX roots are case-sensitive, also for the worktree segment.
    expect(normalizeFile('/home/me/repo/.Claude/worktrees/foo/src/a.ts', posix)).toBe('.Claude/worktrees/foo/src/a.ts');
  });

  it('keeps worktree-like paths that are not a file in a worktree directly under rootPath', () => {
    // The worktree folder itself has no repo-relative form.
    expect(normalizeFile('/home/me/repo/.claude/worktrees/foo', posix)).toBe('.claude/worktrees/foo');
    expect(normalizeFile('/home/me/repo/.claude/worktrees/foo/', posix)).toBe('.claude/worktrees/foo');
    // Only directly under rootPath; deeper or already relative paths are left alone.
    expect(normalizeFile('/home/me/repo/sub/.claude/worktrees/foo/a.ts', posix)).toBe('sub/.claude/worktrees/foo/a.ts');
    expect(normalizeFile('.claude/worktrees/foo/a.ts', posix)).toBe('.claude/worktrees/foo/a.ts');
    expect(normalizeFile('.claude/settings.json', posix)).toBe('.claude/settings.json');
  });

  it('keeps paths outside rootPath, and everything when rootPath is null', () => {
    expect(normalizeFile('/home/me/other/.claude/worktrees/foo/a.ts', posix)).toBe(
      '/home/me/other/.claude/worktrees/foo/a.ts',
    );
    expect(normalizeFile('D:\\other\\x.ts', win)).toBe('D:/other/x.ts');
    expect(normalizeFile('/home/me/repository/a.ts', posix)).toBe('/home/me/repository/a.ts');
    expect(normalizeFile('C:\\Users\\me\\repo\\.claude\\worktrees\\foo\\a.ts', null)).toBe(
      'C:/Users/me/repo/.claude/worktrees/foo/a.ts',
    );
  });

  it('does not relativise against a broken rootPath without separators', () => {
    expect(normalizeFile('C:\\Users\\me\\repo\\a.ts', 'C:Usersmerepo')).toBe('C:/Users/me/repo/a.ts');
  });

  it('tries every root and uses the longest match', () => {
    const roots = [win, posix, '/home/me'];
    expect(normalizeFile('/home/me/repo/src/a.ts', roots)).toBe('src/a.ts');
    expect(normalizeFile('c:\\users\\me\\repo\\.claude\\worktrees\\w\\b.ts', roots)).toBe('b.ts');
    expect(normalizeFile('/home/me/notes.md', roots)).toBe('notes.md');
    expect(normalizeFile('/srv/x.ts', roots)).toBe('/srv/x.ts');
    expect(normalizeFile('/srv/x.ts', [])).toBe('/srv/x.ts');
  });
});

describe('samePath / isUnderRoot', () => {
  it('ignores separators, a trailing slash and the case of drive paths only', () => {
    expect(samePath('C:\\Users\\me\\', 'c:/users/ME')).toBe(true);
    expect(samePath('/home/Me', '/home/me')).toBe(false);
    expect(isUnderRoot('/home/me/repo/.claude/worktrees/x', '/home/me/repo/')).toBe(true);
    expect(isUnderRoot('/home/me/repo', '/home/me/repo')).toBe(true);
    expect(isUnderRoot('/home/me/repository', '/home/me/repo')).toBe(false);
  });
});

describe('isAbsolutePath', () => {
  it('accepts drive, POSIX and UNC paths', () => {
    for (const p of ['C:\\Users\\me', 'c:/x', '/home/me', '\\\\host\\share']) expect(isAbsolutePath(p)).toBe(true);
  });
  it('rejects drive paths without a separator, relative paths and empty values', () => {
    for (const p of ['C:UserskarluPycharmProjects', 'C:', 'repo', './repo', '', null, undefined]) {
      expect(isAbsolutePath(p)).toBe(false);
    }
  });
});
