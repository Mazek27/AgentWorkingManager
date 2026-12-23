// plugin/scripts/awm-wait.mjs as a child process: its four forms, the exit codes, the kill of the command tree. The
// board is a local fake.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'awm-wait.mjs');
const posix = process.platform !== 'win32';

let dir;
let server;
let board;
let tasks = {};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'awm-wait-'));
  server = createServer((req, res) => {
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
  const child = spawn(process.execPath, [SCRIPT, ...args], { env: env(extra) });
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
    const args = [SCRIPT, '--timeout', '30', '--resume', 'start again', '--', ...tree(file)];
    const parent = spawn(
      process.execPath,
      [
        '-e',
        `const out = require('node:fs').openSync(${JSON.stringify(log)}, 'w');
         require('node:child_process').spawn(process.execPath, ${JSON.stringify(args)}, { stdio: ['ignore', out, out] });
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
