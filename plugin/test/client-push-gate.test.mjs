// The Node side of every comparison was recorded from the Node originals into test/golden (helpers/golden.mjs) and is
// not re-recorded to make the client pass.
// push-gate.mjs and the client's `push-gate` give the same answer, requests and files: each with its own copy of
// AWM_HOME and its own fake board, on one real git repository. Skipped without AWM_CLIENT_BIN=<awm-client binary>.
// Every row names what Node must answer (`deny`, `warn`, `silent`), so two empty outputs never pass for a denial.
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tree } from './helpers/client-state.mjs';
import { HAS_GIT, makeRepo } from './helpers/git-repo.mjs';
import { golden } from './helpers/golden.mjs';

const BIN = process.env.AWM_CLIENT_BIN ? resolve(process.env.AWM_CLIENT_BIN) : '';
const PLUGIN = resolve(import.meta.dirname, '..');
const DATE = '2026-01-01T00:00:00Z';
const SID = 'sess';
const CMD = { push: 'git push', create: 'gh pr create --fill', merge: 'gh pr merge 12 --merge' };
const ago = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();

let base;
/** Folders to run in: feature (2 commits ahead, clean), dirty, block (`gate: "block"`), main, empty, plain. */
const dirs = {};
let head;

beforeAll(() => {
  if (!BIN || !HAS_GIT) return;
  base = realpathSync(mkdtempSync(join(tmpdir(), 'awm-push-gate-')));
  const { repo, run, commit, write } = makeRepo({ parent: base });
  run('checkout', '-q', '-b', 'main');
  write('README.md', 'x\n');
  commit(DATE, 'init');
  const copy = (name) => {
    dirs[name] = join(base, name);
    cpSync(repo, dirs[name], { recursive: true });
  };
  copy('main');
  run('checkout', '-q', '-b', 'feat/x');
  write('src/a.js', 'a\nb\nc\nd\ne\n');
  commit(DATE, 'a');
  write('deploy/zażółć 😀.yml', 'x\n');
  head = commit(DATE, 'b');
  dirs.feature = repo;
  copy('dirty');
  writeFileSync(join(dirs.dirty, 'README.md'), 'changed\n');
  copy('block');
  mkdirSync(join(dirs.block, '.claude'));
  writeFileSync(join(dirs.block, '.claude', 'awm.json'), '\ufeff{"gate": "block"}');
  dirs.plain = join(base, 'plain');
  mkdirSync(dirs.plain);
  dirs.plainBlock = join(base, 'plain-block');
  cpSync(join(dirs.block, '.claude'), join(dirs.plainBlock, '.claude'), { recursive: true });
  dirs.empty = join(base, 'empty');
  mkdirSync(dirs.empty);
  makeRepo({ parent: dirs.empty });
  dirs.empty = join(dirs.empty, 'repo ż');
  dirs.missing = join(base, 'missing');
});
afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true });
});

const GATES = {
  enabled: true,
  mode: 'block',
  steps: ['push', 'pr-create', 'pr-merge'],
  baseBranch: null,
  maxLines: null,
  maxFiles: null,
  ignorePaths: [],
  protectedPaths: [],
  requireTestChange: false,
  testPathPatterns: ['**/*.test.*'],
  buildCommand: null,
  testCommand: null,
  commandTimeoutSec: 600,
};
const DOD = [{ id: 'd1', text: 'Tests' }];
const TASK = {
  id: 't1',
  title: 'Build "żółć" 😀',
  status: 'in_progress',
  projectId: 'p1',
  openQuestions: 0,
  subtasks: [{ id: 's1', title: 'Done', status: 'done' }],
  summary: { changed: 'x' },
  dodCheck: { items: [{ id: 'd1', confirmed: true }] },
  criteria: [{ id: 'c1', text: 'ok', done: true }],
  gateCheck: null,
  prs: [],
};
const STATE = { agentId: 'a1', taskId: 't1', projectId: 'p1' };
const SIZE = { maxLines: 3 };
const TEST = { testCommand: ' pnpm test ', commandTimeoutSec: 90.5 };
const gates = (over = {}) => ({ id: 'p1', definitionOfDone: DOD, gates: { ...GATES, ...over } });
const check = (over = {}) => ({
  sha: head,
  dirty: false,
  ok: true,
  results: [{ gate: 'test', status: 'pass', detail: 'exit 0 in 3 s' }],
  commands: { build: null, test: 'pnpm test' },
  ...over,
});

