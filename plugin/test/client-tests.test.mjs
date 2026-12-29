// The Rust client's test parsers (test_parsers.rs) and the pure functions of its awm-test answer like
// hooks/scripts/test-parsers.mjs and scripts/awm-test.mjs. See helpers/client-probe.mjs.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as parsers from '../hooks/scripts/test-parsers.mjs';
import * as awmTest from '../scripts/awm-test.mjs';
import { PROBE, viaRust } from './helpers/client-probe.mjs';
import { makeRepo } from './helpers/git-repo.mjs';

const BIN = process.env.AWM_CLIENT_BIN ?? '';

const PLUGIN = join(import.meta.dirname, '..');
const env = { CLAUDE_PLUGIN_ROOT: PLUGIN, AWM_URL: 'http://127.0.0.1:9' };
const FIXTURES = join(import.meta.dirname, 'fixtures', 'test-output');
const fixtures = readdirSync(FIXTURES).map((f) => readFileSync(join(FIXTURES, f), 'utf8'));

/** As the value arrives from the probe: JSON, undefined as null, half an emoji as U+FFFD. */
const wire = (v) => JSON.parse(JSON.stringify(v ?? null), (_k, x) => (typeof x === 'string' ? x.toWellFormed() : x));

async function same(name, rows, node) {
  const rust = await viaRust('batch', [name, rows], { env });
  expect(rust.value).toHaveLength(rows.length);
  for (const [i, row] of rows.entries()) {
    expect(rust.value[i], `${name}(${JSON.stringify(row).slice(0, 300)})`).toEqual(wire(node(...row)));
  }
}
const one = (values) => values.map((v) => [v]);

const BEFORE = ['', ' ', 'x && ', 'x;', 'x|', '(', '{', '`', './node_modules/.bin/', 'a', '-', 'a.', '\u00a0'];
const COMMANDS = [
  'vitest',
  'vitest.config',
  'vitest-x',
  'vitesté',
  'jest --ci',
  'pytest -q',
  'py.test',
  'pyxtest',
  'go test ./...',
  'go\u2003test',
  'gotest',
  'cargo test',
  'cargo +nightly test',
  'cargo build',
  'pnpm test',
  'npm run test:unit',
  'yarn run-script test',
  'pnpm -r test',
  'pnpm -r run test',
  'pnpm -r --if-present run --silent test',
  'pnpm --filter @awm/plugin test',
  'pnpm --filter=@awm/plugin test',
  'pnpm --filter test',
  'pnpm --filter run test',
  'pnpm --filter run',
  'pnpm --filter test.x test',
  'pnpm --filter testing test',
  'pnpm --filter runner test',
  'pnpm -C dir test',
  'pnpm -C a b test',
  'pnpm -x= test',
  'pnpm --- test',
  'pnpm - test',
  'pnpm -x.y test',
  'pnpm test-x',
  'pnpm testing',
  'pnpm test.',
  'pnpm test;ls',
  'pnpm test:',
  'pnpm run',
  'pnpm run build test',
  'pnpm run run test',
  'pnpm install test-utils',
  'pnpm;test',
  'pnpm\ntest',
  'pnpm\u00a0test',
  'pnpmtest',
  'npm  -w  x  test',
  'git commit -m "pnpm test"',
  "echo 'go test'",
  'cat <<EOF\npnpm test\nEOF',
  '',
];

