// The Rust client's pure helpers (text.rs, version.rs, git_command.rs, paths.rs, transcript.rs) answer like lib.mjs.
// Tables run through one probe process per function (`batch`); functions that read the environment use viaNode.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import * as patterns from '../hooks/scripts/lib/path-patterns.mjs';
import * as reservations from '../hooks/scripts/lib/path-reservations.mjs';
import * as lib from '../hooks/scripts/lib.mjs';
import { PROBE, viaNode, viaRust } from './helpers/client-probe.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'awm-client-pure-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const env = { AWM_HOME: join(tmp, 'home'), HOME: tmp, AWM_URL: 'http://127.0.0.1:9', CLAUDE_CONFIG_DIR: tmp };
const PLUGIN = join(import.meta.dirname, '..');

const file = (name, content) => {
  const path = join(tmp, name);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
  return path;
};

/** As the value arrives from the probe: JSON, undefined as null, half an emoji as U+FFFD. */
const wire = (v) => JSON.parse(JSON.stringify(v ?? null), (_k, x) => (typeof x === 'string' ? x.toWellFormed() : x));

// biome-ignore lint/performance/noDynamicNamespaceImportAccess: a test, the function is named by a string
async function same(name, rows, node = lib[name]) {
  const rust = await viaRust('batch', [name, rows], { env });
  expect(rust.value).toHaveLength(rows.length);
  for (const [i, row] of rows.entries()) {
    expect(rust.value[i], `${name}(${JSON.stringify(row).slice(0, 300)})`).toEqual(wire(await node(...row)));
  }
}

const one = (rows) => rows.map((v) => [v]);
const NOW = Date.parse('2026-10-20T12:00:00.000Z');

// Shell command pieces for the git / gh tables: every word boundary, option form and quoting the regexes know.
const HEADS = ['', ' ', 'x && ', 'x;', '(', '{ ', '`', 'x|', 'a', '-', '"', "'", 'echo "a" && ', '\u00a0', '\ufeff'];
const BODIES = [
  'git commit',
  'git commit -m "x"',
  'git -C "C:/a b" commit -am x',
  'git -c user.name=x commit --amend',
  "git -c 'a b' commit",
  'git commit-tree abc',
  'git commit_x',
  'git commit.',
  'git commité',
  'git log --grep commit',
  'git -C commit status',
  'git -C commit commit',
  'git -C push',
  'git --no-pager=x push',
  'git\tpush',
  'git\u2003push',
  'git\npush',
  'git push-x',
  'git push origin main',
  'git add . && git push',
  'gh pr create --fill',
  'gh -R o/r pr create -t "T" -b "B"',
  'gh --repo=o/r pr merge 3',
  'gh --repo "o r" pr merge',
  'gh pr merged',
  'gh pr merge 12 --squash -d',
  'gh pr merge https://github.com/o/r/pull/9 --auto',
  'gh pr merge -R o/r 5 --merge --delete-branch',
  'gh pr merge --repo=o/r --disable-auto',
  'gh pr merge -b "text 7" -t title 8 2>&1',
  'gh pr merge --body-file f.md > out 9',
  'gh pr merge "12"',
  'gh pr merge 4; gh pr merge 5',
  'gh pr merge -R',
  'gh pr merge\n12',
  'gh pr merge --repo=',
  'gh pr merge </dev/null',
  'gh pr create && gh pr merge 2 | tee x',
  'git commit -m "gh pr create later"',
  "echo 'gh pr merge 12'",
  'cat <<EOF\ngit push\nEOF\n',
  "cat <<'EOF'\ngh pr merge 1\nEOF\ngit push",
  'cat <<-"E"\ngit push\n\tE  \ngit commit',
  'cat <<EOF\nEOF\ngit push',
  'cat <<EOF\nbody\nEOFx\ngit push\nEOF',
  'cat <<EOFABC\ngit push\nEOF\nEOFAB\nx',
  'cat <<EOF\ngit push',
  "cat <<'EOF\ngit push\nEOF",
  'cat <<EOF # git push\n"\nEOF\n',
  '<<<EOF\nx\nEOF\ngit push',
  "@'\ngit push\n'@",
  '@"\ngit push " \n"@ git push',
  '@" git push',
  'echo "a \\" git push"',
  'echo "a \\\n git push"',
  'echo "unterminated git push',
  "echo 'unterminated git push",
  'echo "ü 😀" && git push',
  "it's git push",
  '',
];
const COMMANDS = BODIES.flatMap((b) => HEADS.map((h) => h + b));

