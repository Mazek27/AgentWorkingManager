// Path reservations on the plugin side: the ported matcher (cases mirror packages/shared/src/pathPatterns.test.ts),
// the session-start section and the path-guard hook (child processes against a tiny fake AWM server).
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { normalizePathPattern, pathMatchesPattern } from '../hooks/scripts/lib/path-patterns.mjs';
import { findConflict, reservationsLine } from '../hooks/scripts/lib/path-reservations.mjs';
import { argv } from './helpers/command.mjs';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'scripts');

describe('path patterns (port of shared)', () => {
  it.each([
    ['./src/a.ts', 'src/a.ts'],
    ['.\\src\\a.ts', 'src/a.ts'],
    ['src//web/', 'src/web'],
    ['./', ''],
  ])('normalize %s -> %s', (raw, want) => {
    expect(normalizePathPattern(raw)).toBe(want);
  });

  it.each([
    ['src/a.ts', 'src/a.ts', true],
    ['src/web/a.ts', 'src/web', true],
    ['src\\web\\a.ts', 'src/web', true],
    ['src/webx/a.ts', 'src/web', false],
    ['src', 'src/web', false],
    ['src/a.ts', 'src/*.ts', true],
    ['src/web/a.ts', 'src/*.ts', false],
    ['src/a.ts', 'src/?.ts', true],
    ['src/ab.ts', 'src/?.ts', false],
    ['src/a.ts', 'src/**/*.ts', true],
    ['src/web/deep/a.ts', 'src/**/*.ts', true],
    ['src/web/a.tsx', 'src/**/*.ts', false],
    ['src/web/a.tsx', 'src/**', true],
    ['README.md', '**/*.md', true],
    ['src/web/a.ts', 'src/*', false],
    ['src/web', 'src/*', true],
    ['a+b/(x).ts', 'a+b/(x).ts', true],
    ['aab/x.ts', 'a+b/*.ts', false],
  ])('%s under %s -> %s', (path, pattern, want) => {
    expect(pathMatchesPattern(path, pattern)).toBe(want);
  });
});

describe('reservation helpers', () => {
  const r = (taskId, taskKey, pattern) => ({ taskId, taskKey, pattern });
  it('reservationsLine excludes the own task, groups per task and caps', () => {
    const list = [r('t1', 'AWM-1', 'a/**'), r('t2', 'AWM-2', 'b'), r('t2', 'AWM-2', 'c')];
    expect(reservationsLine(list, 't1')).toBe(
      'Reserved paths of other open tasks (advisory; coordinate before editing them): AWM-2 b, c',
    );
    expect(reservationsLine(list, 't1', 1)).toContain('AWM-2 b (+1 more)');
    expect(reservationsLine([r('t1', 'AWM-1', 'a')], 't1')).toBe('');
    expect(reservationsLine([], '')).toBe('');
  });
  it('findConflict ignores the own task', () => {
    const list = [r('t1', 'AWM-1', 'a/**'), r('t2', 'AWM-2', 'b')];
    expect(findConflict('a/x.ts', list, 't1')).toBeNull();
    expect(findConflict('a/x.ts', list, 't9')).toMatchObject({ taskKey: 'AWM-1' });
    expect(findConflict('b/y', list, 't1')).toMatchObject({ taskKey: 'AWM-2' });
  });
});

let server;
let fakeUrl;
let routes;
let requests;
let awmHome;
let repo;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(req.url);
    const h = routes[`${req.method} ${req.url}`];
    const [status, json] = h ? h() : [404, { error: 'not found' }];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(json));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