const OUTPUTS = [
  '',
  '   \r\n\t',
  '\u00a0\ufeff',
  'Tests passed!',
  'Exit code 1\nsh: vitest: command not found',
  '\x1b[31m \x1b]8;;https://x\x07link\x1b]8;;\x07 \x1b]0;t\x1b\\',
  '\x1b[2m      Tests \x1b[22m \x1b[31m1 failed\x1b[39m | 9 passed (10)\r\n\x1b[2m   Duration \x1b[22m 1.50s\r\n FAIL  a.test.ts > it breaks\r\n',
  '      Tests  3 expected fail | 2 todo (5)\n   Duration  250ms',
  '      Tests  2 passed (2)\n   Duration  0.125s\n',
  '      Tests  2 passed (2)\n   Duration  2.25s\n',
  '      Tests  2 passed (2)\n   Duration  1005ms\n',
  '      Tests  1 failed (1)\n  × breaks 3ms\n  × breaks 4ms\n  × other\n',
  '      Tests  1 failed (1)\n FAIL \u00a0 a > b\u2028 FAIL  c\n',
  `      Tests  7 failed (7)\n${[1, 2, 3, 4, 5, 6, 7].map((i) => ` FAIL  ${'é😀'.repeat(80)}${i}`).join('\n')}`,
  'Tests:       1 failed, 2 skipped, 1 pending, 1 todo, 40 passed, 45 total\nTime:        3.2 s\n● Console\n● Consoler\n  ● math › adds',
  '=== 1 error, 2 errors, 3 xfailed, 1 xpassed, 1 warning in 4.56s ===\nERROR tests/a.py::t\nFAILED tests/b.py::t - boom',
  '3 passed in 0.12s\n2 passed in 10s',
  '--- PASS: TestA (0.00s)\n    --- FAIL: TestA/x (0.00s)\n--- SKIP: TestB\nok  \tp\t0.01s\nok p2 (cached)\nFAIL\tp3 [build failed]',
  'FAIL\tp 0.01s\nok q [no test files]\n--- PASS: TestA',
  'ok p 0.1s\nok q 0.2s\n      Tests  1 passed (1)',
  'test a::b ... FAILED\ntest result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; finished in 0.10s\ntest result: ok. 2 passed; 0 failed; 1 ignored; finished in 0.20s',
  'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s',
  ...fixtures,
  fixtures.join('\n'),
  ...fixtures.map((f) => f.replace(/\n/g, '\r\n')),
  fixtures.join('\n').slice(17, -23),
];

const COMPILE = [
  'error[E0425]: cannot find value `x`\n --> src/lib.rs:3:5',
  'error: could not compile `calc` (lib test)\r\n',
  'error: something odd',
  'error: a\nwarning\nerror: could not compile `x`',
  '# example.com/calc\n./calc.go:7:2: undefined: foo\nFAIL\texample.com/calc [build failed]',
  'FAIL\texample.com/calc [setup failed]',
  '# x\nvet: ./a.go:1:1: bad',
  './calc.go:7:2: undefined: foo',
  'Exit code 1\npanic: boom',
  '',
];

const run = (over) => ({
  runner: 'vitest',
  passed: 751,
  failed: 0,
  skipped: 0,
  durationSec: null,
  failures: [],
  unit: 'tests',
  ...over,
});
const RUNS = [
  ...[null, 0, 0.004, 0.005, 0.125, 0.227, 0.375, 0.999, 1, 1.25, 2.25, 2.35, 12.34, 75.98, 3600.05].map((s) =>
    run({ durationSec: s }),
  ),
  run({ passed: 0, failed: 7, skipped: 2, failures: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }),
  run({ failed: 1, failures: [`${'x'.repeat(198)}😀tail`], unit: 'packages', runner: 'go' }),
];

const TEXTS = [
  '',
  'ok x\nerror: migration 0080 duplicated\nwarn: y\n  error:   spaced \u00a0\r\nerror: migration 0080 duplicated',
  `error: ${'é'.repeat(2100)}`,
  'packages/web/src/x.ts:12:3 lint/style/useConst ━━━━\n\n  x bad\nsrc/y.ts:1:1 format\r\n',
  'src/a.ts(3,4): error TS2322: Type x is not y.\nsrc/b.ts:5:6 - error TS1005: ; expected.',
  'src/a.ts(3,4): error TS2322: with CR\r\nsrc/a.ts(3,4): error TS2322:\n/repo/src/c.ts(1,1): error TS1: x\u2028y',
  ' FAIL  a.test.ts > suite > it breaks 12ms\n FAIL  b.test.ts\r\n\x1b[31m FAIL \x1b[0m /repo/c.test.ts > x\n FAILED d',
  '/repo/src/x.ts:12:3 lint/a\n../up.ts:1:2 parse',
  '\n\n  last lines\r\n'.repeat(30),
];
const KINDS = ['test', 'lint', 'typecheck', 'check'];

