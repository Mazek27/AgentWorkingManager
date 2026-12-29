// The `node` side of every comparison was recorded from the Node originals into test/golden (helpers/golden.mjs) and is
// not re-recorded to make the client pass.
// The Rust client (crates/awm-client: identity.rs, settings.rs) against the Node library. See helpers/client-probe.mjs
// for the build; skipped without AWM_CLIENT_PROBE.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROBE } from './helpers/client-probe.mjs';
import { both } from './helpers/client-state.mjs';

// Deliberate difference: the client's read-only git calls let the repo's config start no program and write no index.
const GIT_GUARD = [/-c\|core\.fsmonitor=false\|-c\|core\.hooksPath=\/dev\/null\|/g, /^GIT_OPTIONAL_LOCKS=0\n/gm];

async function same(calls, opts) {
  const { node, rust } = await both(typeof calls === 'function' ? calls : () => calls, opts);
  if (rust.files.log) {
    for (const guard of GIT_GUARD) {
      expect(rust.files.log).toMatch(guard);
      expect(node.files.log).not.toMatch(guard);
      rust.files.log = rust.files.log.replace(guard, '');
    }
  }
  expect(rust).toEqual(node);
  expect(node.results.filter((r) => 'error' in r)).toEqual([]);
  return { values: node.results.map((r) => r.value), files: node.files };
}
const each = (name, list) => list.map((v) => [name, [v]]);

describe.skipIf(!PROBE)('settings', () => {
  const settingsFile = (text) => (home) => {
    mkdirSync(join(home, 'repo', '.claude'), { recursive: true });
    writeFileSync(join(home, 'repo', '.claude', 'awm.json'), text);
  };
  const long = 'x'.repeat(100);
  const raws = [
    {},
    { project: ' Name ', autoClaim: true, staleReminderMin: 0, extra: { z: 1, a: [2] }, inboxDigestMin: 0 },
    { project: '', autoClaim: 'yes', staleReminderMin: 1441, gateCommands: 'no', hooks: [], defaults: 'x' },
    { project: null, staleReminderMin: 5.5, hooks: null, defaults: null, gateCommands: false },
    { project: long, staleReminderMin: -1, inboxDigestMin: 10001 },
    { project: `${long}x`, staleReminderMin: '5', inboxDigestMin: 1.5 },
    { project: `${'😀'.repeat(50)}`, staleReminderMin: 1440, inboxDigestMin: 10000 },
    { hooks: { wake: true, notify: false, todoSync: 0, custom: 'kept', keyLinks: { deep: long } } },
    { defaults: { milestone: ' M ', template: '', other: 1 } },
    { defaults: { milestone: 'x'.repeat(81), template: null } },
    { zeta: 1, hooks: {}, alpha: 2, project: 'p', defaults: { z: 1 } },
    { gate: 'warn', dodAutoConfirm: [' a ', '', 5, 'x'.repeat(50), 'x'.repeat(51), ...Array(30).fill('b')] },
    { gate: 'off', dodAutoConfirm: 'a', rest: true },
    { gate: null, dodAutoConfirm: null },
  ];
  const names = ['todoSync', 'notify', 'wake', 'keyLinks', 'custom', 'unknown'];

  it('defaults', async () => {
    await same([['hookDefaults']]);
  });

  it('validates with the same warnings', async () => {
    const { values } = await same([...raws, null, [], 'x', 5].map((raw) => ['validateSettings', [raw]]));
    expect(values[2].warnings).toHaveLength(6);
  });

  it('reads, validates and caches the file of a repository', async () => {
    const texts = [
      ...raws.map((r) => JSON.stringify(r, null, 2)),
      `\ufeff${JSON.stringify(raws[1])}`,
      '{"staleReminderMin":5.0,"inboxDigestMin":3.0}',
      '',
      '{',
      '[]',
      'null',
      '"x"',
    ];
    for (const text of texts) {
      await same(
        (home) => {
          const cwd = join(home, 'repo');
          return [
            ...['readRepoSettings', 'loadSettings', 'settingsWarnings', 'inboxDigestMin'].map((f) => [f, [cwd]]),
            ...names.map((n) => ['hookEnabled', [cwd, n]]),
          ];
        },
        { setup: settingsFile(text) },
      );
    }
    await same(['readRepoSettings', 'loadSettings', 'inboxDigestMin'].flatMap((f) => each(f, ['', '/nonexistent'])));
  }, 120_000);

  it('the task to auto-claim', async () => {
    const t = (id, over = {}) => ({
      id,
      title: `T ${id}`,
      status: 'todo',
      isReady: true,
      assignedAgentId: null,
      ...over,
    });
    const lists = [
      null,
      [],
      [null, t('1', { status: 'blocked' }), t('2', { isReady: false }), t('3', { assignedAgentId: 'x' })],
      [t('1'), t('2', { assignedAgentId: 'me' })],
      [t('1', { assignedAgentId: 'x', orphaned: true }), t('2', { status: 'in_progress' })],
      [{ id: 'bare', title: 'no fields', status: 'todo' }],
    ];
    const { values } = await same([
      ...lists.flatMap((l) => ['me', ''].map((a) => ['pickAutoClaimTask', [l, a]])),
      ['autoClaimLine', [t('1')]],
    ]);
    expect(values[6].id).toBe('2');
  });
});

