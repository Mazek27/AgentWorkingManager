import { describe, expect, it } from 'vitest';
import type { EditorId, EditorPrefs } from './editor';
import {
  DEFAULT_EDITOR_PREFS,
  EDITOR_IDS,
  EDITOR_PREFS_KEY,
  EDITOR_PRESETS,
  fileLink,
  isWebHref,
  loadEditorPrefs,
  parseEditorPrefs,
  resolvePath,
  rootFor,
  saveEditorPrefs,
} from './editor';

const win = { rootPath: 'C:\\code\\AWM', repoUrl: 'https://github.com/o/r', githubRepo: null };
const nix = { rootPath: '/home/me/AWM', repoUrl: 'https://github.com/o/r', githubRepo: null };
const prefs = (editor: EditorId, customTemplate = ''): EditorPrefs => ({ editor, customTemplate });
const href = (path: string, project: Parameters<typeof fileLink>[1], p: EditorPrefs) => fileLink(path, project, p).href;

describe('presets', () => {
  it('has unique ids, a label, a hint and the default editor', () => {
    expect(new Set(EDITOR_IDS).size).toBe(EDITOR_PRESETS.length);
    for (const p of EDITOR_PRESETS) {
      expect(p.label).not.toBe('');
      expect(p.hint).not.toBe('');
    }
    expect(DEFAULT_EDITOR_PREFS.editor).toBe('vscode');
  });

  it.each([
    ['vscode', 'vscode'],
    ['vscode-insiders', 'vscode-insiders'],
    ['vscodium', 'vscodium'],
    ['cursor', 'cursor'],
    ['windsurf', 'windsurf'],
    ['zed', 'zed'],
  ] as const)('%s opens %s://file/<abs> (exactly one slash after file)', (id, scheme) => {
    expect(href('src/a.ts', win, prefs(id))).toBe(`${scheme}://file/C:/code/AWM/src/a.ts`);
    expect(href('src/a.ts', nix, prefs(id))).toBe(`${scheme}://file/home/me/AWM/src/a.ts`);
  });

  it.each([
    ['idea', 'idea'],
    ['pycharm', 'pycharm'],
    ['webstorm', 'web-storm'],
    ['phpstorm', 'php-storm'],
    ['goland', 'goland'],
    ['rider', 'rd'],
    ['clion', 'clion'],
    ['rubymine', 'rubymine'],
    ['rustrover', 'rustrover'],
  ] as const)('%s opens jetbrains://%s/navigate/reference with project and relative path', (id, tool) => {
    expect(href('src/a b.ts', win, prefs(id))).toBe(
      `jetbrains://${tool}/navigate/reference?project=AWM&path=src/a%20b.ts`,
    );
    expect(href('src/a.ts', nix, prefs(id))).toBe(`jetbrains://${tool}/navigate/reference?project=AWM&path=src/a.ts`);
  });

  it('sublime opens subl://open?url=file://<abs>', () => {
    expect(href('src/a.ts', nix, prefs('sublime'))).toBe('subl://open?url=file:///home/me/AWM/src/a.ts');
    expect(href('src/a.ts', win, prefs('sublime'))).toBe('subl://open?url=file:///C:/code/AWM/src/a.ts');
  });

  it('repo opens the host-aware blob view of the repository', () => {
    expect(href('src/a b.ts', nix, prefs('repo'))).toBe('https://github.com/o/r/blob/HEAD/src/a%20b.ts');
    expect(href('a.ts', { repoUrl: 'https://gitea.example.org/o/r' }, prefs('repo'))).toBe(
      'https://gitea.example.org/o/r/src/branch/HEAD/a.ts',
    );
    expect(href('a.ts', { repoUrl: 'https://gitlab.com/g/p' }, prefs('repo'))).toBe(
      'https://gitlab.com/g/p/-/blob/HEAD/a.ts',
    );
    expect(href('a.ts', { repoUrl: 'https://bitbucket.org/w/r' }, prefs('repo'))).toBe(
      'https://bitbucket.org/w/r/src/HEAD/a.ts',
    );
    expect(href('a.ts', { githubRepo: 'o/r' }, prefs('repo'))).toBe('https://github.com/o/r/blob/HEAD/a.ts');
  });

  it('none gives plain text with a reason', () => {
    const l = fileLink('a.ts', nix, prefs('none'));
    expect(l.href).toBeNull();
    expect(l.reason).toContain('Settings → Editor');
  });
});