const TEXTS = [
  '',
  'Creating pull request\nhttps://github.com/o/r/pull/12\n',
  'https://github.com/o/r/pull/1 then http://h/x/pull/2/files',
  'https://github.com/o/r/pull/new/branch',
  '"https://a/pull/3"<https://b/pull/44>',
  'https://a/pull/5/pull/6 x',
  'Merged Pull Request o-1/r.x#77 (t)',
  'pull request #8',
  'pull request o/r#x',
  '[main 1a2b3c4] msg\n 1 file changed',
  '[main (root-commit) abcdef0] msg',
  '[feature/x deadbeef] msg',
  'x [main 1a2b3c4] msg',
  'x\r[main 1a2b3c4] msg',
  'x\u2028[1a2b3c4d]',
  '[abc1234\n] [x ABCDEF12]',
  'nothing to commit, working tree clean',
  'feat: x [awm:pJ6YhdpE8pKQ]',
  'feat: [AWM-12] and [awm:abcd]',
  '[awm:abc] [A-1] [AB-01] [ab9-9]',
];

const PATHS = [
  '',
  '.',
  './a//b/',
  ' a\\b ',
  '**',
  '*',
  'a',
  'a/b',
  'a/b/c.ts',
  'src/*.ts',
  'src/**',
  'src/**/x',
  'src/**/**/x',
  'src/a**b.ts',
  'src/aXXb.ts',
  'a/?',
  'a/??',
  'a/😀',
  'a^$|.b/c',
  'a^$|.*/c',
  '*a*b*',
  'xaybz',
  '**/x.ts',
  'x.ts',
  'a/**/b/*',
  'a/q/b/r',
  '[x](y){1}+',
];