const vitestJson = {
  testResults: [
    {
      name: '/repo/packages/a.test.ts',
      assertionResults: [
        { fullName: 'a works', status: 'passed', failureMessages: [], retryCount: 0 },
        { fullName: 'a is flaky', status: 'passed', retryCount: 1 },
        { title: 'only a title', status: 'passed', flaky: true },
        { fullName: 'a breaks', status: 'failed', failureMessages: ['\u001b[31mboom\u001b[39m', 'x'.repeat(3000)] },
        { status: 'failed' },
        { fullName: 'a later', status: 'skipped' },
        { fullName: 'b later', status: 'todo' },
      ],
    },
    { name: '/elsewhere/b.test.ts', status: 'failed', message: 'SyntaxError', assertionResults: [] },
    { status: 'failed' },
  ],
};
const JSONS = [vitestJson, JSON.stringify(vitestJson), 'nope', {}, '', { testResults: [] }];

describe.skipIf(!PROBE)('test parsers: client and Node agree', () => {
  it('detectRunner', async () => {
    const commands = BEFORE.flatMap((b) => COMMANDS.map((c) => b + c));
    for (let i = 0; i < commands.length; i += 200) {
      await same('detectRunner', one(commands.slice(i, i + 200)), parsers.detectRunner);
    }
  });

  it('parsers and note format', async () => {
    await same('stripAnsi', one(OUTPUTS.slice(0, 8)), parsers.stripAnsi);
    for (const output of OUTPUTS) await same('parseTestOutput', [[output]], parsers.parseTestOutput);
    const compile = COMPILE.flatMap((t) => ['cargo', 'go', 'vitest'].map((r) => [t, r]));
    await same('parseCompileFailure', compile, parsers.parseCompileFailure);
    for (const name of ['formatSummary', 'formatNote', 'isGreen']) {
      // biome-ignore lint/performance/noDynamicNamespaceImportAccess: a test, the function is named by a string
      await same(name, one(RUNS), parsers[name]);
    }
  });
});

describe.skipIf(!PROBE)('awm-test functions: client and Node agree', () => {
  it('text parsers', async () => {
    for (const name of ['parseVitestText', 'parseCheckOutput', 'parseBiomeOutput', 'parseTscOutput']) {
      // biome-ignore lint/performance/noDynamicNamespaceImportAccess: a test, the function is named by a string
      await same(name, one(TEXTS), awmTest[name]);
    }
    const rows = KINDS.flatMap((k) => TEXTS.map((t) => [k, t, '/repo']));
    await same('parseTextFailures', rows, awmTest.parseTextFailures);
  });

  it('relFile and parseVitestJson', async () => {
    const files = ['/repo/a/b.ts', '/repo/../x', '/repo2/a', '/repo', 'src\\a.ts', '../a', '/repo/..a', ''];
    const rows = files.flatMap((f) => ['/repo', '/repo/', '/', ''].map((c) => [f, c]));
    await same('relFile', rows, awmTest.relFile);
    await same(
      'parseVitestJson',
      JSONS.map((j) => [j, '/repo']),
      awmTest.parseVitestJson,
    );
  });

  it('buildCheck', async () => {
    const base = { command: `vitest ${'x'.repeat(1200)}`, durationMs: 12.5, cwd: '/repo' };
    const rows = KINDS.flatMap((kind) =>
      [0, 3].flatMap((exitCode) =>
        ['', 'weird', TEXTS[6], TEXTS.join('\n')].flatMap((output) =>
          [null, JSON.stringify(vitestJson), 'bad'].map((reporterJson) => [
            { ...base, kind, exitCode, output, reporterJson, subtaskId: exitCode ? 's1' : undefined },
          ]),
        ),
      ),
    );
    // One argument of a process is at most 128 KiB.
    for (let i = 0; i < rows.length; i += 4) await same('buildCheck', rows.slice(i, i + 4), awmTest.buildCheck);
  });

  it('parseCli and withReporter', async () => {
    const argvs = [
      ['lint', '--task', 't1'],
      ['check', '--no-report'],
      ['test', '--task', 't1'],
      ['test', '--task=t1', '--agent', 'a', '--subtask', 's', '--cwd', '/x', '--awm-url', 'http://h', '--', 'a b', ''],
      ['test', '--no-report', '--', 'node', '-e', 'process.exit("é")', '--', '$HOME', "it's"],
      ['lint'],
      ['bogus'],
      [],
      ['lint', 'extra', '--no-report'],
      ['lint', '--nope'],
      ['lint', '--task'],
      ['lint', '--no-report=1'],
    ];
    await same('parseCli', one(argvs), (argv) => {
      try {
        return awmTest.parseCli(argv);
      } catch (err) {
        return { error: err.message };
      }
    });
    const commands = [
      'pnpm test',
      'vitest run --reporter=json',
      'pnpm exec vitest run',
      'xvitest',
      'vitest --reporters',
    ];
    await same('withReporter', one(commands), awmTest.withReporter);
  });
});