describe('path resolution', () => {
  it('resolves relative files against the root path (backslashes, trailing slashes)', () => {
    expect(resolvePath('src/a.ts', 'C:\\code\\AWM\\')).toEqual({
      abs: 'C:/code/AWM/src/a.ts',
      rel: 'src/a.ts',
      project: 'AWM',
    });
    expect(resolvePath('./src/a.ts', '/home/me/AWM//')).toEqual({
      abs: '/home/me/AWM/src/a.ts',
      rel: 'src/a.ts',
      project: 'AWM',
    });
    expect(resolvePath('src\\a.ts', '/r')).toEqual({ abs: '/r/src/a.ts', rel: 'src/a.ts', project: 'r' });
    expect(resolvePath('src/a.ts', null)).toEqual({ abs: null, rel: 'src/a.ts', project: null });
  });

  it('makes absolute files relative when they are under the root path', () => {
    expect(resolvePath('/home/me/AWM/src/a.ts', '/home/me/AWM')).toEqual({
      abs: '/home/me/AWM/src/a.ts',
      rel: 'src/a.ts',
      project: 'AWM',
    });
    expect(resolvePath('C:\\code\\AWM\\src\\a.ts', 'C:\\code\\AWM')).toEqual({
      abs: 'C:/code/AWM/src/a.ts',
      rel: 'src/a.ts',
      project: 'AWM',
    });
  });

  it('normalises . and .. segments and never escapes the root', () => {
    expect(resolvePath('a/./b/../c.ts', '/r')).toEqual({ abs: '/r/a/c.ts', rel: 'a/c.ts', project: 'r' });
    expect(resolvePath('../x', '/r')).toEqual({ abs: null, rel: null, project: 'r' });
    expect(resolvePath('a/../../b', '/r')).toEqual({ abs: null, rel: null, project: 'r' });
    expect(resolvePath('../x', null)).toEqual({ abs: null, rel: null, project: null });
    expect(resolvePath('/r/a/../../etc/x', '/r').rel).toBeNull();
    expect(resolvePath('/r/a/../b.ts', '/r')).toEqual({ abs: '/r/b.ts', rel: 'b.ts', project: 'r' });
    expect(resolvePath(String.raw`C:\r\..\x.ts`, String.raw`C:\r`)).toEqual({
      abs: 'C:/x.ts',
      rel: null,
      project: 'r',
    });
  });

  it('knows no relative path outside the root (a sibling with the same prefix included) or without a root', () => {
    expect(resolvePath('/etc/hosts', '/home/me/AWM').rel).toBeNull();
    expect(resolvePath('/home/me/AWM-other/a.ts', '/home/me/AWM').rel).toBeNull();
    expect(resolvePath('/home/me/AWM', '/home/me/AWM').rel).toBeNull();
    expect(resolvePath('/home/me/AWM/a.ts', null)).toEqual({ abs: '/home/me/AWM/a.ts', rel: null, project: null });
  });

  it('compares Windows drive paths case-insensitively, POSIX paths case-sensitively', () => {
    expect(resolvePath('c:/CODE/awm/src/a.ts', 'C:\\code\\AWM').rel).toBe('src/a.ts');
    expect(resolvePath('/home/ME/AWM/a.ts', '/home/me/AWM').rel).toBeNull();
  });

  it('opens absolute files without a root path (editor schemes) and normalises backslashes', () => {
    expect(href('C:\\x\\a.ts', undefined, prefs('vscode'))).toBe('vscode://file/C:/x/a.ts');
    expect(href('/x/a.ts', undefined, prefs('cursor'))).toBe('cursor://file/x/a.ts');
  });

  it('opens an absolute file under the root in JetBrains / the repository by its relative path', () => {
    expect(href('C:\\code\\AWM\\src\\a.ts', win, prefs('pycharm'))).toBe(
      'jetbrains://pycharm/navigate/reference?project=AWM&path=src/a.ts',
    );
    expect(href('/home/me/AWM/src/a.ts', nix, prefs('repo'))).toBe('https://github.com/o/r/blob/HEAD/src/a.ts');
  });

  it('encodes each path segment but keeps / and the drive colon', () => {
    expect(href('src/a b#c.ts', win, prefs('vscode'))).toBe('vscode://file/C:/code/AWM/src/a%20b%23c.ts');
  });
});