/**
 * Answers of the fake board: a value is sent as JSON with 200, else `{http, body?, raw?, wait?}`. `wait` = ms before
 * the answer.
 */
async function board(answers) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const { accept, authorization, 'content-type': type } = req.headers;
      const own = Object.entries(req.headers).filter(([k]) => k.startsWith('x-awm-'));
      requests.push(
        JSON.stringify({ call: `${req.method} ${req.url}`, accept, authorization, type, own, body: wellFormed(body) }),
      );
      const found = answers[`${req.method} ${req.url}`];
      const a = found && typeof found === 'object' && 'http' in found ? found : { http: 200, body: found };
      if (found === undefined) Object.assign(a, { http: 404, body: { error: 'nope' } });
      const send = () => {
        res.writeHead(a.http, { 'content-type': 'application/json' });
        res.end(a.raw ?? JSON.stringify(a.body ?? null));
      };
      if (a.wait) setTimeout(send, a.wait).unref();
      else send();
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close };
}

function spawnHook([exe, args], input, env) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AWM_')));
  return new Promise((done, fail) => {
    const started = Date.now();
    const child = spawn(exe, args, { env: { ...clean, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let answeredAt = null;
    child.stdout.on('data', (d) => {
      answeredAt ??= Date.now() - started;
      stdout += d;
    });
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', fail);
    child.on('close', (code) =>
      done({ stdout: wellFormed(stdout), stderr, code, answeredAt, ms: Date.now() - started }),
    );
    child.stdin.end(JSON.stringify(input));
  });
}

/** Half an emoji: Node writes its escape, the client U+FFFD (as everywhere, js.rs). JSON.stringify escapes no whole one. */
const wellFormed = (json) => json.replace(/\\ud[89a-f][0-9a-f]{2}/g, '\ufffd');

/** One side: a new home and board, then the command `times` times. */
async function side(argv, row) {
  const { command = CMD.push, cwd = 'feature', task = TASK, project = gates(), state = STATE, times = 1 } = row;
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'awm-push-gate-home-')));
  const server = await board({
    'GET /api/tasks/t1': task,
    'GET /api/projects/p1': project,
    'POST /api/tasks/t1/gate-check': { http: 201, body: {} },
    ...row.routes,
  });
  try {
    mkdirSync(join(home, 'sessions'));
    writeFileSync(join(home, 'sessions', `${SID}.json`), JSON.stringify(state));
    for (const [name, value] of Object.entries(row.files ?? {})) {
      mkdirSync(join(home, 'sessions', name, '..'), { recursive: true });
      writeFileSync(join(home, 'sessions', name), JSON.stringify(value));
    }
    const since = Date.now();
    const input = {
      session_id: SID,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      cwd: dirs[cwd],
      ...row.input,
    };
    const env = {
      AWM_HOME: home,
      HOME: home,
      AWM_URL: row.down ? 'http://127.0.0.1:9' : server.url,
      AWM_DEDUPE_MS: '0',
      AWM_DEBUG: '1',
      CLAUDE_PLUGIN_ROOT: PLUGIN,
      ...row.env,
    };
    const runs = [];
    for (let i = 0; i < times; i++) runs.push(await spawnHook(argv, input, env));
    return {
      runs,
      answer: steady({
        out: runs.map((r) => [r.code, r.stdout]),
        requests: server.requests.sort(),
        files: tree(home, since),
      }),
    };
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}

/** Times counted from this run (a state seeded "25 h ago") differ in a later one. */
const steady = (answer) =>
  JSON.parse(
    JSON.stringify(answer).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, (at) =>
      Math.abs(Date.now() - Date.parse(at)) < 3 * 86_400_000 ? '<recent>' : at,
    ),
  );