/** Runs the script and the binary's command against a fake board, each in its own temp AWM_HOME. */
async function both(script, args, { stdin = '', state, routes = {} } = {}) {
  const results = [];
  for (const [exe, prefix] of [
    [process.execPath, [join(PLUGIN, script)]],
    [BIN, [script.replace(/^.*\/|\.mjs$/g, '')]],
  ]) {
    const home = mkdtempSync(join(tmpdir(), 'awm-client-tests-'));
    const requests = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const agent = req.headers['x-awm-agent-id'];
        requests.push({ method: req.method, url: req.url, agent, body: body && JSON.parse(body) });
        const reply = routes[req.url.split('?')[0]] ?? {};
        const [status, json] = Array.isArray(reply) ? reply : [200, reply];
        res.writeHead(status);
        res.end(JSON.stringify(json));
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const stateFile = join(home, 'sessions', 's1.json');
    if (state) {
      mkdirSync(join(home, 'sessions'));
      writeFileSync(stateFile, JSON.stringify(state));
    }
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AWM_')));
    const board = `http://127.0.0.1:${server.address().port}`;
    const child = spawn(exe, [...prefix, ...args.map((a) => a.replace(/^BOARD/, board))], {
      cwd: home,
      env: {
        ...clean,
        AWM_HOME: home,
        AWM_URL: board,
        AWM_DEDUPE_MS: '0',
        CLAUDE_PLUGIN_ROOT: PLUGIN,
        CLAUDE_CONFIG_DIR: home,
      },
    });
    const out = [[], []];
    child.stdout.on('data', (d) => out[0].push(d));
    child.stderr.on('data', (d) => out[1].push(d));
    child.stdin.end(stdin);
    const code = await new Promise((r) => child.on('close', r));
    server.close();
    // Times and durations differ between the two runs.
    const steady = (v) =>
      JSON.parse(
        JSON.stringify(v)
          .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'AT')
          .replace(/"durationMs":\d+/g, '"durationMs":0'),
      );
    const stored = existsSync(stateFile) ? readFileSync(stateFile, 'utf8') : '';
    results.push(
      steady({ code, stdout: `${Buffer.concat(out[0])}`, stderr: `${Buffer.concat(out[1])}`, stored, requests }),
    );
    rmSync(home, { recursive: true, force: true });
  }
  return results;
}

