// The Node side of every comparison was recorded from the Node originals into test/golden (helpers/golden.mjs) and is
// not re-recorded to make the client pass.
// The Rust client's awm-wait answers like plugin/scripts/awm-wait.mjs: the same requests, bytes and exit codes, and one
// side respects the other's one-wait-per-agent marker. What awm-wait.test.mjs does not reach. Needs AWM_CLIENT_BIN;
// skipped without.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { golden } from './helpers/golden.mjs';

const BIN = process.env.AWM_CLIENT_BIN ? resolve(process.env.AWM_CLIENT_BIN) : '';
const posix = process.platform !== 'win32';

describe.skipIf(!BIN)('awm-wait as the Node original', () => {
  let dir;
  let server;
  let board;
  let calls = [];
  let answer = () => ({});

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'awm-client-wait-'));
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const { host, connection, 'user-agent': ua, 'content-length': length, ...headers } = req.headers;
        const sent = { ...headers };
        // added by the HTTP library, not by the script
        for (const name of ['accept-encoding', 'accept-language', 'sec-fetch-mode']) delete sent[name];
        calls.push({ method: req.method, path: req.url, headers: sent, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(answer(req)));
      });
    });
    await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
    board = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise((closed) => server.close(closed));
    rmSync(dir, { recursive: true, force: true });
  });

  function start(args, extra = {}) {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AWM_')));
    const env = { ...clean, AWM_URL: board, AWM_MCP_URL: `${board}/mcp`, AWM_HOME: dir, AWM_WAIT_POLL_MS: '30' };
    const child = spawn(BIN, ['awm-wait', ...args], { env: { ...env, ...extra } });
    const out = { stdout: '', stderr: '' };
    child.stdout.on('data', (d) => (out.stdout += d));
    child.stderr.on('data', (d) => (out.stderr += d));
    const done = new Promise((closed) => child.on('close', (code) => closed({ code, ...out })));
    return { child, done };
  }

  /** Both sides one after the other, each with a fresh fake board: what they printed and sent, times blanked. */
  async function both(args, { env, board: fake = () => () => ({}) } = {}) {
    const run = async () => {
      calls = [];
      answer = fake();
      const r = await start(args, env).done;
      return {
        ...r,
        stdout: r.stdout.replace(/after \d+ s/g, 'after N s'),
        calls: calls.map((c) => ({ ...c, body: c.body.replace(/"deadline":"[\d:.TZ-]+"/, '"deadline":"D"') })),
      };
    };
    const vars = { '<tmp>': dir, '<url>': board, '<node>': process.execPath };
    const node = await golden(vars);
    const rust = await run();
    expect(rust).toEqual(node);
    return rust;
  }

  const mapping = () => {
    const sub = join(dir, 'sessions', 's1.subagents');
    mkdirSync(sub, { recursive: true });
    const data = { agentId: 'AG', taskId: 'TK', subtaskId: 'SK', agentSecret: 'S3cret' };
    writeFileSync(join(sub, 'h1.json'), JSON.stringify(data));
  };

  it('the usage errors', async () => {
    const t = ['--timeout', '5'];
    const rows = [
      [],
      ['--nope'],
      ['--timeout'],
      [...t, 'x', '--', 'true'],
      t,
      [...t, '--question', 'q', '--', 'true'],
      [...t, '--'],
      ['--', 'true'],
      ['--timeout', '0', '--', 'true'],
      ['--timeout', '2147484', '--', 'true'],
      ['--timeout', 'soon', '--', 'true'],
      [...t, '--pid', '1', '--', 'true'],
      [...t, '--status-file', 'f', '--pid', '1.5'],
      [...t, '--status-file', 'f', '--pid', '-1'],
      [...t, '--until-task', 't'],
      [...t, '--status', 'done', '--', 'true'],
      [...t, '--until-task', 't', '--status', ' done ,finished'],
      [...t, '--question', 'q'],
    ];
    for (const args of rows) expect((await both(args)).code, args.join(' ')).toBe(2);
  });

  it('a command: the park record, the resume text and the end of the record', async () => {
    mapping();
    const args = ['--agent', 'AG', '--timeout', '30', '--', process.execPath, '-e', 'process.stdout.write("S3cret")'];
    const r = await both(args);
    expect(r.calls.map((c) => c.method)).toEqual(['PUT', 'DELETE']);
  });

  it('a task named by its key, a label and a resume text', async () => {
    mapping();
    const args = ['--agent', 'AG.S3cret', '--task', 'AWM-7', '--timeout', '30', '--label', 'token=x  y'];
    const r = await both([...args, '--resume', 'use AG.S3cret', '--', process.execPath, '-e', ''], {
      board: () => () => ({ id: 'TK' }),
    });
    expect(r.calls.map((c) => c.method)).toEqual(['GET', 'PUT', 'DELETE']);
  });

  it('a heartbeat that asks to stop', async () => {
    mapping();
    const args = ['--agent', 'AG', '--timeout', '30', '--status-file', join(dir, 'never')];
    const r = await both(args, {
      env: { AWM_WAIT_HEARTBEAT_MS: '300' },
      board: () => (req) =>
        req.url.endsWith('/heartbeat') ? { stopRequested: true, stopReason: 'enough of S3cret' } : {},
    });
    expect(r.code).toBe(5);
    expect(r.calls.map((c) => c.method)).toEqual(['PUT', 'POST', 'DELETE']);
  });

  it('a question, polled until it is answered, with the task of the mapping', async () => {
    mapping();
    const r = await both(['--agent', 'AG', '--timeout', '30', '--question', 'q1'], {
      board: () => {
        let looks = 0;
        return (req) => {
          if (req.method !== 'GET') return {};
          const status = ++looks > 2 ? 'answered' : 'open';
          return { questions: [{ id: 'q1', status, answer: null }] };
        };
      },
    });
    expect(r.stdout).toBe('answered: null\n');
  });

  it('a task status', async () => {
    const args = ['--timeout', '30', '--until-task', 'a/b ł', '--status', 'todo, done'];
    const r = await both(args, { board: () => () => ({ status: 'done' }) });
    expect(r.code).toBe(0);
  });

  it('commands that cannot start', async () => {
    const plain = join(dir, 'not-executable');
    writeFileSync(plain, 'x', { mode: 0o600 });
    // not ENOTDIR: there Node throws from spawn and ends with a stack trace
    for (const program of [plain, join(dir, 'missing')]) {
      expect((await both(['--timeout', '30', '--resume', 'r', '--', program])).code).toBe(127);
    }
  });

  it.runIf(posix).each(['HUP', 'KILL', 'USR1', 'USR2', 'SEGV'])('a command ended by SIG%s', async (name) => {
    const r = await both(['--timeout', '30', '--', 'sh', '-c', `kill -s ${name} $$`]);
    expect(r.stdout).toContain(`(SIG${name})`);
  });

  it.runIf(posix)('one wait per agent: the marker of the first refuses a second', async () => {
    calls = [];
    answer = () => ({});
    const marker = join(dir, 'sessions', 'M1.wait');
    const args = ['--agent', 'M1', '--timeout', '30', '--status-file', join(dir, 'never')];
    const held = start(args);
    for (let i = 0; i < 500 && !existsSync(marker); i++) await new Promise((next) => setTimeout(next, 10));
    expect(readFileSync(marker, 'utf8')).toBe(String(held.child.pid));
    const refused = await start(args).done;
    expect(refused).toEqual({
      code: 2,
      stdout: '',
      stderr: `awm-wait: this agent already waits (pid ${held.child.pid}); one wait per agent\n`,
    });
    held.child.kill('SIGTERM');
    expect((await held.done).code).toBe(143);
    expect(existsSync(marker)).toBe(false);
  });
});
