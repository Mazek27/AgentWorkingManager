// Runs plugin/scripts/awm-gate.mjs as a child process against an in-process fake AWM server and a temp git repo.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { argv } from './helpers/command.mjs';
import { HAS_GIT, makeRepo } from './helpers/git-repo.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'awm-gate.mjs');

let server;
let fakeUrl;
let routes;
let requests;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const path = req.url.split('?')[0];
      const handler = routes[`${req.method} ${path}`];
      const [status, json] = handler ? handler(body) : [404, { error: 'not found' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(
  () =>
    new Promise((r) => {
      server.closeAllConnections();
      server.close(r);
    }),
);

const GATES = {
  enabled: true,
  mode: 'warn',
  steps: ['push'],
  baseBranch: 'main',
  maxLines: null,
  maxFiles: null,
  ignorePaths: [],
  protectedPaths: [],
  requireTestChange: false,
  testPathPatterns: [],
  buildCommand: null,
  testCommand: null,
  commandTimeoutSec: 60,
};

let tmp;
let repo;
let home;
let sha;
beforeEach(() => {
  routes = {};
  requests = [];
  home = mkdtempSync(join(tmpdir(), 'awm-gate-home-'));
  const r = makeRepo();
  tmp = r.base;
  repo = r.repo;
  r.write('a.txt', 'base\n');
  r.commit('2026-01-01T00:00:00Z', 'base');
  r.run('branch', '-M', 'main');
  r.run('checkout', '-q', '-b', 'feat');
  r.write('b.txt', '1\n2\n3\n');
  sha = r.commit('2026-01-02T00:00:00Z', 'work');
  return () => {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  };
});

function serve(gates) {
  routes['GET /api/tasks/t1'] = () => [200, { id: 't1', projectId: 'p1', subtasks: [] }];
  routes['GET /api/projects/p1'] = () => [
    200,
    { id: 'p1', name: 'Proj', ...(gates ? { gates: { ...GATES, ...gates } } : {}) },
  ];
  routes['POST /api/tasks/t1/gate-check'] = () => [200, { ok: true }];
}

function runGate(args, { url = fakeUrl } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(...argv(SCRIPT, ...args), {
      env: { ...process.env, AWM_URL: url, AWM_HOME: home, AWM_TOKEN: '', AWM_AGENT_ID: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const posts = () => requests.filter((r) => r.method === 'POST');
const lastJson = (stdout) => JSON.parse(stdout.trim().split('\n').pop());

describe.skipIf(!HAS_GIT)('awm-gate.mjs', () => {
  it('prints "gates off" and posts nothing when gates are off or missing', async () => {
    serve({ enabled: false });
    let r = await runGate(['--task', 't1', '--cwd', repo]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('gates off for project Proj');
    serve(null);
    r = await runGate(['--task', 't1', '--cwd', repo]);
    expect(r.code).toBe(0);
    expect(posts()).toHaveLength(0);
  });

  it('exits 3 on a failed size gate and records the results', async () => {
    serve({ maxLines: 1 });
    const r = await runGate(['--task', 't1', '--agent', 'ag1', '--step', 'push', '--cwd', repo]);
    expect(r.code).toBe(3);
    expect(r.stdout).toContain('FAIL size');
    expect(lastJson(r.stdout)).toMatchObject({ ok: false, sha, base: 'main', recorded: true });
    expect(posts()).toHaveLength(1);
    expect(posts()[0].headers['x-awm-agent-id']).toBe('ag1');
    expect(posts()[0].body).toMatchObject({ step: 'push', sha, base: 'main', dirty: false, mode: 'warn' });
    expect(posts()[0].body.results[0]).toMatchObject({ gate: 'size', status: 'fail' });
    expect(posts()[0].body.outputs).toBeUndefined();
    expect(posts()[0].body.commands).toEqual({ build: null, test: null });
  });

  it('a failed build puts its output tail in outputs and skips the tests', async () => {
    serve({
      buildCommand: 'node -e "console.log(\'boom-output\');process.exit(1)"',
      testCommand: 'node -e "process.exit(0)"',
    });
    const r = await runGate(['--task', 't1', '--cwd', repo]);
    expect(r.code).toBe(3);
    const body = posts()[0].body;
    expect(body.step).toBe('manual');
    expect(body.results.map((x) => [x.gate, x.status])).toEqual([
      ['build', 'fail'],
      ['test', 'skip'],
    ]);
    expect(body.results[1].detail).toBe('build failed');
    expect(body.outputs.build).toContain('boom-output');
    expect(r.stdout).toContain('boom-output');
  });

  it('passing build and test exit 0', async () => {
    serve({ buildCommand: 'node -e "process.exit(0)"', testCommand: 'node -e "process.exit(0)"' });
    const r = await runGate(['--task', 't1', '--cwd', repo]);
    expect(r.code).toBe(0);
    expect(posts()[0].body.results.map((x) => x.status)).toEqual(['pass', 'pass']);
    // the commands the check ran with, so a later command change makes it stale
    expect(posts()[0].body.commands).toEqual({ build: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' });
    expect(lastJson(r.stdout).ok).toBe(true);
  });

  it('gateCommands:false in .claude/awm.json skips the commands', async () => {
    mkdirSync(join(repo, '.claude'));
    writeFileSync(join(repo, '.claude', 'awm.json'), JSON.stringify({ gateCommands: false }));
    serve({ buildCommand: 'node -e "process.exit(1)"', testCommand: 'node -e "process.exit(1)"' });
    const r = await runGate(['--task', 't1', '--cwd', repo]);
    expect(r.code).toBe(0);
    expect(posts()[0].body.results).toEqual([
      { gate: 'build', status: 'skip', detail: 'disabled in .claude/awm.json' },
      { gate: 'test', status: 'skip', detail: 'disabled in .claude/awm.json' },
    ]);
  });

  it('--no-record posts nothing', async () => {
    serve({ maxLines: 1 });
    const r = await runGate(['--task', 't1', '--cwd', repo, '--no-record']);
    expect(r.code).toBe(3);
    expect(lastJson(r.stdout).recorded).toBe(false);
    expect(posts()).toHaveLength(0);
  });

  it('exits 2 when the base branch is not found', async () => {
    serve({ baseBranch: 'nope' });
    const r = await runGate(['--task', 't1', '--cwd', repo]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('not found');
  });

  it('exits 2 when the server is down and 1 on bad usage', async () => {
    let r = await runGate(['--task', 't1', '--cwd', repo], { url: 'http://127.0.0.1:1' });
    expect(r.code).toBe(2);
    r = await runGate(['--cwd', repo]);
    expect(r.code).toBe(1);
    r = await runGate(['--task', 't1', '--step', 'x', '--cwd', repo]);
    expect(r.code).toBe(1);
  });
});
