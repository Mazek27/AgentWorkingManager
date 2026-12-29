// plugin/scripts/awm-wait.mjs as a child process: its four forms, the exit codes, the kill of the command tree. The
// board is a local fake.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { redactor } from '../scripts/lib/park.mjs';
import { argv } from './helpers/command.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'awm-wait.mjs');
const posix = process.platform !== 'win32';

let dir;
let server;
let board;
let tasks = {};
let calls = [];
let control = {};
let parkStatus = 200;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'awm-wait-'));
  server = createServer((req, res) => {
    const own = /^\/api\/agents\/([^/]+)\/(park|heartbeat)$/.exec(req.url);
    if (own) {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        calls.push({ method: req.method, path: req.url, headers: req.headers, raw });
        const status = own[2] === 'park' ? parkStatus : 200;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(status === 200 ? control : { error: 'Not found' }));
      });
      return;
    }
    const id = /^\/api\/tasks\/([^/?]+)/.exec(req.url)?.[1];
    // each request takes the next answer of the task; the last one stays
    const answers = tasks[id] ?? [[404, { error: 'Task not found' }]];
    const [status, body] = answers.length > 1 ? answers.shift() : answers[0];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  board = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

const env = (extra) => ({
  ...process.env,
  AWM_URL: board,
  AWM_MCP_URL: `${board}/mcp`,
  AWM_HOME: dir,
  AWM_TOKEN: '',
  AWM_WAIT_POLL_MS: '30',
  AWM_WAIT_PARENT_MS: '50',
  ...extra,
});

function start(args, extra) {
  const child = spawn(...argv(SCRIPT, ...args), { env: env(extra) });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (d) => (out.stdout += d));
  child.stderr.on('data', (d) => (out.stderr += d));
  const done = new Promise((resolve) => child.on('close', (code) => resolve({ code, ...out })));
  return { child, done };
}
const run = (args, extra) => start(args, extra).done;
const lines = (text) => text.trimEnd().split('\n');

async function until(check, what) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`no ${what}`);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A command that starts a grandchild, writes its pid to `file` and never ends. */
const tree = (file) => [
  process.execPath,
  '-e',
  `const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
   require('node:fs').writeFileSync(${JSON.stringify(file)}, String(c.pid));
   setInterval(() => {}, 1000);`,
];
const pidIn = async (file) => {
  await until(() => existsSync(file) && readFileSync(file, 'utf8'), 'grandchild pid');
  return Number(readFileSync(file, 'utf8'));
};

describe('awm-wait usage', () => {
  it.each([
    [['--timeout', '5']],
    [['--timeout', '5', '--question', 'q', '--task', 't', '--', 'true']],
    [['--', 'true']],
    [['--timeout', '5', '--']],
    [['--timeout', '5', '--pid', '1', '--', 'true']],
    [['--timeout', '5', '--until-task', 't']],
    [['--timeout', '5', '--until-task', 't', '--status', 'finished']],
    [['--timeout', '5', '--question', 'q']],
  ])('%j exits 2', async (args) => {
    const r = await run(args);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('usage:');
    expect(r.stdout).toBe('');
  });
});