describe.skipIf(!PROBE)('identity', () => {
  it('names and paths', async () => {
    const paths = [
      '',
      '/',
      '\\',
      '/a/b/',
      'C:\\Work\\My Repo\\',
      'c:/X',
      'C:',
      'rel/dir',
      '/ä/Żółw//',
      '\\\\srv\\Share',
      'é:/X',
    ];
    await same([
      ...['projectNameFromCwd', 'normalizePath'].flatMap((f) => each(f, paths)),
      ...each('validProjectName', ['', ' ', ' a ', 'x'.repeat(100), 'x'.repeat(101), '😀'.repeat(51), 5, null, ['a']]),
    ]);
  });

  it('identityFromGit', async () => {
    const { values } = await same(
      each('identityFromGit', [
        'C:/src/Repo/.git\nC:/src/Repo/.claude/worktrees/feat-x\n',
        'C:\\src\\Repo\\.git\\\r\nC:\\src\\Repo\r\n',
        '/home/u/repo/.git/\n/home/u/repo\n',
        '/srv/git/tool.git\n/home/u/tool-wt\n',
        '/srv/git/Tool.GIT\n',
        '/srv/git/.GIT\n/top/dir',
        '/home/u/super/.git/modules/sub\n/home/u/super/sub\n',
        '/home/u/super/.git/modules/sub\nrelative\n',
        '/home/u/super/.git/modules/sub\n',
        '/.git\n/\n',
        '/ä/żółw.git',
        '/x/€git\n/top',
        '',
        '\n\n /r/a/.git \n',
        '--path-format=absolute\n.git\n/home/u/repo\n',
      ]),
    );
    expect(values[0]).toEqual({ name: 'Repo', rootPath: 'C:/src/Repo' });
  });

  it('canonicalRepoUrl and sameRepoUrl on the shared case table and variants of it', async () => {
    const table = join(import.meta.dirname, '..', '..', 'packages', 'shared', 'src', 'repoUrl.cases.json');
    const cases = JSON.parse(readFileSync(table, 'utf8'));
    const raws = [
      ...cases.canonical.map(([raw]) => raw),
      ...cases.invalid,
      ...cases.odd,
      ...cases.same.flat(),
      'x'.repeat(5000),
      'https://h.example/a/b?q=1\n2',
      'https://h.example/a/b#x\u2028y',
      'https://h.example/a/.git',
      'https://h.example/.git',
      'https://h.example:/a',
      'https://h.example:9x/a',
      'https://u@v@h.example/a',
      'a:b@h.example:p/q',
      'h.example:p\nq',
      'h.example:/p',
      'h.example.:p',
      'h..example:p',
      'https://\u212a.example/a', // the Kelvin sign: lower case is k
      'https://h.example/ä/b.git',
      'https://h.example/a/€git',
      'user\u00a0x@h.example:p',
    ].filter((r) => typeof r === 'string');
    const variants = raws.flatMap((r) => [
      r,
      r.toUpperCase(),
      ` ${r}\ufeff`,
      `${r}/`,
      `${r}.git`,
      r.replace(/^[a-z+]+:\/\//i, ''),
    ]);
    for (let i = 0; i < variants.length; i += 60) await same(each('canonicalRepoUrl', variants.slice(i, i + 60)));
    const { values } = await same(cases.same.map(([a, b]) => ['sameRepoUrl', [a, b]]));
    expect(values).toEqual(cases.same.map(([, , expected]) => expected));
  });

  it('findProject', async () => {
    const list = [
      { id: 'noise', name: null, rootPath: null, rootPaths: 'x' },
      { id: 'path', name: 'other', rootPath: 'C:/src/Repo' },
      { id: 'paths', name: 'third', rootPath: '', rootPaths: [null, '', '/w/Second/'] },
      { id: 'name', name: 'RePo', rootPath: null },
      { id: 'url', name: 'AWM', rootPath: null, repoUrl: 'https://github.com/o/r' },
    ];
    const ids = [
      { name: 'Repo', rootPath: 'C:/src/Repo' },
      { name: 'x', rootPath: 'c:\\src\\repo\\' },
      { name: 'x', rootPath: '/w/Second' },
      { name: '', rootPath: '' },
      { name: 'repo', rootPath: '', repoUrl: 'https://github.com/O/R' },
      { name: 'repo', rootPath: '', repoUrl: 'https://github.com/o/none' },
      { name: 'custom', rootPath: 'C:/src/Repo', repoUrl: 'https://github.com/o/r', fromSettings: true },
      { name: 'awm', rootPath: 'C:/src/Repo', fromSettings: true },
    ];
    const { values } = await same(
      ids.flatMap((i) =>
        ['', 'C:/src/Repo', '/w/second'].flatMap((cwd) => [list, null].map((l) => ['findProject', [l, i, cwd]])),
      ),
    );
    expect(values[0].id).toBe('name');
    expect(values[6].id).toBe('path');
  });

  describe('with real git', () => {
    let base;
    const git = (...args) => execFileSync('git', args, { stdio: 'pipe' });
    beforeAll(() => {
      base = realpathSync(mkdtempSync(join(tmpdir(), 'awm-client-git-')));
      const repo = join(base, 'Main Repo');
      git('init', '-q', repo);
      git('-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
      git('-C', repo, 'worktree', 'add', '-q', join(base, 'wt'));
      git('-C', repo, 'remote', 'add', 'origin', 'git@github.com:o/r.git');
      mkdirSync(join(repo, 'sub', '.claude'), { recursive: true });
      writeFileSync(join(repo, 'sub', '.claude', 'awm.json'), '{"project":" Board name "}');
      git('init', '-q', '--bare', join(base, 'bare.git'));
      mkdirSync(join(base, 'plain'));
    });
    afterAll(() => rmSync(base, { recursive: true, force: true }));

    it('worktree, subfolder with settings, bare and no repository', async () => {
      const dirs = ['Main Repo', 'wt', 'Main Repo/sub', 'bare.git', 'plain', 'missing'].map((d) => join(base, d));
      const env = { GIT_CEILING_DIRECTORIES: base };
      const { values } = await same(
        ['projectIdentity', 'gitRevParse', 'gitOriginUrl', 'projectIdentity'].flatMap((f) => each(f, [...dirs, ''])),
        { env, vars: { '<git>': base } },
      );
      expect(values[1]).toEqual({
        name: 'Main Repo',
        rootPath: join(base, 'Main Repo'),
        repoUrl: 'https://github.com/o/r',
      });
      expect(values[2]).toMatchObject({ name: 'Board name', fromSettings: true });
      expect(values[4]).toEqual({ name: 'plain', rootPath: join(base, 'plain') });
    });
  });

  /** A `git` first on the PATH that runs `script`. */
  const fakeGit = (script) => ({
    setup: (home) => {
      mkdirSync(join(home, 'bin'));
      writeFileSync(join(home, 'bin', 'git'), `#!/bin/sh\n${script}\n`);
      chmodSync(join(home, 'bin', 'git'), 0o755);
    },
  });
  const withFake = async (script, calls) => {
    // The PATH names the home, which `both` makes: a relative entry, resolved in cwd = home, does the same.
    return same(calls, { ...fakeGit(script), env: { PATH: `./bin${delimiter}${process.env.PATH}` } });
  };

  it.skipIf(process.platform === 'win32')(
    'calls git with the same arguments and environment, in the same order',
    async () => {
      const { files } = await withFake(
        'printf "%s|" "$@" >> "$HOME/log"; env | grep ^GIT_ >> "$HOME/log"; echo >> "$HOME/log"; echo /r/x/.git',
        [
          ['projectIdentity', ['/r/x']],
          ['projectIdentity', ['/r/x']],
          ['gitOriginUrl', ['/r/ä b']],
        ],
      );
      expect(files.log.split('\n').filter((l) => l.includes('-C|'))).toEqual([
        expect.stringContaining('-C|/r/x|rev-parse|--path-format=absolute|--git-common-dir|--show-toplevel|'),
        expect.stringContaining('-C|/r/x|remote|get-url|origin|'),
        expect.stringContaining('-C|/r/ä b|remote|get-url|origin|'),
      ]);
    },
  );

  it.skipIf(process.platform === 'win32').each([
    ['fails', 'echo /r/x/.git; exit 1'],
    ['hangs', 'echo /r/x/.git; exec sleep 20'],
    ['hangs with a closed stdout', 'echo /r/x/.git; exec >&-; exec sleep 20'],
    ['leaves a grandchild on the pipe', 'echo /r/x/.git; sleep 20 & exit 0'],
    ['prints too much', 'head -c 2000000 /dev/zero'],
    ['prints invalid UTF-8', "printf '/r/\\377/.git\\n'"],
  ])('a git that %s', async (_, script) => {
    const t0 = Date.now();
    await withFake(script, [['gitRevParse', ['/r/x']]]);
    expect(Date.now() - t0).toBeLessThan(8000);
  });
});
