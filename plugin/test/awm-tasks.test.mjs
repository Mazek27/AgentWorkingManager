// Runs plugin/scripts/awm-tasks.mjs as a child process against an in-process fake AWM server.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { argv } from './helpers/command.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'awm-tasks.mjs');
const STATUSES = ['todo', 'in_progress', 'blocked', 'in_review', 'done'];

const milestones = Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, name: `Milestone ${i} ${'x'.repeat(70)}` }));
const tasks = Array.from({ length: 1000 }, (_, i) => ({
  id: `t${i}`,
  key: `ABCDEF-${i}`,
  title: `Task ${i}\n${'long title '.repeat(20)}`,
  status: STATUSES[i % 5],
  priority: `p${i % 4}`,
  milestoneId: `m${i % 40}`,
  assignedAgent: i % 2 ? { id: `a${i % 30}`, name: `claude-code-${'y'.repeat(40)}-${i % 30}` } : null,
}));

let server;
let url;
let requests;
let projects;
let home;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    const path = req.url.split('?')[0];
    const body = {
      '/api/projects': projects,
      '/api/projects/p1/milestones': milestones,
      '/api/projects/p1/tasks': tasks,
    }[path];
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body || { error: 'nope' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});

afterAll(
  () =>
    new Promise((r) => {
      server.closeAllConnections();
      server.close(r);
    }),
);

beforeEach(() => {
  requests = [];
  home = mkdtempSync(join(tmpdir(), 'awm-tasks-test-'));
  projects = [{ id: 'p1', name: 'Big', rootPath: home }];
  return () => rmSync(home, { recursive: true, force: true });
});

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(...argv(SCRIPT, ...args), {
      cwd: home,
      env: { ...process.env, AWM_URL: url, AWM_HOME: home, AWM_TOKEN: 'tok', AWM_AGENT_ID: '' },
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

describe('awm-tasks.mjs', () => {
  it('counts by default, under 2000 characters, for the project of the cwd', async () => {
    const r = await run(['--agent', 'a1']);
    expect(r.code).toBe(0);
    expect(r.stdout.length).toBeLessThan(2000);
    expect(r.stdout).toContain('total: 1000');
    expect(r.stdout).toContain('status: todo 200, in_progress 200');
    expect(r.stdout).toMatch(/milestone: Milestone 0 x+… 25, .*\+32 more \(800 tasks\)/);
    expect(r.stdout).toContain('assignee: none 500');
    expect(requests.at(-1).url).toBe('/api/projects/p1/tasks?view=card');
    expect(requests.at(-1).headers.authorization).toBe('Bearer tok');
    expect(requests.at(-1).headers['x-awm-agent-id']).toBe('a1');
  });

  it('a filter lists rows: server params, assignee client-side, default limit under 2000 characters', async () => {
    const r = await run(['--project', 'big', '--status', 'todo,done', '--q', 'a b', '--archived']);
    expect(r.code).toBe(0);
    expect(requests.at(-1).url).toBe('/api/projects/p1/tasks?view=card&includeArchived=true&status=todo%2Cdone&q=a+b');
    expect(r.stdout).toContain('shown 20 of 1000');
    expect(r.stdout.length).toBeLessThan(2000);

    const mine = await run(['--assignee', 'none', '--milestone', milestones[3].name, '--limit', '2']);
    expect(requests.at(-1).url).toBe('/api/projects/p1/tasks?view=card&milestone=m3');
    expect(mine.stdout).toContain('shown 2 of 500');
    expect(mine.stdout).toContain('ABCDEF-0 | todo | p0 | - | Task 0 long title');
  });

  it('exit 1 for bad usage or an unknown name, 2 for a server error', async () => {
    for (const args of [['--nope'], ['--limit', '0'], ['--project', 'other'], ['--milestone', 'other']]) {
      expect((await run(args)).code).toBe(1);
    }
    projects = [{ id: 'gone', name: 'Gone', rootPath: home }];
    expect((await run([])).code).toBe(2);
  });
});