describe('awm-wait -- <command>', () => {
  it('exits with the code of the command; the outcome and the resume text end the output', async () => {
    const r = await run([
      '--timeout',
      '30',
      '--resume',
      'read the log',
      '--',
      process.execPath,
      '-e',
      'process.stdout.write("ran " + process.argv.slice(1).join(" ")); process.exit(7)',
      'arg',
      '--timeout',
    ]);
    expect(r.code).toBe(7);
    expect(lines(r.stdout)).toEqual([
      'ran arg --timeout',
      expect.stringMatching(/^exit 7 after \d+ s$/),
      'read the log',
    ]);
  });

  it('exits 127 for a command that does not exist', async () => {
    const r = await run(['--timeout', '30', '--', join(dir, 'no-such-command')]);
    expect(r.code).toBe(127);
    expect(r.stdout).toContain('ENOENT');
  });

  it.runIf(posix)('exits 128+n for a command ended by a signal', async () => {
    const r = await run(['--timeout', '30', '--', process.execPath, '-e', 'process.kill(process.pid, "SIGKILL")']);
    expect(r.code).toBe(137);
  });

  it('exits 3 at the timeout and kills the command tree', async () => {
    const file = join(dir, 'timeout.pid');
    const r = await run(['--timeout', '1', '--', ...tree(file)]);
    expect(r.code).toBe(3);
    expect(r.stdout).toMatch(/timed out after \d+ s/);
    const pid = await pidIn(file);
    await until(() => !alive(pid), 'end of the grandchild');
  });

  it.runIf(posix).each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ])('on %s kills the command tree and exits %i', async (sig, code) => {
    const file = join(dir, `${sig}.pid`);
    const w = start(['--timeout', '30', '--', ...tree(file)]);
    const pid = await pidIn(file);
    w.child.kill(sig);
    expect((await w.done).code).toBe(code);
    await until(() => !alive(pid), 'end of the grandchild');
  });

  // without a board: the parent check does not depend on one
  it.runIf(posix)('ends and kills the command tree when its parent process is gone', async () => {
    const file = join(dir, 'orphan.pid');
    const log = join(dir, 'orphan.log');
    const [exe, args] = argv(SCRIPT, '--timeout', '30', '--resume', 'start again', '--', ...tree(file));
    const parent = spawn(
      process.execPath,
      [
        '-e',
        `const out = require('node:fs').openSync(${JSON.stringify(log)}, 'w');
         require('node:child_process').spawn(${JSON.stringify(exe)}, ${JSON.stringify(args)}, { stdio: ['ignore', out, out] });
         setInterval(() => {}, 1000);`,
      ],
      { env: env({ AWM_URL: 'http://127.0.0.1:1', AWM_MCP_URL: 'http://127.0.0.1:1/mcp' }) },
    );
    const pid = await pidIn(file);
    parent.kill('SIGKILL');
    await until(() => readFileSync(log, 'utf8').includes('start again'), 'outcome');
    expect(readFileSync(log, 'utf8')).toMatch(/parent process gone after \d+ s\nstart again\n$/);
    await until(() => !alive(pid), 'end of the grandchild');
  });
});

describe('awm-wait --status-file', () => {
  it('exits 0 when the file appears', async () => {
    const file = join(dir, 'status');
    const w = start(['--timeout', '30', '--status-file', file, '--pid', String(process.pid)]);
    setTimeout(() => writeFileSync(file, 'ok'), 100);
    const r = await w.done;
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`status file ${file} exists`);
  });

  it('exits 4 when the pid is gone without the file, 0 when the file is there', async () => {
    const gone = spawn(process.execPath, ['-e', '']);
    await new Promise((resolve) => gone.on('close', resolve));
    const file = join(dir, 'status-gone');
    const args = ['--timeout', '30', '--status-file', file, '--pid', String(gone.pid)];
    expect((await run(args)).code).toBe(4);
    writeFileSync(file, '');
    expect((await run(args)).code).toBe(0);
  });

  it('exits 3 at the timeout', async () => {
    const r = await run(['--timeout', '0.3', '--status-file', join(dir, 'never'), '--resume', 'look again']);
    expect(r.code).toBe(3);
    expect(lines(r.stdout)).toEqual([expect.stringMatching(/^timed out after \d+ s$/), 'look again']);
  });
});