describe('several project roots (rootPaths)', () => {
  const roots = ['C:\\code\\AWM', '/home/me/AWM'];

  it('rootFor: the containing root for absolute files, else the root of the browser OS', () => {
    expect(rootFor('/home/me/AWM/src/a.ts', roots, true)).toBe('/home/me/AWM');
    expect(rootFor('c:/code/awm/src/a.ts', roots, false)).toBe('C:\\code\\AWM');
    expect(rootFor('src/a.ts', roots, true)).toBe('C:\\code\\AWM');
    expect(rootFor('src/a.ts', roots, false)).toBe('/home/me/AWM');
    expect(rootFor('src/a.ts', ['/only/posix'], true)).toBe('/only/posix');
    expect(rootFor('src/a.ts', [], false)).toBeNull();
  });

  it('fileLink opens relative files under the root of the browser OS', () => {
    const dual = { ...win, rootPaths: ['/home/me/AWM'] };
    expect(fileLink('src/a.ts', dual, prefs('vscode'), false).href).toBe('vscode://file/home/me/AWM/src/a.ts');
    expect(fileLink('src/a.ts', dual, prefs('vscode'), true).href).toBe('vscode://file/C:/code/AWM/src/a.ts');
  });
});

describe('missing values give plain text with a reason', () => {
  it('relative file without a root path needs it for editors', () => {
    for (const id of ['vscode', 'zed', 'sublime', 'idea'] as const) {
      const l = fileLink('src/a.ts', { repoUrl: 'https://github.com/o/r' }, prefs(id));
      expect(l.href).toBeNull();
      expect(l.reason).toContain('project root path');
    }
    expect(fileLink('src/a.ts', undefined, prefs('vscode')).href).toBeNull();
  });

  it('JetBrains and Repository need a path inside the root', () => {
    const jb = fileLink('/etc/hosts', nix, prefs('webstorm'));
    expect(jb.href).toBeNull();
    expect(jb.reason).toContain('outside the project root');
    const repo = fileLink('/etc/hosts', nix, prefs('repo'));
    expect(repo.href).toBeNull();
    expect(repo.reason).toContain('outside the project root');
    expect(fileLink('/etc/hosts', { repoUrl: 'https://github.com/o/r' }, prefs('repo')).reason).toContain(
      'project root path',
    );
  });

  it('Repository needs the repository URL', () => {
    const l = fileLink('a.ts', { rootPath: '/r' }, prefs('repo'));
    expect(l.href).toBeNull();
    expect(l.reason).toContain('Repository URL');
  });
});