describe.skipIf(!BIN)('test-result and awm-test: client and Node do the same', () => {
  const green = { taskId: 't1', ok: true, at: '2026-01-01T00:00:00.000Z', summary: 'x' };
  const state = {
    agentId: 'a1',
    projectId: 'p1',
    taskId: 't1',
    lastTestRun: green,
    dodEvidence: { t1: { itemIds: ['d9'] }, t2: { itemIds: [] } },
  };
  const routes = {
    '/api/tasks/t1': { id: 't1', projectId: 'p1', subtasks: [{ id: 's1', status: 'in_progress' }] },
    '/api/projects/p1': {
      definitionOfDone: [
        { id: 'd1', text: 'Tests pass' },
        { id: 'd2', text: 'latest' },
      ],
    },
  };
  const payload = (over) =>
    JSON.stringify({
      session_id: 's1',
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'pnpm test' },
      ...over,
    });
  const ok = fixtures.find((f) => f.includes('passed') && !f.includes('failed'));
  const failure = (error, over) => payload({ hook_event_name: 'PostToolUseFailure', error, ...over });

  it.each([
    ['green', payload({ tool_response: { stdout: ok, stderr: '' } })],
    ['red', failure('Exit code 1\n      Tests  1 failed | 2 passed (3)\n FAIL  a > b')],
    ['failed with a green summary', failure('Exit code 3\n      Tests  2 passed (2)')],
    ['crashed', failure('Exit code 1\nboom')],
    ['compile failure', failure('error[E0425]: x', { tool_input: { command: 'cargo test' } })],
    ['only skipped', payload({ tool_response: '      Tests  2 skipped (2)' })],
    ['interrupted', failure('Exit code 1', { is_interrupt: true })],
    ['not a test', payload({ tool_input: { command: 'ls' }, tool_response: { stdout: ok } })],
    ['subagent', payload({ agent_id: 'x', tool_response: { stdout: ok } })],
    ['test-runner', payload({ agent_id: 'x', agent_type: 'awm:test-runner', tool_response: { stdout: ok } })],
  ])('test-result: %s', async (_name, stdin) => {
    const [node, rust] = await both('hooks/scripts/test-result.mjs', [], { stdin, state, routes });
    expect(rust).toEqual(node);
  });

  const print = (text, exit) => ['node', '-e', `process.stdout.write(${JSON.stringify(text)});process.exit(${exit})`];
  it.each([
    ['failed test', ['test', '--task', 't1', '--agent', 'a1', '--subtask', 's1'], print(' FAIL  a.test.ts > é😀\n', 2)],
    ['passed lint', ['lint', '--task=t1'], print('fine\n', 0)],
    ['shell syntax', ['check', '--task', 't1'], ['echo', 'a b', '$HOME', "it's", 'x;y']],
    ['unknown command', ['typecheck', '--task', 't1'], ['no-such-command-awm']],
    ['killed shell', ['check', '--task', 't1'], ['node', '-e', 'process.kill(process.ppid)']],
    ['missing cwd', ['check', '--task', 't1', '--cwd', '/no/such/dir'], ['true']],
    ['bad usage', ['bogus'], []],
  ])('awm-test: %s', async (_name, args, command) => {
    const reply = { '/api/tasks/t1/checks': { check: { id: 'c1' }, flaky: ['x'] } };
    const [node, rust] = await both('scripts/awm-test.mjs', [...args, '--', ...command], { routes: reply });
    expect(rust).toEqual(node);
  });

  it('awm-test: an --awm-url of the tested command does not move the report', async () => {
    const args = ['check', '--task', 't1', '--', 'true', '--awm-url=http://127.0.0.1:1'];
    for (const r of await both('scripts/awm-test.mjs', args)) expect(r.requests).toHaveLength(1);
    // Two of our own: the last one, as for every option. Node takes the first here.
    const own = ['check', '--task', 't1', '--awm-url=http://127.0.0.1:1', '--awm-url', 'BOARD', '--', 'true'];
    const [, rust] = await both('scripts/awm-test.mjs', own);
    expect(rust.requests).toHaveLength(1);
  });

  it('awm-test: a vitest run through the reporter', async () => {
    const vitest = join(PLUGIN, 'node_modules', '.bin', 'vitest');
    const file = join(PLUGIN, 'test', 'task-key.test.mjs');
    const args = ['test', '--task', 't1', '--cwd', PLUGIN, '--', vitest, 'run', file];
    const [node, rust] = await both('scripts/awm-test.mjs', args);
    for (const r of [node, rust]) expect(r.requests[0].body).toMatchObject({ status: 'passed', failures: [] });
    expect(rust.requests[0].body.total).toBe(node.requests[0].body.total);
    expect(rust.requests[0].body.total).toBeGreaterThan(0);
  }, 30_000);
});