describe('awm-wait on the board', () => {
  it('--until-task polls through a failing board until the task has the status', async () => {
    tasks = {
      t1: [
        [503, { error: 'busy' }],
        [200, { status: 'in_progress' }],
        [200, { status: 'done' }],
      ],
    };
    const r = await run(['--timeout', '30', '--until-task', 't1', '--status', 'in_review,done']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('task t1 is done');
  });

  it('--question prints the answer', async () => {
    const q = (status, answer) => [200, { questions: [{ id: 'q1', status, answer }] }];
    tasks = { t1: [q('open', null), q('answered', 'use X')] };
    const r = await run(['--timeout', '30', '--question', 'q1', '--task', 't1', '--resume', 'go on']);
    expect(r.code).toBe(0);
    expect(lines(r.stdout)).toEqual(['answered: use X', 'go on']);
  });

  it('--question ends on a cancelled question', async () => {
    tasks = { t1: [[200, { questions: [{ id: 'q1', status: 'cancelled', answer: null }] }]] };
    const r = await run(['--timeout', '30', '--question', 'q1', '--task', 't1']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('cancelled: question q1');
  });

  it('exits 2 for an unknown task or question', async () => {
    tasks = { t1: [[200, { questions: [] }]] };
    expect((await run(['--timeout', '30', '--until-task', 'nope', '--status', 'done'])).code).toBe(2);
    expect((await run(['--timeout', '30', '--question', 'q1', '--task', 't1'])).code).toBe(2);
  });

  it('keeps polling an unreachable board until the timeout', async () => {
    const down = { AWM_URL: 'http://127.0.0.1:1', AWM_MCP_URL: 'http://127.0.0.1:1/mcp' };
    const r = await run(['--timeout', '0.3', '--until-task', 't1', '--status', 'done'], down);
    expect(r.code).toBe(3);
  });
});

describe('awm-wait park record and heartbeats', () => {
  const SECRET = 'S3cretValue';
  const node = (code, ...args) => ['--', process.execPath, '-e', code, ...args];
  const methods = () => calls.map((c) => c.method);
  const reset = () => {
    calls = [];
    control = {};
    parkStatus = 200;
  };
  const mapping = (session, harness, data) => {
    const sub = join(dir, 'sessions', `${session}.subagents`);
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, `${harness}.json`), JSON.stringify(data));
  };

  it('writes the record from the plugin state and removes it; the secret is nowhere', async () => {
    reset();
    mapping('sess-1', 'harness-1', { agentId: 'AG1', taskId: 'T1', subtaskId: 'S1', agentSecret: SECRET });
    const before = Date.now();
    const r = await run([
      '--agent',
      'AG1',
      '--timeout',
      '30',
      ...node('process.exit(0)', `AG1.${SECRET}`),
      '--token',
      SECRET,
    ]);
    expect(r.code, r.stderr).toBe(0);
    expect(methods()).toEqual(['PUT', 'DELETE']);
    const [put, del] = calls;
    expect(put.path).toBe('/api/agents/AG1/park');
    expect(del.path).toBe('/api/agents/AG1/park');
    expect(put.headers).toMatchObject({ 'x-awm-agent-id': 'AG1', 'x-awm-agent-secret': SECRET });
    expect(put.raw).not.toContain(SECRET);
    const body = JSON.parse(put.raw);
    expect(body).toMatchObject({
      taskId: 'T1',
      subtaskId: 'S1',
      kind: 'command',
      sessionId: 'sess-1',
      harnessAgentId: 'harness-1',
    });
    // the program's name only, never its arguments
    expect(body.target).toBe(basename(process.execPath));
    expect(body.resume).toContain('continue task T1, subtask S1');
    expect(body.deadline.endsWith('Z')).toBe(true);
    expect(Date.parse(body.deadline)).toBeGreaterThanOrEqual(before + 30000);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });

  it('takes a compound --agent: plain id in the URL, the secret redacted from the resume text', async () => {
    reset();
    const args = ['--agent', `AG2.${SECRET}`, '--task', 'T2', '--timeout', '0.3', '--resume', `call as AG2.${SECRET}`];
    const r = await run([...args, '--status-file', join(dir, 'never')]);
    expect(r.code).toBe(3);
    expect(methods()).toEqual(['PUT', 'DELETE']);
    expect(calls[0].path).toBe('/api/agents/AG2/park');
    expect(calls[0].headers['x-awm-agent-secret']).toBe(SECRET);
    expect(JSON.parse(calls[0].raw)).toMatchObject({ taskId: 'T2', kind: 'file', resume: 'call as AG2.***' });
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });

  it('blanks the API token in the record and the outcome', async () => {
    reset();
    const args = ['--agent', 'AG9', '--task', 'T9', '--timeout', '30', '--resume', 'call with tok-123'];
    const r = await run([...args, ...node('', 'x', '--token', 'tok-123')], { AWM_TOKEN: 'tok-123' });
    expect(r.code, r.stderr).toBe(0);
    expect(calls[0].raw).not.toContain('tok-123');
    expect(r.stdout + r.stderr).not.toContain('tok-123');
  });

  const LOOKALIKES = [
    'Authorization: Bearer fake-hdr',
    'Bearer fake-bare',
    '--token=fake-eq',
    '--api-key fake-space',
    'DB_PASSWORD=fake-env',
    'https://fake-user:fake-pass@host.invalid/',
  ];

  it('never sends the arguments of the command, or the directory of the status file', async () => {
    reset();
    const args = ['--agent', 'AG10', '--task', 'T10', '--timeout', '30'];
    const r = await run([...args, ...node('', ...LOOKALIKES)]);
    expect(r.code, r.stderr).toBe(0);
    expect(calls[0].raw + r.stdout + r.stderr).not.toContain('fake-');

    reset();
    const file = join(dir, 'status.done');
    writeFileSync(file, '');
    expect((await run([...args, '--status-file', file])).code).toBe(0);
    expect(JSON.parse(calls[0].raw).target).toBe('status.done');
    expect(calls[0].raw).not.toContain(dir);
  });

  it.each(['NAME_SECRET=fake-arg', 'NAME_SECRET=fake/arg', '/no/such dir/fake a b', '/no/such/fake=arg'])(
    'shows the word command, never the program %s',
    async (program) => {
      reset();
      const r = await run(['--agent', 'AG12', '--task', 'T12', '--timeout', '30', '--', program, 'fake-arg']);
      expect(r.code).toBe(127);
      expect(JSON.parse(calls[0].raw).target).toBe('command');
      expect(calls[0].raw + r.stdout + r.stderr).not.toContain('fake');
      expect(r.stdout).toContain('exit 127: command ENOENT');
    },
  );

  it('cuts a long program name', async () => {
    reset();
    await run(['--agent', 'AG13', '--task', 'T13', '--timeout', '30', '--', 'x'.repeat(60)]);
    expect(JSON.parse(calls[0].raw).target).toBe('x'.repeat(40));
  });

  it('masks secret-looking values in --label and --resume', async () => {
    reset();
    const text = LOOKALIKES.join(' ; ');
    const args = ['--agent', 'AG11', '--task', 'T11', '--timeout', '30', '--label', `run ${text}`, '--resume', text];
    const r = await run([...args, ...node('')]);
    expect(r.code, r.stderr).toBe(0);
    expect(calls[0].raw + r.stdout + r.stderr).not.toContain('fake-');
    expect(JSON.parse(calls[0].raw).target).toContain('run Authorization: ***');
  });

  it("keeps the mapping's subtask when --task is the key of the mapping's task", async () => {
    reset();
    mapping('sess-k', 'harness-k', { agentId: 'AGK', taskId: 'TK', subtaskId: 'SK' });
    tasks = { 'AWM-7': [[200, { id: 'TK' }]], 'AWM-8': [[200, { id: 'OTHER' }]] };
    const bodies = [];
    for (const key of ['AWM-7', 'AWM-8']) {
      calls = [];
      const r = await run(['--agent', 'AGK', '--task', key, '--timeout', '30', ...node('')]);
      expect(r.code, r.stderr).toBe(0);
      bodies.push(JSON.parse(calls[0].raw));
    }
    expect(bodies[0]).toMatchObject({ taskId: 'AWM-7', subtaskId: 'SK' });
    expect(bodies[0].resume).toContain('subtask SK');
    // the mapping's subtask never goes to another task
    expect(bodies[1].subtaskId).toBeUndefined();
  });

  it('makes no park record without a task or an agent', async () => {
    reset();
    expect((await run(['--agent', 'AG3', '--timeout', '30', ...node('')])).code).toBe(0);
    expect((await run(['--task', 'T1', '--timeout', '30', ...node('')])).code).toBe(0);
    expect(calls).toEqual([]);
  });

  it('sends heartbeats, and a stop request ends the wait with exit 5', async () => {
    reset();
    const file = join(dir, 'stop.pid');
    const w = start(['--agent', 'AG4', '--task', 'T1', '--timeout', '30', '--', ...tree(file)], {
      AWM_WAIT_HEARTBEAT_MS: '40',
    });
    const pid = await pidIn(file);
    await until(() => calls.filter((c) => c.path === '/api/agents/AG4/heartbeat').length > 1, 'heartbeats');
    control = { stopRequested: true, stopReason: 'enough' };
    const r = await w.done;
    expect(r.code).toBe(5);
    expect(r.stdout).toContain('stop requested: enough');
    expect(methods().at(-1)).toBe('DELETE');
    await until(() => !alive(pid), 'end of the grandchild');
  });

  it('goes on with one stderr line on a board without the park route', async () => {
    reset();
    parkStatus = 404;
    const r = await run(['--agent', 'AG5', '--task', 'T1', '--timeout', '30', ...node('process.exit(4)')]);
    expect(r.code).toBe(4);
    expect(lines(r.stderr)).toEqual([expect.stringMatching(/^awm-wait: no park record \(.*HTTP 404/)]);
    expect(methods()).toEqual(['PUT']);
  });

  it('goes on when no board answers', async () => {
    const down = { AWM_URL: 'http://127.0.0.1:1', AWM_MCP_URL: 'http://127.0.0.1:1/mcp' };
    const r = await run(['--agent', 'AG6', '--task', 'T1', '--timeout', '30', ...node('')], down);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('no park record');
  });

  it.runIf(posix)('refuses a second wait of the same agent while the first lives, then allows one', async () => {
    reset();
    const file = join(dir, 'one.pid');
    const w = start(['--agent', 'AG7', '--task', 'T1', '--timeout', '30', '--', ...tree(file)]);
    await pidIn(file);
    const second = await run(['--agent', 'AG7', '--task', 'T1', '--timeout', '30', ...node('')]);
    expect(second.code).toBe(2);
    expect(second.stderr).toContain('one wait per agent');
    w.child.kill('SIGTERM');
    expect((await w.done).code).toBe(143);
    expect(methods()).toEqual(['PUT', 'DELETE']);
    expect((await run(['--agent', 'AG7', '--timeout', '30', ...node('')])).code).toBe(0);
  });
});

describe('redactor', () => {
  const redact = redactor('');

  it.each([
    'Authorization: ApiKey PLACEHOLDER1 PLACEHOLDER2',
    '-H "authorization: Digest a=PLACEHOLDER1, b=PLACEHOLDER2"',
    '{"Authorization": "Custom PLACEHOLDER1"}',
    'password=PLACEHOLDER1&PLACEHOLDER2',
    'token="PLACEHOLDER1 PLACEHOLDER2"',
    'NAME_SECRET=a"PLACEHOLDER1',
    'secret: PLACEHOLDER1',
    '{"api_key": "PLACEHOLDER1"}',
    'note: token=PLACEHOLDER1',
    '--token -PLACEHOLDER1',
    '--auth-token PLACEHOLDER1',
    'https://user:PLACEHOLDER1@host/x',
    'password="PLACEHOLDER1\nPLACEHOLDER2"',
    "token='PLACEHOLDER1 PLACEHOLDER2",
    '-----BEGIN PRIVATE KEY-----\nPLACEHOLDER1\n-----END PRIVATE KEY-----',
    'key: -----BEGIN RSA PRIVATE KEY-----\nPLACEHOLDER1',
    'password=a"PLACEHOLDER1 PLACEHOLDER2',
    'secret: "a: PLACEHOLDER1 PLACEHOLDER2"',
    'key: --token PLACEHOLDER1',
    'auth: password: PLACEHOLDER1',
    '--token password: PLACEHOLDER1',
    'auth: {"password": "PLACEHOLDER1 PLACEHOLDER2"}',
    'Authorization: Digest username="PLACEHOLDER1", response="PLACEHOLDER2"',
    'Authorization: OAuth oauth_nonce="PLACEHOLDER1", realm="PLACEHOLDER2"',
    '{"Authorization": "Digest username=\\"PLACEHOLDER1\\", response=\\"PLACEHOLDER2\\""}',
  ])('leaves nothing of the value in %s', (text) => {
    expect(redact(text)).not.toContain('PLACEHOLDER');
  });

  // every name form with every separator it accepts
  const assigned = ['=', ':', ' = ', ' : ', ' =', '= ', ': ', ':=', ' := ', ' => ', '=='];
  const FORMS = [
    [
      ['--password', '--api-key', '"--token"'],
      [' ', ...assigned],
    ],
    [['password', 'NAME_SECRET', '"api_key"', "'token'", '\\"token\\"'], assigned],
    [['Authorization', '"Authorization"', "'authorization'", '\\"Authorization\\"'], assigned],
    [
      ['Bearer', 'bearer'],
      [' ', ...assigned],
    ],
    [['auth: password', 'password: token', 'auth : secret', '--token password', 'Bearer password'], assigned],
    [
      ['--token Bearer', 'token: Bearer', 'password: --token', 'bearer --token', 'key: --secret'],
      [' ', ...assigned],
    ],
  ];
  const VALUES = ['PLACEHOLDER1', '"PLACEHOLDER1 PLACEHOLDER2"', "'PLACEHOLDER1 PLACEHOLDER2'"];

  it('leaves nothing of the value after any name and separator', () => {
    const texts = FORMS.flatMap(([names, seps]) =>
      names.flatMap((n) => seps.flatMap((sep) => VALUES.map((v) => `run ${n}${sep}${v}`))),
    );
    expect(texts.filter((t) => redact(t).includes('PLACEHOLDER'))).toEqual([]);
  });

  it('keeps what follows a quoted Authorization value', () => {
    expect(redact('{"Authorization": "Custom PLACEHOLDER1", "page": 2}')).toContain('"page": 2');
  });

  it('stays fast on very long input', () => {
    const start = Date.now();
    const units = [
      'a',
      'key',
      '-',
      'a.',
      ' ',
      '://',
      '"',
      "'",
      '\\"',
      'key: ',
      '{',
      '--key ',
      'authorization: "',
      '--key = ',
      'key = ',
      'bearer ',
      '=',
      ':',
      '\\',
    ];
    for (const unit of [...units, '-----BEGIN ', '-----BEGIN A-----\n']) {
      redact(unit.repeat(200000));
      redact(`authorization --key ${unit.repeat(200000)}`);
    }
    expect(Date.now() - start).toBeLessThan(2000);
  });
});
