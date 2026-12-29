// Runs plugin/scripts/awm-doc.mjs as a child process against an in-process fake AWM server.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { api } from '../hooks/scripts/lib.mjs';
import { argv } from './helpers/command.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(PLUGIN, 'scripts', 'awm-doc.mjs');

let server;
let fakeUrl;
let routes; // { 'POST /api/tasks/t1/documents': (body) => [status, json] | 'hang' }
let requests;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const handler = routes[`${req.method} ${req.url}`];
      if (handler === 'hang') return; // never answers (timeout test)
      const [status, json] = handler ? handler(body) : [404, { error: 'Task not found: nope' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(json === undefined ? '' : JSON.stringify(json));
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

let dir;
beforeEach(() => {
  routes = {};
  requests = [];
  dir = mkdtempSync(join(tmpdir(), 'awm-doc-test-'));
  return () => rmSync(dir, { recursive: true, force: true });
});

function runDoc(args, { url = fakeUrl, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(...argv(SCRIPT, ...args), {
      env: { ...process.env, AWM_URL: url, AWM_HOME: dir, AWM_TOKEN: '', AWM_AGENT_ID: '', ...env },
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

const file = (name, content) => {
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
};

const meta = (over = {}) => ({
  id: 'd1',
  taskId: 't1',
  subtaskId: null,
  name: 'spec.md',
  size: 6,
  version: 1,
  agentId: 'a1',
  agentName: 'x',
  createdAt: '2026-10-08T10:00:00.000Z',
  updatedAt: '2026-10-08T10:00:00.000Z',
  unchanged: false,
  ...over,
});

describe('awm-doc.mjs', () => {
  it('uploads a file as a document named after it, with the agent header, and prints one JSON line', async () => {
    routes['POST /api/tasks/t1/documents'] = (body) => [201, meta({ name: body.name })];
    const p = file('spec.md', '# Spec ł\n');
    const r = await runDoc(['--agent', 'a1', '--task', 't1', '--file', p]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(r.stdout)).toEqual({ documentId: 'd1', name: 'spec.md', version: 1, unchanged: false });
    expect(requests).toHaveLength(1);
    expect(requests[0].headers['x-awm-agent-id']).toBe('a1');
    expect(requests[0].body).toEqual({ name: 'spec.md', content: '# Spec ł\n' });
  });

  it('--name, --subtask, the --flag=value form, the AWM_AGENT_ID fallback and a dropped UTF-8 BOM', async () => {
    routes['POST /api/tasks/t1/documents'] = () => [200, meta({ name: 'plan.md', version: 2, unchanged: true })];
    const p = file('draft.md', '\uFEFF# Plan');
    const r = await runDoc(['--task=t1', '--file', p, '--name', 'plan.md', '--subtask', 's1'], {
      env: { AWM_AGENT_ID: 'a9' },
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ documentId: 'd1', name: 'plan.md', version: 2, unchanged: true });
    expect(requests[0].body).toEqual({ name: 'plan.md', content: '# Plan', subtaskId: 's1' });
    expect(requests[0].headers['x-awm-agent-id']).toBe('a9');
  });

  it('--as note posts the file to /notes and prints the entry id', async () => {
    routes['POST /api/tasks/t1/notes'] = (body) => [
      200,
      {
        id: 't1',
        noteEntries: [
          { id: 'e0', body: 'older' },
          { id: 'e1', body: body.text },
        ],
      },
    ];
    const p = file('note.md', 'Progress: done step 2');
    const r = await runDoc(['--agent', 'a1', '--task', 't1', '--file', p, '--as', 'note']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ entryId: 'e1' });
    expect(requests[0]).toMatchObject({
      method: 'POST',
      url: '/api/tasks/t1/notes',
      body: { text: 'Progress: done step 2' },
    });
  });

  it('exit 1 without any request: no agent / task, missing, binary, empty or oversized file, bad --as, unknown flag', async () => {
    const ok = file('ok.md', 'x');
    const cases = [
      [['--task', 't1', '--file', ok], /--agent \(or AWM_AGENT_ID\) is required/],
      [['--agent', 'a1', '--file', ok], /--task is required/],
      [['--agent', 'a1', '--task', 't1'], /--file is required/],
      [['--agent', 'a1', '--task', 't1', '--file', join(dir, 'missing.md')], /cannot read/],
      [['--agent', 'a1', '--task', 't1', '--file', file('bin.md', Buffer.from([0x23, 0x00, 0x41]))], /NUL byte/],
      [
        ['--agent', 'a1', '--task', 't1', '--file', file('le.md', Buffer.from([0xff, 0xfe, 0x23, 0x00, 0x41, 0x00]))],
        /UTF-16 file: save it as UTF-8/,
      ],
      [
        ['--agent', 'a1', '--task', 't1', '--file', file('be.md', Buffer.from([0xfe, 0xff, 0x00, 0x23, 0x00, 0x41]))],
        /UTF-16 file: save it as UTF-8/,
      ],
      [['--agent', 'a1', '--task', 't1', '--file', file('empty.md', ' \n')], /is empty/],
      [['--agent', 'a1', '--task', 't1', '--file', file('big.md', 'x'.repeat(262_145))], /at most 262144/],
      [
        ['--agent', 'a1', '--task', 't1', '--file', file('long.md', 'x'.repeat(20_001)), '--as', 'note'],
        /at most 20000/,
      ],
      [['--agent', 'a1', '--task', 't1', '--file', ok, '--as', 'doc'], /--as accepts only "note"/],
      [['--agent', 'a1', '--task', 't1', '--file', ok, '--force'], /unknown argument --force/],
    ];
    for (const [args, message] of cases) {
      const r = await runDoc(args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.stderr).toMatch(message);
      expect(r.stderr).toContain('usage: node awm-doc.mjs');
      expect(r.stdout).toBe('');
    }
    expect(requests).toEqual([]);
  });

  it('exit 2 with the server error on HTTP errors and when the server is unreachable', async () => {
    const p = file('spec.md', 'x');
    const r = await runDoc(['--agent', 'a1', '--task', 'nope', '--file', p]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('HTTP 404: Task not found: nope');
    const down = await runDoc(['--agent', 'a1', '--task', 't1', '--file', p], { url: 'http://127.0.0.1:1' });
    expect(down.code).toBe(2);
    expect(down.stderr).toContain('AWM at http://127.0.0.1:1');
  });

  it('--awm-url wins over AWM_URL (a trailing /mcp is stripped); the API token is sent as Bearer', async () => {
    routes['POST /api/tasks/t1/documents'] = () => [201, meta()];
    const p = file('spec.md', 'x');
    const r = await runDoc(['--agent', 'a1', '--task', 't1', '--file', p, '--awm-url', `${fakeUrl}/mcp`], {
      url: 'http://127.0.0.1:1',
      env: { AWM_TOKEN: 'doc-token-0123456789' },
    });
    expect(r.code).toBe(0);
    expect(requests[0].headers.authorization).toBe('Bearer doc-token-0123456789');
  });

  it('is not a hook: hooks.json never references the plugin scripts/ directory', () => {
    const hooks = readFileSync(join(PLUGIN, 'hooks', 'hooks.json'), 'utf8');
    expect(hooks).not.toContain('awm-doc');
    expect(hooks).not.toMatch(/\}\/scripts\//);
  });
});

describe('api timeoutMs', () => {
  it('aborts after timeoutMs (hooks keep the 3 s default)', async () => {
    routes['GET /api/slow'] = 'hang';
    const prev = process.env.AWM_URL;
    process.env.AWM_URL = fakeUrl;
    try {
      const started = Date.now();
      await expect(api('/api/slow', { timeoutMs: 100 })).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      if (prev === undefined) delete process.env.AWM_URL;
      else process.env.AWM_URL = prev;
    }
  });
});