/** The run times in the details, and the board's address in a message, differ between the two runs. */
const steadyGate = (r) =>
  JSON.parse(
    JSON.stringify(r)
      .replace(/ in \d+ s\b/g, ' in N s')
      .replace(/127\.0\.0\.1:\d+/g, 'BOARD'),
  );

describe.skipIf(!BIN)('awm-gate: client and Node do the same', () => {
  const GATES = { enabled: true, mode: 'warn', baseBranch: 'main', commandTimeoutSec: 60 };
  let repo;
  beforeAll(() => {
    repo = makeRepo();
    repo.write('a.txt', 'base\n');
    repo.commit('2026-01-01T00:00:00Z', 'base');
    repo.run('branch', '-M', 'main');
    repo.run('checkout', '-q', '-b', 'feat');
    repo.write('b.txt', '1\n2\n3\n');
    repo.commit('2026-01-02T00:00:00Z', 'work');
  });
  afterAll(() => rmSync(repo.base, { recursive: true, force: true }));

  const inherited = 'case $AWM_URL in */mcp) echo ok;; *) exit 1;; esac';
  it.each([
    ['all pass', { buildCommand: 'echo built', testCommand: 'echo "      Tests  2 passed (2)"', maxLines: 100 }, [], 0],
    ['failed build', { buildCommand: 'echo é😀; exit 2', testCommand: 'true', maxLines: 1 }, [], 3],
    ['failed test', { testCommand: "printf 'x%.0s' $(seq 5000); echo; exit 1" }, ['--agent', 'a1'], 3],
    ['timeout', { testCommand: 'echo wait; sleep 9', commandTimeoutSec: 1 }, [], 3],
    ['gates off', { enabled: false }, [], 0],
    ['no base', { baseBranch: 'nope' }, [], 2],
    ['nothing configured', {}, ['--step', 'push'], 0],
    ['no record', { testCommand: 'false' }, ['--no-record'], 3],
    ['--awm-url reaches the command', { testCommand: inherited }, ['--awm-url', 'BOARD/mcp'], 0],
  ])(
    '%s',
    async (_name, gates, args, code) => {
      const routes = {
        '/api/tasks/t1': { id: 't1', projectId: 'p1' },
        '/api/projects/p1': { id: 'p1', name: 'P', gates: { ...GATES, ...gates } },
      };
      const [node, rust] = await both('scripts/awm-gate.mjs', ['--task', 't1', '--cwd', repo.repo, ...args], {
        routes,
      });
      expect(node.code).toBe(code);
      expect(steadyGate(rust)).toEqual(steadyGate(node));
    },
    30_000,
  );

  it.each([
    ['record POST answering 500', ['--task', 't1'], 2],
    ['not a repository', ['--task', 't1', '--cwd', tmpdir()], 1],
    ['no task', [], 1],
    ['extra argument', ['--task', 't1', 'x'], 1],
    ['bad step', ['--task', 't1', '--step', 'nope'], 1],
    ['unknown flag', ['--task', 't1', '--nope'], 1],
  ])('%s', async (_name, args, code) => {
    const routes = {
      '/api/tasks/t1': { id: 't1', projectId: 'p1' },
      '/api/projects/p1': { id: 'p1', gates: { ...GATES, maxFiles: 9 } },
      '/api/tasks/t1/gate-check': [500, { error: 'boom' }],
    };
    const cwd = args.includes('--cwd') ? [] : ['--cwd', repo.repo];
    const [node, rust] = await both('scripts/awm-gate.mjs', [...cwd, ...args], { routes });
    expect(node.code).toBe(code);
    expect(steadyGate(rust)).toEqual(steadyGate(node));
  });
});