describe.skipIf(!PROBE)('client pure helpers', () => {
  it('git and gh commands', async () => {
    for (const name of [
      'isGitCommit',
      'gateCommand',
      'blankQuoted',
      'isGhPrCreate',
      'isGhPrMerge',
      'ghPrMergeTarget',
    ]) {
      await same(name, one(COMMANDS));
    }
  });

  it('command output', async () => {
    for (const name of ['prUrlFrom', 'prNumberFrom', 'commitMarker', 'commitShaFrom']) await same(name, one(TEXTS));
    await same(
      'outputText',
      one(['s', null, 5, 1.0, true, [1, 'a'], {}, { stdout: 'a', stderr: 'b', result: 'c' }, { output: 1, x: 'ü' }]),
    );
  });

  it('path patterns and reservations', async () => {
    await same('normalizePathPattern', one(PATHS), patterns.normalizePathPattern);
    await same('isGlobPattern', one(PATHS), patterns.isGlobPattern);
    await same(
      'pathMatchesPattern',
      PATHS.flatMap((a) => PATHS.map((b) => [a, b])),
      patterns.pathMatchesPattern,
    );
    const list = [
      { taskId: 't1', taskKey: 'AWM-1', pattern: 'a/**' },
      { taskId: 't2', taskKey: null, pattern: 'b' },
      { taskId: 't1', taskKey: 'AWM-1', pattern: 'c/*.ts' },
      { taskId: 'own', pattern: 'a' },
      { pattern: 'z' },
    ];
    const owners = ['', 'own', 't1', 'nobody'];
    await same(
      'otherReservations',
      owners.map((o) => [list, o]),
      reservations.otherReservations,
    );
    await same(
      'reservationsLine',
      [...owners.map((o) => [list, o]), [list, '', 2], [[], ''], [[list[3]], 'own']],
      reservations.reservationsLine,
    );
    await same(
      'findConflict',
      ['a', 'a/x', 'b/y', 'c/d.ts', 'c/d/e', 'z', 'no'].flatMap((p) => owners.map((o) => [p, list, o])),
      reservations.findConflict,
    );
  });

  it('repoRelativePath', async () => {
    const dir = join(tmp, 'plain/sub');
    mkdirSync(dir, { recursive: true });
    const repo = join(PLUGIN, 'test');
    const files = ['', 'a.ts', './a/../b', '..', '../x', 'C:\\x', join(dir, 'f'), join(tmp, 'other'), dir, '/'];
    const rows = [dir, repo, `${dir}/`, join(tmp, 'missing')].flatMap((cwd) =>
      [...files, join(repo, 'x.mjs'), join(PLUGIN, 'README.md')].map((f) => [f, cwd]),
    );
    await same('repoRelativePath', rows, reservations.repoRelativePath);
  });

  it('constants and script paths', async () => {
    const rust = await viaRust('constants', [], { env: { ...env, CLAUDE_PLUGIN_ROOT: PLUGIN } });
    for (const [name, value] of Object.entries(rust.value)) {
      // NOTES_SHORT_MAX etc. are all exports of lib.mjs.
      // biome-ignore lint/performance/noDynamicNamespaceImportAccess: as above
      expect(value, name).toEqual(lib[name]);
    }
  });

  it('short lines', async () => {
    const long = `${'a'.repeat(1100)}\n${'b'.repeat(600)}`;
    await same('shortenNotes', [
      [''],
      ['abc'],
      [long],
      [`x\n${'y'.repeat(2000)}`],
      ['ab cd  ef', 6],
      ['ab\ncdef', 4],
      ['abc\nd', 4],
      [`ab😀cd`, 3],
      ['\nabc', 3],
    ]);
    const names = ['a', 'b', '', 'c', 1, null, { name: 'd' }, { name: 5 }, { x: 1 }];
    const many = Array.from({ length: 12 }, (_, i) => `n${i}`);
    for (const name of ['templatesLine', 'labelsLine']) {
      await same(name, [[names], [many], [many, 2], [[]], [null], ['x'], [{}]]);
    }
    const fields = [
      { name: 'S', type: 'choice', required: true },
      { name: 'A', type: 'multi_choice', required: 0 },
      { name: 'B', type: 7 },
      { name: 'gone', archivedAt: '2026' },
      { name: '' },
      null,
    ];
    await same('fieldsLine', [[fields], [fields, 1], [[]], [null]]);
    await same('priorityRank', one(['p0', 'p1', 'p2', 'p3', 'p4', '', null, 1]));
    await same('reviewGateLine', one([null, {}, { reviewRequired: true }, { reviewRequired: 'true' }]));
    const tasks = [{ status: 'in_review', id: 'a' }, { status: 'done', id: 'b' }, { status: 'in_review' }, null];
    await same('inReviewLine', [[tasks], [tasks, 1], [[]], [null]]);
    await same(
      'dodLines',
      one([[{ id: '1', text: 't' }, { id: 2, text: 'x' }, null, { id: '3', text: '' }], [], null]),
    );
    await same('protocolLines', [['claude-code-1'], ['n', '/p/awm-doc.mjs']]);
    await same('protocolMismatchLine', [[60], [60, 60], [0], [61], [59, 60], [3, 2]]);
  });

  it('gatesLine', async () => {
    const all = {
      enabled: true,
      steps: ['push', 'nope', 'pr-merge', 'pr-create'],
      mode: 'block',
      maxLines: 10.7,
      maxFiles: 0.5,
      protectedPaths: ['a', ' ', 'b', 'c', 'd', 'e', 'f', 3],
      requireTestChange: true,
      buildCommand: ' pnpm \n build ',
      testCommand: `t ${'x'.repeat(200)}`,
      commandTimeoutSec: 30,
      review: { enabled: true, focus: 'security', steps: ['push', 1] },
    };
    await same('gatesLine', [
      [all],
      [all, { taskId: 'T', agentId: 'A', script: '/g.mjs' }],
      [{ ...all, review: { enabled: true }, mode: 'x', buildCommand: '  ', testCommand: 1 }],
      [{ enabled: true, steps: ['push'] }],
      [{ enabled: true, steps: [] }],
      [{ enabled: 'yes', steps: ['push'] }],
      [null],
    ]);
  });

  it('control and messages', async () => {
    const controls = [
      null,
      {},
      { paused: true },
      { pausedAt: '2026', pauseReason: 'why', pausedBy: 'K' },
      { stopRequested: true, stopReason: '' },
      { stopRequestedAt: 'x', stopReason: 'r', paused: 'yes', pausedBy: 5 },
      'paused',
      [],
    ];
    await same('normalizeControl', one(controls));
    const normal = controls.map((c) => lib.normalizeControl(c)).filter(Boolean);
    await same('controlLine', one([null, ...normal]));
    await same('controlDenyReason', one(normal));
    await same(
      'isAwmTool',
      one(['mcp__awm__get_task', 'mcp__plugin_awm_awm__x', 'mcp__awmx__y', 'Bash', '', 'x mcp__awm__']),
    );
    const messages = [
      { fromName: 'a', text: '  x\n\t y ', fromAgentId: 'z' },
      { text: 'ü'.repeat(100), toAgentId: 'me', fromAgentId: 'z' },
      { fromName: '', text: null, fromAgentId: null },
      { fromName: 'n', text: `${'a'.repeat(58)}😀bcd` },
      { id: 'm', fromAgentId: 'other' },
    ];
    await same('messagePreview', [...messages.map((m) => [m]), [messages[0], 2], [null], ['x']]);
    await same('isDirectMessage', one([null, false, '', {}, ...messages]));
    const boxes = [
      null,
      'x',
      {},
      [],
      { unread: 3, latest: messages[0] },
      { unread: 2.7, latest: messages[1] },
      { unread: -1, latest: 'x' },
      { unread: 5, unreadDirect: 9, latestDirect: messages[1], latestBroadcast: null },
      { unread: 4, unreadDirect: 1, latestDirect: 1, latestBroadcast: messages[4] },
      { unread: 1, unreadDirect: 0, latestBroadcast: messages[0] },
    ];
    await same('inboxSummary', one(boxes));
    await same('broadcastDigest', one([...boxes.map((b) => lib.inboxSummary(b)), {}]));
    const ids = Array.from({ length: 60 }, (_, i) => `q${i}`);
    await same('deliveredAnswers', [
      [{}, ['a', 'a', 'b']],
      [{ answersDelivered: ids }, ['q1', 'new']],
      [{ answersDelivered: 'x' }, []],
    ]);
    await same('isStale', [
      [null, NOW],
      [{}, NOW],
      [{ lastSeenAt: 'x' }, NOW],
      [{ lastSeenAt: '2026-10-20T11:45:00.000Z' }, NOW],
      [{ lastSeenAt: '2026-10-20T11:44:59.999Z' }, NOW],
      [{ lastSeenAt: '2026-10-20T11:59:00.000Z', staleAt: '2026' }, NOW],
    ]);
  });

  it('metaFromSettled', async () => {
    const metas = [
      null,
      {},
      { protocolVersion: '60' },
      { protocolVersion: 60.5 },
      { protocolVersion: 60 },
      { protocolVersion: 59, serverVersion: '1.0', latestPluginVersion: '0.9', extra: 1 },
    ];
    const apiError = (status) => new lib.ApiError(status, 'x');
    await same(
      'metaFromSettled',
      one([...metas.map((value) => ({ value })), { status: 404 }, { status: 500 }, {}]),
      (s) =>
        lib.metaFromSettled(
          'value' in s
            ? { status: 'fulfilled', value: s.value }
            : { status: 'rejected', reason: s.status ? apiError(s.status) : new Error('net') },
        ),
    );
  });

  it('versions', async () => {
    const versions = ['', '1', '1.2', 'v1.2.0', ' 1.2.1 ', '1.10.0', '1.2.0-rc.1', '1.2+x', '1.', 'abc123', '1.2-\nx'];
    await same(
      'compareVersions',
      versions.flatMap((a) => versions.map((b) => [a, b])),
    );
    const some = ['', '0.1.0', '0.2.0', '0.3.0', 'sha'];
    await same(
      'pluginBehindLine',
      some.flatMap((a) => some.flatMap((b) => some.map((c) => [a, b, c]))),
    );
    const metas = [
      null,
      { serverVersion: '', protocolVersion: 0 },
      { serverVersion: '1.1', protocolVersion: 60 },
      { serverVersion: '1.2', protocolVersion: 61 },
    ];
    await same(
      'versionsLine',
      metas.flatMap((m) => [
        ['', m],
        ['0.5.0', m, 59],
      ]),
    );
    const baselines = [null, {}, { serverVersion: '1.0', serverProtocol: 59 }, { serverProtocol: 'x' }];
    await same(
      'versionChanges',
      metas.flatMap((meta) => baselines.map((baseline) => [{ running: '0.1.0', installed: '0.2.0', meta, baseline }])),
    );

    file(
      'plugins/installed_plugins.json',
      JSON.stringify({
        plugins: {
          'awm@awm': [
            { version: '0.2.0', scope: 'user' },
            { version: '0.9.0', scope: 'project', projectPath: '/p/one/' },
            { version: '0.8.0', scope: 'local', projectPath: 'C:\\Work\\X' },
            { version: 3 },
            null,
          ],
          'awm@other': 'x',
          'other@x': [{ version: '9.0.0' }],
        },
      }),
    );
    file('root/.claude-plugin/plugin.json', '{"version":"0.7.1"}');
    file('bad/.claude-plugin/plugin.json', '\ufeff{"version":"0.7.1"}');
    for (const [name, arg] of [
      ['installedPluginVersion', '/p/one'],
      ['installedPluginVersion', 'c:/work/x'],
      ['installedPluginVersion', '/elsewhere'],
      ['pluginVersion', join(tmp, 'root')],
      ['pluginVersion', join(tmp, 'bad')],
      ['pluginVersion', join(tmp, 'none')],
    ]) {
      const [node, rust] = await Promise.all([viaNode('lib.mjs', name, [arg], { env }), viaRust(name, [arg], { env })]);
      expect(rust, `${name} ${arg}`).toEqual(node);
    }
  });

  it('init hook timeouts', async () => {
    const cmd = (script, marker = ' --awm-source=init') => `node "C:\\x\\hooks\\scripts\\${script}"${marker}`;
    const template = {
      hooks: {
        A: [
          {
            hooks: [
              { command: cmd('a.mjs', ''), timeout: 10 },
              { command: cmd('b.mjs'), timeout: 20 },
            ],
          },
        ],
        B: [{ hooks: [{ command: cmd('a.mjs', ''), timeout: 8 }] }, null, { hooks: 'x' }],
        C: 'x',
      },
    };
    const local = {
      hooks: {
        A: [
          {
            hooks: [
              { command: cmd('b.mjs'), timeout: 5.5 },
              { command: cmd('a.mjs'), timeout: 9 },
              { command: cmd('a.mjs'), timeout: 3 },
              { command: cmd('c.mjs'), timeout: 1 },
              { command: cmd('b.mjs', ' --awm-source=initx'), timeout: 1 },
              { command: cmd('b.mjs', ''), timeout: 1 },
              { command: cmd('b.mjs') },
              { command: `exec sh "/p/client/awm.sh" b --awm-source=init ; #'`, timeout: 4 },
              { command: 5, timeout: 1 },
            ],
          },
        ],
      },
    };
    await same('lowInitHookTimeouts', [
      [local, template],
      [null, template],
      [local, {}],
      [{ hooks: [] }, template],
    ]);
    file('cwd/.claude/settings.local.json', `\ufeff${JSON.stringify(local)}`);
    file('tpl/hooks/hooks.json', JSON.stringify(template));
    file('broken/.claude/settings.local.json', '{');
    await same('initHookTimeoutLine', [
      [join(tmp, 'cwd'), join(tmp, 'tpl')],
      [join(tmp, 'cwd'), join(tmp, 'none')],
      [join(tmp, 'broken'), join(tmp, 'tpl')],
      ['', join(tmp, 'tpl')],
    ]);
  });

  it('transcripts', async () => {
    const line = (id, at, usage, extra = {}, model = 'm1') =>
      JSON.stringify({ type: 'assistant', timestamp: at, message: { id, model, usage }, ...extra });
    const at = '2026-10-20T12:00:00.000Z';
    const u = (i, o, c, w) => ({
      input_tokens: i,
      output_tokens: o,
      cache_read_input_tokens: c,
      cache_creation_input_tokens: w,
    });
    const path = file(
      't.jsonl',
      [
        line('a', at, u(10, 5, 1, 2)),
        line('a', at, u(3, 9, 0, 1), {}, 'm2'),
        line('b', '2026-10-20T13:00:00.000Z', u(1.7, 100, -5, '4'), {}, ` ${'m'.repeat(120)} `),
        line(undefined, at, u(1, 1, 1, 1), {}, '<synthetic>'),
        line(undefined, undefined, u(1, 1, 1, 1), {}, null),
        line('side', at, u(1000, 1000, 0, 0), { isSidechain: true }),
        line('c', at, null),
        '{"type":"assistant"',
        '"assistant"',
        'null',
        `${line('d', at, u(2, 2, 2, 2))}\r`,
        line('e', at, u(7, 7, 7, 7)).replace('"m1"', '"half \\ud83d"'),
        `{"type":"assistant","message":{"usage":{"output_tokens":1}},"t":"x\u2028y"}`,
      ].join('\n'),
    );
    const empty = file('empty.jsonl', '{"type":"user"}\n');
    const windows = [
      [null, null],
      [at, at],
      [at, null],
      [at, ''],
      ['2026-10-20T12:30:00Z', '2026-10-20T14:00:00Z'],
      ['bad', null],
      [at, 'bad'],
    ];
    await same('transcriptUsage', [
      ...windows.map(([a, b]) => [path, a, b]),
      [path, null, null, { sidechain: true }],
      [path, null, null, { maxBytes: 10 }],
      [empty, null, null],
      [join(tmp, 'missing'), null, null],
      [tmp, null, null],
      ['', null, null],
    ]);

    const turn = file('turn.jsonl', 'one\n\n  \ntwo ü😀\nthree\nhalf');
    const noNl = file('nonl.jsonl', 'abcdefghij');
    await same('readTurn', [
      [turn],
      [turn, 0],
      [turn, 4],
      [turn, 1000],
      [turn, -1],
      [turn, 1.5],
      [turn, '4'],
      [turn, 0, { maxBytes: 14 }],
      [noNl, 0],
      [noNl, 2, { maxBytes: 4 }],
      [join(tmp, 'missing')],
      [''],
    ]);
  });

  it('effort', async () => {
    const start = '2026-10-20T11:00:00.000Z';
    await same('effortOf', [
      [start, null, NOW],
      [start, { inputTokens: 1, model: 'm' }, NOW],
      [start, null, Date.parse(start) + 1500],
      [start, null, Date.parse(start) - 9000],
      [start, null, NOW + 1e10],
      ['bad', null, NOW],
    ]);
    const detail = {
      subtasks: [
        { id: '1', title: ' a ', status: 'done', effort: { seconds: 1 } },
        { id: '2', title: 'a', status: 'todo' },
        { id: 3, title: 'b' },
        { id: '4', title: 'b' },
        null,
      ],
    };
    const items = [{ title: 'a' }, { title: 'a ' }, { title: 'a' }, { title: 'b' }, { title: '' }, { x: 1 }, null];
    await same('syncedTransitions', [
      [items, detail],
      [items, null],
      [null, detail],
      [[{ title: 'a' }], {}],
    ]);
    const timers = [
      null,
      {},
      { startedAt: start },
      { startedAt: start, seenMeasuredAt: null },
      { startedAt: start, seenMeasuredAt: start },
      { startedAt: 'bad' },
    ];
    const efforts = [null, {}, { measuredAt: '' }, { measuredAt: 5 }, { measuredAt: start }, { measuredAt: '2020' }];
    await same(
      'measuredDuringRun',
      timers.flatMap((t) => efforts.map((e) => [t, e])),
    );
  });
});