beforeEach(() => {
  routes = {};
  requests = [];
  awmHome = mkdtempSync(join(tmpdir(), 'awm-pathguard-'));
  repo = mkdtempSync(join(tmpdir(), 'awm-pathrepo-'));
  return () => {
    rmSync(awmHome, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  };
});

function run(name, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(...argv(join(SCRIPTS, name)), {
      env: {
        ...process.env,
        AWM_URL: fakeUrl,
        AWM_HOME: awmHome,
        AWM_TOKEN: '',
        AWM_DEBUG: '',
        AWM_DEDUPE_MS: '0',
        CLAUDE_CONFIG_DIR: join(awmHome, 'claude'),
        CLAUDE_PLUGIN_ROOT: '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, json: stdout.trim() ? JSON.parse(stdout) : null }));
    child.stdin.end(JSON.stringify(payload));
  });
}

function writeState(sid, state) {
  mkdirSync(join(awmHome, 'sessions'), { recursive: true });
  writeFileSync(join(awmHome, 'sessions', `${sid}.json`), JSON.stringify(state));
}

const RES = [
  { id: 'r1', taskId: 't1', taskKey: 'AWM-1', projectId: 'p1', agentId: 'a', pattern: 'web/**', createdAt: 'x' },
  { id: 'r2', taskId: 't2', taskKey: 'AWM-2', projectId: 'p1', agentId: 'b', pattern: 'docs', createdAt: 'x' },
];

describe('path-guard', () => {
  const edit = (file, extra = {}) => ({
    session_id: 's1',
    cwd: repo,
    hook_event_name: 'PostToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: file },
    ...extra,
  });

  it('warns on stderr (exit 0) when the file is reserved by another task', async () => {
    routes['GET /api/projects/p1/paths'] = () => [200, RES];
    writeState('s1', { projectId: 'p1', taskId: 't2' });
    const out = await run('path-guard.mjs', edit(join(repo, 'web', 'a.tsx')));
    expect(out.code).toBe(0);
    expect(out.stderr).toContain('web/a.tsx is reserved by AWM-1 (web/**); coordinate before editing.');
    expect(out.json.hookSpecificOutput.additionalContext).toContain('AWM-1');
  });

  it('is silent for the own task, unreserved files, outside paths and when the endpoint is missing', async () => {
    routes['GET /api/projects/p1/paths'] = () => [200, RES];
    writeState('s1', { projectId: 'p1', taskId: 't1' });
    expect((await run('path-guard.mjs', edit(join(repo, 'web', 'a.tsx')))).stderr).toBe('');
    expect((await run('path-guard.mjs', edit(join(repo, 'src', 'a.ts')))).stderr).toBe('');
    expect((await run('path-guard.mjs', edit('/elsewhere/docs/x.md'))).stderr).toBe('');
    routes = {};
    writeState('s2', { projectId: 'p1', taskId: 't1' });
    const old = await run('path-guard.mjs', edit(join(repo, 'docs', 'x.md'), { session_id: 's2' }));
    expect(old.code).toBe(0);
    expect(old.stderr).toBe('');
  });

  it('caches the reservations for the session', async () => {
    routes['GET /api/projects/p1/paths'] = () => [200, RES];
    writeState('s1', { projectId: 'p1' });
    await run('path-guard.mjs', edit(join(repo, 'docs', 'a.md')));
    await run('path-guard.mjs', edit(join(repo, 'docs', 'b.md')));
    expect(requests.filter((u) => u.endsWith('/paths'))).toHaveLength(1);
  });

  it('reads notebook_path and exits 0 without a project', async () => {
    routes['GET /api/projects/p1/paths'] = () => [200, RES];
    writeState('s1', { projectId: 'p1' });
    const nb = await run('path-guard.mjs', {
      ...edit(''),
      tool_input: { notebook_path: join(repo, 'web', 'n.ipynb') },
    });
    expect(nb.stderr).toContain('AWM-1');
    writeState('s3', {});
    const none = await run('path-guard.mjs', edit(join(repo, 'web', 'a'), { session_id: 's3' }));
    expect(none.code).toBe(0);
    expect(none.stderr).toBe('');
  });
});

describe('session-start reserved paths section', () => {
  const start = () =>
    run('session-start.mjs', {
      session_id: 's1',
      cwd: '/w/myrepo',
      hook_event_name: 'SessionStart',
      source: 'startup',
    });
  const setup = () => {
    routes['GET /api/projects'] = () => [200, [{ id: 'p1', name: 'myrepo', rootPath: null }]];
    routes['GET /api/projects/p1/tasks'] = () => [200, []];
  };

  it('lists reservations of other open tasks', async () => {
    setup();
    routes['GET /api/projects/p1/paths'] = () => [200, RES];
    const ctx = (await start()).json.hookSpecificOutput.additionalContext;
    expect(ctx).toContain(
      'Reserved paths of other open tasks (advisory; coordinate before editing them): AWM-1 web/**; AWM-2 docs',
    );
  });

  it('omits the section when empty or when the endpoint fails (old server)', async () => {
    setup();
    routes['GET /api/projects/p1/paths'] = () => [200, []];
    expect((await start()).json.hookSpecificOutput.additionalContext).not.toContain('Reserved paths');
    delete routes['GET /api/projects/p1/paths'];
    expect((await start()).json.hookSpecificOutput.additionalContext).not.toContain('Reserved paths');
  });
});
