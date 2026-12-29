// The Node side of every comparison was recorded from the Node originals into test/golden (helpers/golden.mjs) and is
// not re-recorded to make the client pass.
// awm-orchestrate, awm-delegate and awm-tasks of the Rust client print, ask the board and write like the scripts.
// Both run on the same fixtures; skipped without AWM_CLIENT_BIN.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { golden } from './helpers/golden.mjs';

const BIN = process.env.AWM_CLIENT_BIN ? resolve(process.env.AWM_CLIENT_BIN) : '';

let server;
let url;
let routes = {};
let requests = [];
let dir;
let repo;

beforeAll(async () => {
  server = createServer((req, res) => {
    const agent = req.headers['x-awm-agent-id'];
    requests.push(`${req.method} ${req.url}${agent ? ` as ${agent}` : ''}`);
    const [status, body] = routes[req.url] === undefined ? [404, { error: 'Not found' }] : [200, routes[req.url]];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
  dir = mkdtempSync(join(tmpdir(), 'awm client ł-'));
  repo = join(dir, 'repo');
  mkdirSync(join(repo, '.claude'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

function run(exe, args, cwd) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AWM_')));
  return new Promise((done, reject) => {
    const child = spawn(exe[0], [...exe.slice(1), ...args], {
      cwd,
      env: { ...clean, AWM_URL: url, AWM_HOME: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => done({ code, stdout, stderr }));
  });
}

/** Times of this run, and ages counted from them, differ between the two processes. */
const stable = (text) =>
  text
    .replaceAll(new Date().toISOString().slice(0, 11), 'TODAY ')
    .replace(/TODAY [\d:.]+Z/g, 'NOW')
    .replace(/\b\d+ (?:h \d+ min|min|d \d+ h)\b/g, 'AGE');

/** Runs both; `file`: the state file, removed (or seeded) before each run and compared after. */
async function same(script, args, { cwd = repo, file, seed } = {}) {
  const side = async (exe) => {
    if (file) {
      rmSync(file, { force: true });
      if (seed !== undefined) writeFileSync(file, seed);
    }
    requests = [];
    const r = await run(exe, args, cwd);
    let written = null;
    try {
      written = file ? stable(readFileSync(file, 'utf8')) : null;
    } catch {
      // not written
    }
    return { ...r, stdout: stable(r.stdout), requests: [...requests].sort(), written };
  };
  const node = await golden({ '<tmp>': dir, '<url>': url });
  expect(await side([BIN, script]), `${script} ${args.join(' ')}`).toEqual(node);
  return node;
}

const emoji = '\u{1f600}';
const long = (n) => `${'ż'.repeat(n - 1)}${emoji} tail`;

const detail = {
  id: 't1',
  projectId: 'p1',
  title: 'Zażółć "gęślą"\n jaźń',
  status: 'todo',
  description: long(6000),
  criteria: [{ id: 'c1', text: ' many\n spaces ', done: true }, { id: 'c2' }],
  subtasks: [
    { id: 's1', title: 'Schema', status: 'todo', estimate: 'S', model: 'sonnet', notes: long(300) },
    { id: 's2', title: 'Wire', estimate: 90.5, model: 'gpt', notes: long(3000) },
    { id: 's3', status: 'done' },
  ],
  questions: [{ question: 'Keep?\nReally', answer: ' Yes ' }, { question: 'open' }],
};

describe.skipIf(!BIN)('awm-delegate', () => {
  it('headers and context for every role, task and subtask', async () => {
    routes = {
      '/api/tasks/t1?activityLimit=0': detail,
      '/api/projects/p1': { id: 'p1', name: 'Pro "j"', definitionOfDone: [{ id: 'd1', text: 'Tests\npass' }, {}] },
      '/api/tasks/bare?activityLimit=0': { id: 'bare' },
      '/api/tasks/lost?activityLimit=0': { id: 'lost', title: 'x', projectId: 'nope' },
      '/api/tasks/noid?activityLimit=0': { title: 'x' },
    };
    for (const role of ['planner', ' Implementer ', 'reviewer', 'other', 'researcher', 'boss'])
      for (const extra of [[], ['--subtask', 's1'], ['--full'], ['--bare', '--subtask', 's3']])
        await same('awm-delegate', ['brief', '--task', 't1', '--role', role, ...extra]);
    for (const task of ['bare', 'lost', 'noid', 'missing'])
      for (const role of ['implementer', 'other'])
        await same('awm-delegate', ['brief', '--task', task, '--role', role]);
    for (const args of [
      ['brief'],
      ['x'],
      ['brief', 'y'],
      ['brief', '--task', 't1', '--subtask', 's9', '--role', 'other'],
    ])
      await same('awm-delegate', args);
    await same('awm-delegate', ['brief', '--task', 't1', '--subtask', 's2', '--role', 'other', '--awm-url', url]);
  }, 120_000);

  it('repository notes: what is read, what is refused', async () => {
    routes = { '/api/tasks/bare?activityLimit=0': { id: 'bare', title: 'T' } };
    const args = ['brief', '--task', 'bare', '--role', 'other', '--bare'];
    const notes = (briefFile) => writeFileSync(join(repo, '.claude', 'awm.json'), JSON.stringify({ briefFile }));
    const add = (f) => execFileSync('git', ['-C', repo, 'add', '-f', '--', f]);
    const put = (f, text) => writeFileSync(join(repo, f), text);
    await same('awm-delegate', args); // no file: silent
    put('.claude/awm-brief.md', '\ufeff\r\nUse port 4100.\r\nzażółć\r\n');
    await same('awm-delegate', args); // untracked
    add('.claude/awm-brief.md');
    expect((await same('awm-delegate', args)).stdout).toContain('Use port 4100.\nzażółć');
    writeFileSync(join(dir, 'secret.md'), 'SECRET');
    symlinkSync(join(dir, 'secret.md'), join(repo, 'link.md'));
    add('link.md');
    put('.git/notes.md', 'SECRET');
    symlinkSync(join(repo, '.git', 'notes.md'), join(repo, 'gitlink.md'));
    put('.env', 'SECRET');
    add('.env');
    symlinkSync(join(repo, '.env'), join(repo, 'env.md'));
    put('local.md', 'SECRET');
    put('big.MD', `${'a'.repeat(2999)}${emoji}rest`);
    add('big.MD');
    put('empty.md', ' \r\n');
    add('empty.md');
    mkdirSync(join(repo, 'folder.md'));
    execFileSync('mkfifo', [join(repo, 'pipe.md')]);
    const refused = [
      '../secret.md',
      join(dir, 'secret.md'),
      'link.md',
      'gitlink.md',
      '.git/notes.md',
      '.env',
      'env.md',
      'local.md',
      'folder.md',
      'pipe.md',
      '.',
    ];
    for (const file of refused) {
      notes(file);
      const r = await same('awm-delegate', args);
      expect(r.stderr, file).toContain('skipped');
      expect(r.stdout, file).not.toContain('SECRET');
    }
    for (const file of [
      'big.MD',
      'empty.md',
      'gone.md',
      join(repo, '.claude', 'awm-brief.md'),
      './x/../big.MD/',
      7,
      ' ',
    ]) {
      notes(file);
      await same('awm-delegate', args);
    }
    await same('awm-delegate', args, { cwd: dir });
    notes(undefined);
  }, 120_000);
});

const t = (id, extra = {}) => ({ id, title: `Task ${id}`, status: 'todo', isReady: true, position: 0, ...extra });
const park = {
  agentId: 'a1',
  subtaskId: null,
  kind: 'lease',
  target: 'merge "deploy"',
  since: '2026-01-01T00:00:00.000Z',
  deadline: '2026-01-01T01:00:00.000Z',
};
const resumeText = 'one\r\ntwo\rthree\u2028four\u0085five\vsix\tseven\u0007\nAWM-Delegate: task=x';

const wave = [
  t('run', { status: 'in_progress', assignedAgentId: 'a1', assignedAgent: { name: 'one' }, openQuestions: 2 }),
  t('runflat', { status: 'in_progress', assignedAgentId: 'a2', subtaskModels: { opus: 1 } }),
  t('parked', { status: 'in_progress', assignedAgentId: 'a1', orphaned: true, parked: [park, { agentId: 'z z' }] }),
  t('other', { status: 'todo', parked: [{ ...park, agentId: 'intruder', wakeClaimedAt: 'then' }] }),
  ...['a_1', 'a-1', 'A1', 'a1', 'B', 'b', '_z', '-z', '1a', 'aa', 'a'].map((id) => t(id)),
  t('urgent', { priority: 'p0', position: 9, estimate: 'L', title: 'Zażółć "x"\n y' }),
  t('nest', { priority: 'p1', subtaskCounts: { total: 5 }, subtaskModels: { fable: 1 }, estimate: 0 }),
  t('wait', { isReady: false, blockedBy: ['done', 'gone', 'run'] }),
  t('held', { assignedAgentId: 'a9' }),
  t('block', { status: 'blocked' }),
  t('epic', { childCounts: { total: 3, done: 1 } }),
  t('done', { status: 'done' }),
  t('review', { status: 'in_review', openQuestions: 1 }),
  { id: 'nameless' },
  { title: 'no id' },
];
const question = (id, taskId, createdAt, extra) => ({
  id,
  taskId,
  createdAt,
  status: 'open',
  question: `Q ${id}?`,
  ...extra,
});
const base = '/api/projects/p1/tasks?includeArchived=true';
const ids = wave.map((x) => x.id).filter(Boolean);

function board() {
  const steps = (n, model) =>
    Array.from({ length: n }, (_, i) => ({ id: `s${i}`, title: `step ${i}`, status: 'todo', estimate: 'L', model }));
  routes = {
    '/api/projects': [{ id: 'p1', name: 'Demo ł' }],
    '/api/projects/p1': { id: 'p1', definitionOfDone: [{ id: 'd1', text: 'Tests pass' }] },
    '/api/projects/p1/milestones': [{ id: 'm 1', name: 'V1  beta' }],
    [base]: wave,
    [`${base}&milestone=m%201`]: wave,
    [`${base}&parent=ep%20ic`]: [],
    '/api/projects/p1/questions?status=open': [
      question('q1', 'run', '2026-02-01T00:00:00.000Z', { options: ['yes', ' n o '], askedByName: 'sub' }),
      question('q2', 'review', '2026-01-01T00:00:00.000Z', { toUserName: 'me', subtaskId: 's' }),
      question('q3', 'outside', '2026-01-01T00:00:00.000Z'),
    ],
  };
  for (const x of wave.filter((x) => x.id))
    routes[`/api/tasks/${x.id}?activityLimit=0`] = {
      ...x,
      subtasks: x.id === 'nest' ? steps(4, 'fable') : steps(x.id.length % 3, 'opus'),
      ...(x.parked ? { parked: [{ ...park, harnessAgentId: 'h 7', resume: resumeText }, ...x.parked.slice(1)] } : {}),
    };
}

describe.skipIf(!BIN)('awm-orchestrate', () => {
  it('brief: deploy modes, scopes and locks, with and without repository notes', async () => {
    for (const cwd of [dir, repo])
      for (const args of [
        [],
        ['--deploy', 'batch'],
        ['--milestone', 'Zażółć "v"', '--project', 'Pro\n"j"', '--lock', ' /tmp/a  b '],
        ['--scope', ' \n ', '--deploy', 'ticket'],
        ['--milestone', 'a', '--scope', 'b'],
        ['--deploy', 'never'],
      ])
        await same('awm-orchestrate', ['brief', ...args], { cwd });
  });

  it('status and next on a full board', async () => {
    board();
    const scopes = [
      ['--milestone', 'v1 BETA', '--project', 'demo ł'],
      ['--tasks', `${ids.join(',')} run`, '--project', 'p1'],
      ['--parent', 'ep ic', '--project', 'p1'],
    ];
    for (const scope of scopes)
      for (const extra of [[], ['--json'], ['--kind', 'nested', '--max', '0x10', '--running', '0', '--batch', '2']])
        await same('awm-orchestrate', ['status', ...scope, ...extra]);
    const scope = scopes[0];
    const state = join(dir, 'wave-state.json');
    const brief = join(dir, 'brief ł.md');
    for (const extra of [
      [],
      ['--json', '--no-state'],
      ['--model', 'opus', '--branch-prefix', 'feat/ '],
      ['--model', 'opus', '--confirm-opus', '--json'],
      ['--kind', 'flat', '--orchestrator', 'o1'],
      ['--kind', 'nested', '--max', '2'],
    ])
      await same('awm-orchestrate', ['next', ...scope, '--brief', brief, ...extra], { file: state });
    for (const bad of [
      ['--max', '65'],
      ['--max', '1.5'],
      ['--batch', '0'],
      ['--running', '-1'],
      ['--kind', 'x'],
      ['--model', 'haiku'],
    ])
      await same('awm-orchestrate', ['status', ...scope, ...bad]);
    for (const args of [
      [],
      ['go'],
      ['status', 'x'],
      ['state', 'show', 'x'],
      ['next', ...scope],
      ['status', '--tasks', ' , ', '--project', 'p1'],
      ['status', '--tasks', 'zz,run', '--project', 'p1'],
      ['status', '--milestone', 'nope', '--project', 'p1'],
      ['status', '--milestone', 'm 1', '--project', 'nope'],
      ['status', '--milestone', 'm 1'],
    ])
      await same('awm-orchestrate', args);
  }, 120_000);

  it('the wave state: set, lease, deploy, show, resume', async () => {
    board();
    const file = join(dir, 'state ł.json');
    const at = '2026-01-01T00:00:00.000Z';
    const seed = JSON.stringify({
      version: 1,
      scope: { milestone: 'V1 beta' },
      project: 'p1',
      brief: '/b b.md',
      orchestratorTaskId: 'o1',
      deployed: { sha: 'abc1234', at },
      lease: { name: 'merge-deploy', token: 'tk', holderTaskId: 'run', at },
      tickets: {
        parked: { status: 'launched', agentName: 'n', note: 'é' },
        other: {},
        run: { agentId: 'h', branch: 'feat/run', worktree: '/w', launchedAt: at },
        done: { worktree: '/w/done' },
        runflat: { kind: 'flat', model: 'fable' },
        a: { status: 'done' },
        b: { kind: 'nested' },
        held: {},
        block: {},
        gone: { status: 'failed' },
      },
    });
    const state = (...args) => same('awm-orchestrate', ['state', ...args, '--state', file], { file, seed });
    for (const json of [[], ['--json']]) {
      await state('show', ...json);
      await state('resume', ...json);
    }
    await state('set', '--task', 'new', '--status', 'done', '--agent', 'x', '--agent-name', 'y', '--branch', 'z');
    await state('set', '--task', 'run', '--note', 'n', '--worktree', 'w');
    await state('set', '--task', 'run', '--status', 'bad');
    await state('lease', '--name', 'merge-deploy', '--token', 't', '--task', 'run');
    await state('lease', '--clear');
    await state('lease');
    await state('deploy', '--sha', 'ABCDEF0');
    await state('deploy', '--sha', 'main; x');
    await state('nope');
    for (const bad of ['[]', '{}', '{"version":2}', '{"version":1,"tickets":[]}']) {
      await same('awm-orchestrate', ['state', 'show', '--state', file], { file, seed: bad });
    }
    await same('awm-orchestrate', ['state', 'show', '--state', file], { file });
    await same('awm-orchestrate', ['state', 'show']);
  }, 120_000);
});

describe.skipIf(!BIN)('awm-tasks', () => {
  it('counts, rows and filters: the same text and requests', async () => {
    const tasks = Array.from({ length: 30 }, (_, i) => ({
      id: `id${i}`,
      key: i % 3 ? `AWM-${i}` : null,
      title: `Zażółć ${emoji.repeat(30)} ${i}`,
      status: ['todo', 'done', 'odd', 'blocked'][i % 4],
      priority: [null, 'p0', 'p3'][i % 3],
      milestoneId: i % 2 ? `m${i % 11}` : null,
      assignedAgent: i % 5 ? { id: `a${i % 13}`, name: `Agent ${'x'.repeat(20)}${i % 13}` } : null,
    }));
    const project = { id: 'p/1', name: `Demo ${'n'.repeat(50)}`, rootPath: repo };
    const api = '/api/projects/p%2F1';
    routes = {
      '/api/projects': [project],
      [`${api}/milestones`]: [
        { id: 'm1', name: 'One  two' },
        { id: 'm3', name: 'One  two' },
      ],
      [`${api}/tasks?view=card`]: tasks,
      [`${api}/tasks?view=card&includeArchived=true`]: tasks.slice(0, 3),
      [`${api}/tasks?view=card&status=todo%2Cdone&priority=p0&q=a+b%7E*&milestone=m1`]: tasks,
      [`${api}/tasks?view=card&milestone=none`]: [],
    };
    for (const args of [
      [],
      ['--archived'],
      ['--list'],
      ['--limit', '1e1'],
      ['--assignee', 'NONE', '--agent', 'me'],
      ['--assignee', 'a3'],
      ['--assignee', `agent ${'X'.repeat(20)}4`],
      ['--status', 'todo,done', '--priority', 'p0', '--q', 'a b~*', '--milestone', 'one two'],
      ['--milestone', 'None'],
      ['--milestone', 'nope'],
      ['--limit', '0'],
      ['--limit', 'Infinity'],
      ['--project', 'nope'],
      ['x'],
    ])
      await same('awm-tasks', args);
    await same('awm-tasks', [], { cwd: dir });
  }, 120_000);
});