describe('custom template', () => {
  const tpl = (t: string) => prefs('custom', t);

  it('substitutes {path}, {relPath}, {project} and {repo}', () => {
    expect(href('src/a.ts', win, tpl('myed://open?file={path}'))).toBe('myed://open?file=C:/code/AWM/src/a.ts');
    expect(href('src/a.ts', nix, tpl('myed://open?file={path}'))).toBe('myed://open?file=/home/me/AWM/src/a.ts');
    expect(href('src/a.ts', win, tpl('myed://{project}/{relPath}?from={repo}'))).toBe(
      'myed://AWM/src/a.ts?from=https://github.com/o/r',
    );
    expect(href('src/a.ts', win, tpl('  myed://{relPath}  '))).toBe('myed://src/a.ts');
  });

  it('URI-encodes values per segment (keeping / and the drive colon)', () => {
    expect(href('src/a b&c.ts', win, tpl('myed://{path}'))).toBe('myed://C:/code/AWM/src/a%20b%26c.ts');
    expect(href('x/é.ts', { rootPath: '/my repo' }, tpl('myed://{project}/{relPath}'))).toBe(
      'myed://my%20repo/x/%C3%A9.ts',
    );
  });

  it('is plain text when a used placeholder is unknown', () => {
    expect(fileLink('src/a.ts', { repoUrl: 'https://github.com/o/r' }, tpl('myed://{path}')).href).toBeNull();
    expect(fileLink('/etc/hosts', nix, tpl('myed://{relPath}')).href).toBeNull();
    expect(fileLink('a.ts', { rootPath: '/r' }, tpl('myed://{repo}')).reason).toContain('Repository URL');
    expect(fileLink('a.ts', undefined, tpl('myed://{project}')).href).toBeNull();
    // unused placeholders do not matter
    expect(href('src/a.ts', { repoUrl: 'https://github.com/o/r' }, tpl('myed://{relPath}'))).toBe('myed://src/a.ts');
  });

  it('is plain text for an empty template or one without a scheme', () => {
    expect(fileLink('a.ts', win, tpl('   ')).reason).toContain('template');
    expect(fileLink('a.ts', win, tpl('{relPath}')).href).toBeNull();
    expect(fileLink('a.ts', win, tpl('/just/a/path/{relPath}')).href).toBeNull();
  });

  it('rejects javascript:, data: and vbscript: (also disguised)', () => {
    for (const t of [
      'javascript:alert(1)//{path}',
      'JavaScript:alert(1)',
      ' data:text/html,{relPath}',
      'vbscript:x{path}',
      'java\tscript:alert(1)',
      '\u0001javascript:1',
    ]) {
      const l = fileLink('a.ts', win, tpl(t));
      expect(l.href, t).toBeNull();
      expect(l.reason, t).toContain('not allowed');
    }
  });
});

describe('isWebHref', () => {
  it('is true for http(s) only', () => {
    expect(isWebHref('https://github.com/o/r')).toBe(true);
    expect(isWebHref('http://x')).toBe(true);
    expect(isWebHref('vscode://file/x')).toBe(false);
    expect(isWebHref('jetbrains://idea/navigate/reference')).toBe(false);
  });
});

describe('prefs', () => {
  it('parses stored prefs and defaults everything invalid', () => {
    expect(parseEditorPrefs(JSON.stringify({ editor: 'zed', customTemplate: 'x://{path}' }))).toEqual({
      editor: 'zed',
      customTemplate: 'x://{path}',
    });
    expect(parseEditorPrefs(null)).toEqual(DEFAULT_EDITOR_PREFS);
    expect(parseEditorPrefs('')).toEqual(DEFAULT_EDITOR_PREFS);
    expect(parseEditorPrefs('{nope')).toEqual(DEFAULT_EDITOR_PREFS);
    expect(parseEditorPrefs('[1]')).toEqual(DEFAULT_EDITOR_PREFS);
    expect(parseEditorPrefs(JSON.stringify({ editor: 'emacs', customTemplate: 5 }))).toEqual(DEFAULT_EDITOR_PREFS);
    expect(parseEditorPrefs(JSON.stringify({ editor: 'custom' }))).toEqual({ editor: 'custom', customTemplate: '' });
    expect(parseEditorPrefs(JSON.stringify({ customTemplate: 'a'.repeat(900) })).customTemplate).toHaveLength(500);
  });

  it('round-trips through a storage and survives a broken one', () => {
    const mem = new Map<string, string>();
    const storage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
    };
    expect(saveEditorPrefs({ editor: 'cursor', customTemplate: 't' }, storage)).toBe(true);
    expect(mem.has(EDITOR_PREFS_KEY)).toBe(true);
    expect(EDITOR_PREFS_KEY).toBe('awm.editor.v1');
    expect(loadEditorPrefs(storage)).toEqual({ editor: 'cursor', customTemplate: 't' });
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(loadEditorPrefs(broken)).toEqual(DEFAULT_EDITOR_PREFS);
    expect(saveEditorPrefs(DEFAULT_EDITOR_PREFS, broken)).toBe(false);
  });
});