const kindOf = (stdout) => {
  if (!stdout) return 'silent';
  const o = JSON.parse(stdout).hookSpecificOutput;
  return o.permissionDecision ?? (o.additionalContext ? 'warn' : 'unknown');
};

/** Runs both sides; `want` = [kind, a part of the text] of the first run. */
async function compare(row, want, text) {
  const node = await golden({ '<base>': base });
  const rust = await side([BIN, ['push-gate']], row);
  const seen = `rust: ${rust.runs[0].stderr}`;
  expect(kindOf(rust.runs[0].stdout), seen).toBe(want);
  if (text) expect(rust.runs[0].stdout).toContain(text);
  expect(rust.answer, seen).toEqual(node);
  return { rust };
}

// Not concurrent: the recorded answers are found by the running test's name.
const each = (rows) => it.each(Object.entries(rows).map(([name, row]) => [name, row]));
const table = (rows) =>
  each(rows)('%s', async (_name, [row, want, text]) => {
    await compare(typeof row === 'function' ? row() : row, want, text);
  });

describe.skipIf(!BIN || !HAS_GIT)('push-gate: Node and Rust', () => {
  describe('modes', () => {
    const rows = {};
    for (const [name, command] of Object.entries(CMD)) {
      Object.assign(rows, {
        [`${name}: gates off`]: [{ command, project: gates({ ...SIZE, enabled: false }) }, 'silent'],
        [`${name}: no gates`]: [{ command, project: { id: 'p1' } }, 'silent'],
        [`${name}: warn`]: [{ command, project: gates({ ...SIZE, mode: 'warn' }) }, 'warn', 'gate size: '],
        [`${name}: block`]: [{ command, project: gates(SIZE) }, 'deny', '(gates mode \\"block\\"'],
        [`${name}: block, nothing found`]: [{ command, project: gates({ maxLines: 99 }) }, 'silent'],
        [`${name}: block, a board finding alone`]: [
          { command, task: { ...TASK, openQuestions: 2 }, project: gates({ maxLines: 99 }) },
          'warn',
          '2 open question(s)',
        ],
        [`${name}: repo setting, gate finding in warn`]: [
          { command, cwd: 'block', project: gates({ ...SIZE, mode: 'warn' }) },
          'deny',
          '(gate: \\"block\\" in .claude/awm.json)',
        ],
        [`${name}: repo setting, board finding, gates off`]: [
          { command, cwd: 'block', task: { ...TASK, openQuestions: '3' }, project: { id: 'p1', gates: null } },
          'deny',
          '3 open question(s)',
        ],
        [`${name}: not in steps`]: [{ command, project: gates({ ...SIZE, steps: ['x'] }) }, 'silent'],
      });
    }
    table(rows);
  });

  describe('findings', () => {
    const merge = (task, more = {}) => ({ command: CMD.merge, cwd: 'block', task: { ...TASK, ...task }, ...more });
    const steps = (n) => Array.from({ length: n }, (_, i) => ({ id: `s${i}`, title: `T${i}`, status: 'in_progress' }));
    const items = (n) => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, text: `C${i}`, done: false }));
    const REVIEW = { enabled: true, model: 'opus', steps: ['push', 'pr-merge'] };
    const reviewed = (over, subtasks = TASK.subtasks) => ({
      project: gates({ review: REVIEW }),
      task: {
        ...TASK,
        subtasks,
        gateCheck: { review: { verdict: 'pass', sha: head, dirty: false, model: 'opus', ...over } },
      },
    });
    table({
      'in review': [merge({ status: 'in_review' }), 'deny', 'is in_review'],
      'subtasks running': [merge({ subtasks: steps(2) }), 'deny', "2 subtask(s) still in_progress: 'T0', 'T1'"],
      'more than three running': [merge({ subtasks: steps(4) }), 'deny', "'T2', ..."],
      'no summary under review': [
        merge({ summary: null }, { project: { id: 'p1', reviewRequired: true } }),
        'deny',
        'no handoff summary',
      ],
      'no summary without review': [merge({ summary: null }, { project: { id: 'p1' } }), 'silent'],
      'definition of done': [
        merge(
          { dodCheck: { items: [{ id: 'd2', notApplicable: 'x' }, { id: 'd3' }] } },
          {
            project: {
              id: 'p1',
              definitionOfDone: [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }, { id: 'd4', phase: 'after-merge' }, {}],
            },
          },
        ),
        'deny',
        '3 Definition-of-Done item(s) not confirmed: #d1, #d3, #undefined',
      ],
      'no dodCheck': [merge({ dodCheck: null }), 'deny', '#d1'],
      criteria: [merge({ criteria: items(4) }), 'deny', "4 acceptance criteria not ticked: 'C0', 'C1', 'C2', ..."],
      'red test run': [
        merge({}, { state: { ...STATE, lastTestRun: { taskId: 't1', ok: false, summary: '1 failed' } } }),
        'deny',
        'last test run failed (1 failed)',
      ],
      'red test run of another task': [
        merge({}, { state: { ...STATE, lastTestRun: { taskId: 't2', ok: false, summary: '1 failed' } } }),
        'silent',
      ],
      'all at once': [
        () =>
          merge(
            { status: 'in_review', openQuestions: 1, subtasks: steps(1), dodCheck: null, criteria: items(1) },
            { project: gates({ ...SIZE, ...TEST, requireTestChange: true, protectedPaths: ['deploy/**'] }) },
          ),
        'deny',
        'gate protectedPaths: touches protected paths: deploy/zażółć 😀.yml',
      ],
      'test change': [{ project: gates({ requireTestChange: true }) }, 'deny', 'gate testChange: no test file'],
      'files, not ignored': [{ project: gates({ maxFiles: 1 }) }, 'deny', 'gate size: 2 files > 1 max'],
      'files, one ignored': [{ project: gates({ maxFiles: 1, ignorePaths: ['deploy/'] }) }, 'silent'],
      'review: none': [{ project: gates({ review: REVIEW }) }, 'deny', 'gate review: no review recorded'],
      'review: failed': [() => reviewed({ verdict: 'fail', counts: { confirmed: 2 } }), 'deny', '2 confirmed'],
      'review: stale': [() => reviewed({ sha: 'f'.repeat(40) }), 'deny', 'gate review: reviewed fffffff'],
      'review: other model': [() => reviewed({ model: 'haiku' }), 'deny', 'requires model opus'],
      'review: open findings': [
        () => reviewed({}, [{ title: 'review: x', status: 'todo' }]),
        'deny',
        '1 open review: subtasks',
      ],
      'review: ok': [() => reviewed({}), 'silent'],
      'review: dirty tree': [() => ({ ...reviewed({}), cwd: 'dirty' }), 'deny', 'uncommitted changes'],
    });
  });

  describe('the recorded check', () => {
    const checked = (over, more = {}) => ({
      project: gates(TEST),
      task: { ...TASK, gateCheck: check(over) },
      ...more,
    });
    const last = (gateCheck, more = {}) => ({
      cwd: 'main',
      command: CMD.merge,
      project: gates(TEST),
      task: { ...TASK, gateCheck },
      ...more,
    });
    table({
      none: [{ project: gates(TEST) }, 'deny', '--task t1 --agent a1 (Bash timeout >= 91 s)'],
      fresh: [() => checked({}), 'silent'],
      'fresh, upper case': [() => checked({ sha: head.toUpperCase() }), 'silent'],
      'a tree dirty now': [() => checked({}, { cwd: 'dirty' }), 'silent'],
      stale: [() => checked({ sha: 'f'.repeat(40) }), 'deny', 'gate test: not run for HEAD'],
      dirty: [() => checked({ dirty: true }), 'deny', 'gate test: ran on uncommitted changes'],
      'other command': [() => checked({ commands: { test: 'x' } }), 'deny', 'command changed since the check'],
      'no commands recorded': [() => checked({ commands: undefined }), 'silent'],
      failed: [
        () => checked({ results: [{ gate: 'test', status: 'fail', detail: `${'x'.repeat(499)}😀` }] }),
        'deny',
        'gate test: failed at ',
      ],
      'odd results': [
        () => checked({ results: [null, 7, 'test', { gate: 'test', status: 5, detail: { a: 1 } }] }),
        'silent',
      ],
      'results no list': [() => checked({ results: { gate: 'test' } }), 'deny', 'not run for HEAD'],
      'not ahead: none': [() => last(null), 'deny', 'gate: no gate check recorded for this task'],
      'not ahead: ok': [() => last(check()), 'silent'],
      'not ahead: failed': [
        () => last(check({ ok: false, results: [null, { gate: 'size', status: 'fail' }, { status: 'fail' }] })),
        'deny',
        'gate: last check failed at ',
      ],
      'not ahead: failed, no results': [() => last({ ok: false }), 'deny', 'failed at : unknown gates'],
      'not ahead: review': [
        () => last(check(), { project: gates({ review: { enabled: true, steps: ['pr-merge'] } }) }),
        'deny',
        'gate review: no review recorded',
      ],
    });
  });

  describe('repository', () => {
    const project = gates(SIZE);
    const task = { ...TASK, openQuestions: 1 };
    table({
      'base not found': [
        { project: gates({ baseBranch: ' develop ' }) },
        'deny',
        'gate: base branch develop not found',
      ],
      'base like an option': [{ project: gates({ baseBranch: '--all' }) }, 'deny', 'base branch --all not found'],
      'base by name': [{ project: gates({ ...SIZE, baseBranch: 'main' }) }, 'deny', 'gate size: '],
      'base of an odd type': [{ project: gates({ ...SIZE, baseBranch: 7 }) }, 'deny', 'gate size: '],
      'not a repository': [{ project, cwd: 'plain' }, 'silent'],
      'not a repository, board finding': [{ project, task, cwd: 'plain' }, 'warn', '1 open question(s)'],
      'not a repository, repo setting': [{ project, task, cwd: 'plainBlock' }, 'deny', '1 open question(s)'],
      'no commit': [{ project, task, cwd: 'empty' }, 'warn', '1 open question(s)'],
      'missing folder': [{ project, task, cwd: 'missing' }, 'warn', '1 open question(s)'],
      'git missing': [{ project, task, env: { PATH: '/nonexistent' } }, 'warn', '1 open question(s)'],
      'a glob JavaScript refuses': [
        { project: gates({ ...SIZE, protectedPaths: ['x[z-a]'] }), task, cwd: 'block' },
        'deny',
        '1 open question(s)',
      ],
    });
  });

  describe('the board fails', () => {
    const failing = { http: 500, body: { error: 'boom' } };
    const withGates = { ...STATE, gates: { ...GATES, ...SIZE } };
    const other = { ...TASK, projectId: 'p2' };
    const p2 = (answer) => ({ 'GET /api/projects/p2': answer });
    table({
      down: [{ down: true, state: withGates }, 'silent'],
      'task 500': [{ task: failing, state: withGates }, 'silent'],
      'task null': [{ task: null, state: withGates }, 'silent'],
      'task not JSON': [{ task: { http: 200, raw: '{"id":' }, state: withGates }, 'silent'],
      'task empty': [{ task: { http: 200, raw: '' }, state: withGates }, 'silent'],
      'project 500, push': [{ project: failing, state: withGates }, 'deny', 'gate size: '],
      'project 500, pr create': [{ command: CMD.create, project: failing, state: withGates }, 'deny', 'gate size: '],
      'project 500, pr merge': [{ command: CMD.merge, project: failing, state: withGates }, 'silent'],
      'project 500, no gates in the state': [{ project: failing }, 'silent'],
      'project null': [{ project: null, state: withGates }, 'deny', 'gate size: '],
      'project null, pr merge': [{ command: CMD.merge, project: null, state: withGates }, 'deny', 'gate size: '],
      'project not JSON': [{ project: { http: 200, raw: '<html>' }, state: withGates }, 'deny', 'gate size: '],
      'project without gates': [{ project: { id: 'p1' }, state: withGates }, 'deny', 'gate size: '],
      'POST 500': [
        { project: gates(SIZE), routes: { 'POST /api/tasks/t1/gate-check': failing } },
        'deny',
        'gate size: ',
      ],
      'another project': [{ task: other, project: {}, routes: p2(gates(SIZE)) }, 'deny', 'gate size: '],
      'another project fails': [{ task: other, state: withGates, routes: p2(failing) }, 'silent'],
      'no project in the state': [
        { state: { agentId: 'a1', taskId: 't1' }, project: gates(SIZE) },
        'deny',
        'gate size: ',
      ],
      'no project in the state, its fetch fails': [
        { state: { agentId: 'a1', taskId: 't1', gates: withGates.gates }, project: failing },
        'deny',
        'gate size: ',
      ],
      'no project in the task': [
        { command: CMD.merge, task: { ...TASK, projectId: null }, project: failing, state: withGates },
        'deny',
        'gate size: ',
      ],
    });
  });

  // Together they would slow each other down.
  describe.sequential('a slow board', () => {
    const slow = (body, wait = 3500) => ({ http: 200, body, wait });
    const withGates = { ...STATE, gates: { ...GATES, ...SIZE } };

    it('task over 2 s', async () => {
      const { rust } = await compare({ task: slow(TASK), state: withGates }, 'silent');
      expect(rust.runs[0].ms).toBeLessThan(3300);
    });

    it('project over 2 s: the gates of the state', async () => {
      const { rust } = await compare({ project: slow(gates()), state: withGates }, 'deny', 'gate size: ');
      expect(rust.runs[0].ms).toBeLessThan(3300);
    });

    it('task and project are fetched at the same time', async () => {
      const row = { task: slow(TASK, 1300), project: slow(gates(SIZE), 1300) };
      const { rust } = await compare(row, 'deny', 'gate size: ');
      expect(rust.runs[0].ms).toBeLessThan(2500);
    });

    it('a slow POST ends after 1 s and does not hold the denial back', async () => {
      const row = { project: gates(SIZE), routes: { 'POST /api/tasks/t1/gate-check': slow({}) } };
      const { rust } = await compare(row, 'deny', 'gate size: ');
      const [{ ms, answeredAt }] = rust.runs;
      expect(ms - answeredAt).toBeGreaterThan(800);
      expect(ms - answeredAt).toBeLessThan(2000);
    });
  });

  describe('malformed answers', () => {
    const block = (task, more = {}) => ({ command: CMD.merge, cwd: 'block', task: { ...TASK, ...task }, ...more });
    table({
      'task a string': [{ task: 'x', cwd: 'block', project: gates(SIZE) }, 'deny', "task #undefined 'undefined'"],
      'task a list': [{ command: CMD.merge, task: [1], project: gates(SIZE) }, 'deny', 'task #undefined'],
      'task empty object': [{ command: CMD.merge, task: {}, project: gates(SIZE) }, 'deny', 'gate size: '],
      'task false': [{ task: false, project: gates(SIZE) }, 'silent'],
      'odd id and title': [
        block({ id: 7, title: [1, null, { a: 1 }], openQuestions: 1 }),
        'deny',
        '1,,[object Object]',
      ],
      'questions true': [block({ openQuestions: true }), 'deny', '1 open question(s)'],
      'questions a list': [block({ openQuestions: ['2.50'] }), 'deny', '2.5 open question(s)'],
      'questions an object': [block({ openQuestions: {} }), 'silent'],
      'questions negative': [block({ openQuestions: -1 }), 'silent'],
      'subtasks an object': [block({ subtasks: { status: 'in_progress' }, openQuestions: 1 }), 'deny', '1 open'],
      'subtasks odd': [block({ subtasks: [1, 'x', [], { status: 'in_progress' }] }), 'deny', "'undefined'"],
      'subtasks with null': [block({ subtasks: [null], openQuestions: 1 }), 'silent'],
      'criteria with null': [block({ criteria: [null], openQuestions: 1 }), 'silent'],
      'criteria odd': [block({ criteria: [0, { done: 1 }, { done: '' }] }), 'deny', '2 acceptance criteria'],
      'dodCheck a string': [block({ dodCheck: 'x' }), 'deny', '#d1'],
      'dodCheck items an object': [block({ dodCheck: { items: {} } }), 'silent'],
      'dodCheck items with null': [block({ dodCheck: { items: [null] } }), 'silent'],
      'dodCheck items empty text': [block({ dodCheck: { items: '' } }), 'deny', '#d1'],
      'dod ids of other types': [
        block(
          { dodCheck: { items: [{ id: 1, confirmed: 1 }, { confirmed: true }, { id: {}, confirmed: true }] } },
          { project: { definitionOfDone: [{ id: '1' }, { id: 1 }, {}, { id: {} }] } },
        ),
        'deny',
        '2 Definition-of-Done item(s) not confirmed: #1, #[object Object]',
      ],
      'dod with null': [block({}, { project: { definitionOfDone: [null] } }), 'silent'],
      'project a string': [block({ openQuestions: 1 }, { project: 'x' }), 'deny', '1 open'],
      'project a list': [block({ openQuestions: 1 }, { project: [] }), 'deny', '1 open'],
      'gates a string': [{ project: { gates: 'x' }, state: { ...STATE, gates: { ...GATES, ...SIZE } } }, 'silent'],
      'gates zero': [
        { project: { gates: 0 }, state: { ...STATE, gates: { ...GATES, ...SIZE } } },
        'deny',
        'gate size: ',
      ],
      'gates enabled as text': [{ project: gates({ ...SIZE, enabled: 'true' }) }, 'silent'],
      'gates steps as text': [{ project: gates({ ...SIZE, steps: 'push' }) }, 'silent'],
      'gates odd limits': [{ project: gates({ maxLines: '3', maxFiles: 1.9 }) }, 'deny', 'files > 1 max'],
      'gates odd timeout': [
        { project: gates({ testCommand: 'x', commandTimeoutSec: '5' }) },
        'deny',
        '(Bash timeout >= 600 s)',
      ],
      'gates mode missing': [{ project: gates({ ...SIZE, mode: undefined }) }, 'warn', 'gate size: '],
      'gateCheck a string': [{ project: gates(TEST), task: { ...TASK, gateCheck: 'x' } }, 'deny', 'not run'],
      'gateCheck a list, not ahead': [
        { cwd: 'main', project: gates(TEST), task: { ...TASK, gateCheck: [] }, command: CMD.create },
        'silent',
      ],
      'half an emoji': [
        { cwd: 'block', task: { http: 200, raw: '{"id":"t1","title":"a\\ud83d","openQuestions":1}' }, project: {} },
        'deny',
        'a\ufffd',
      ],
      'state of odd types': [
        { state: { ...STATE, lastTestRun: 'x', gateReported: 'x', agentControls: 5 }, project: gates(SIZE) },
        'deny',
        'gate size: ',
      ],
    });
  });

  describe('session', () => {
    const control = (c) => ({ ...STATE, agentControls: { a1: { control: c, checkedAt: ago(48) } } });
    const finished = (over) => ({ agentId: 'a1', lastFinishedTask: { id: 't1', at: ago(23), ...over } });
    const inReview = { ...TASK, status: 'in_review' };
    const url = 'https://github.com/O/R/pull/12';
    const linked = { ...inReview, prs: [null, `${url.toLowerCase()}/files`] };
    const sub = { 'sess.subagents/sub1.json': { agentId: 'a2.secret', taskId: 't1', verified: true } };
    const warned = `AWM gate (git push) for task #t1 '${TASK.title}': 1 open question(s) to the human.`;
    const asking = { task: { ...TASK, openQuestions: 1 }, project: { id: 'p1' } };
    const merge = (command, more) => ({ command, cwd: 'block', state: finished(), project: {}, ...more });
    table({
      paused: [
        { state: control({ paused: true, pausedBy: 'K', pauseReason: 'r' }) },
        'deny',
        'you were paused by K (r)',
      ],
      'paused, no task': [
        { state: { ...control({ paused: true }), taskId: null }, down: true },
        'deny',
        'you were paused',
      ],
      stopped: [{ state: control({ stopRequested: true, stopReason: 'x' }) }, 'deny', 'finish and hand back (x)'],
      'not paused': [{ state: control(null), project: gates(SIZE) }, 'deny', 'gate size: '],
      'worker merges': [{ command: CMD.merge, env: { AWM_WORKER_RUN: 'r1' }, down: true }, 'deny', 'worker runs stop'],
      'worker pushes': [{ env: { AWM_WORKER_RUN: 'r1' }, project: gates(SIZE) }, 'deny', 'gate size: '],
      'no task': [{ state: { agentId: 'a1', projectId: 'p1' }, project: gates(SIZE) }, 'silent'],
      'no state': [{ state: null, project: gates(SIZE) }, 'silent'],
      'other command': [{ command: 'echo "git push"', project: gates(SIZE) }, 'silent'],
      chain: [{ command: 'git -C x push && gh pr merge', task: inReview, cwd: 'block' }, 'deny', '(gh pr merge)'],
      'a secret in the headers': [
        { state: { ...STATE, agentSecret: 's3' }, project: gates({ ...SIZE, ...TEST }), env: { AWM_TOKEN: 'tok' } },
        'deny',
        '--agent a1 (',
      ],
      'finished task, push': [{ state: finished(), project: gates(SIZE) }, 'silent'],
      'finished task, create': [
        { command: CMD.create, state: finished(), project: gates(SIZE) },
        'deny',
        'gate size: ',
      ],
      'finished task, PR linked': [merge('gh pr merge 12', { task: linked }), 'deny', 'is in_review'],
      'finished task, PR linked by URL': [merge(`gh pr merge ${url}`, { task: linked }), 'deny', 'is in_review'],
      'finished task, another PR': [merge('gh pr merge 2', { task: linked }), 'silent'],
      'finished task, another URL': [merge('gh pr merge https://github.com/o/x/pull/12', { task: linked }), 'silent'],
      'finished task, no PR linked': [merge('gh pr merge 12', { task: inReview }), 'silent'],
      'finished task, a branch': [merge('gh pr merge feat/x', { task: inReview }), 'deny', 'is in_review'],
      'finished task, no argument': [merge('gh pr merge --squash', { task: inReview }), 'deny', 'is in_review'],
      'finished over a day ago': [merge('gh pr merge', { task: inReview, state: finished({ at: ago(25) }) }), 'silent'],
      'finished, no time': [merge('gh pr merge', { task: inReview, state: finished({ at: null }) }), 'silent'],
      'reported before': [{ ...asking, state: { ...STATE, gateReported: { 't1:push': warned } } }, 'silent'],
      'reported before, now denied': [
        { ...asking, cwd: 'block', state: { ...STATE, gateReported: { a: 'x', 't1:push': warned, b: 'y' } } },
        'deny',
        '1 open',
      ],
      'reported before, now clean': [
        { project: {}, state: { ...STATE, gateReported: { 't1:push': warned } } },
        'silent',
      ],
      'a subagent, reported before': [
        {
          ...asking,
          input: { agent_id: 'sub1' },
          files: sub,
          state: { ...STATE, gateReported: { 't1:push': warned } },
        },
        'warn',
        '1 open',
      ],
      'a subagent of its own agent': [
        { input: { agent_id: 'sub1' }, files: sub, state: { agentId: 'a1' }, project: gates({ ...SIZE, ...TEST }) },
        'deny',
        '--agent a2.secret',
      ],
      'a subagent without a mapping': [{ input: { agent_id: 'sub2' }, project: gates(SIZE) }, 'deny', 'gate size: '],
    });

    it('a warning is shown once per session, a denial and a warning in a subagent each time', async () => {
      const kinds = ({ runs }) => runs.map((r) => kindOf(r.stdout));
      const warn = await compare({ ...asking, times: 2 }, 'warn');
      expect(kinds(warn.rust)).toEqual(['warn', 'silent']);
      const deny = await compare({ project: gates(SIZE), times: 2 }, 'deny');
      expect(kinds(deny.rust)).toEqual(['deny', 'deny']);
      const inSub = await compare({ ...asking, input: { agent_id: 'sub1' }, files: sub, times: 2 }, 'warn');
      expect(kinds(inSub.rust)).toEqual(['warn', 'warn']);
    });
  });
});
