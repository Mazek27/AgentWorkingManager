// buildHandoffDraft (pure) and plugin/scripts/awm-handoff.mjs as a child process against a fake AWM server.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildHandoffDraft } from '../scripts/lib/handoff.mjs';
import { argv } from './helpers/command.mjs';
import { HAS_GIT, makeRepo as makeTempRepo } from './helpers/git-repo.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(PLUGIN, 'scripts', 'awm-handoff.mjs');

const sub = (id, title, status, notes = null, position = 0) => ({ id, taskId: 't1', title, status, notes, position });
const task = (over = {}) => ({
  id: 't1',
  projectId: 'p1',
  title: 'Fix login',
  status: 'in_progress',
  assignedAgentId: 'a1',
  createdAt: '2026-01-01T00:00:00.000Z',
  commits: [],
  subtasks: [],
  ...over,
});
const base = { ref: 'root', sha: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', source: 'root' };
const diff = (over = {}) => ({ files: [], untracked: [], insertions: 0, deletions: 0, ...over });
const input = (over = {}) => ({
  task: task(),
  base,
  claimedAt: '2026-01-02T00:00:00.000Z',
  diff: diff(),
  commits: [],
  uncommitted: [],
  ...over,
});
const numstat = (path, insertions = 1, deletions = 0) => ({ path, insertions, deletions, binary: false });

describe('buildHandoffDraft', () => {
  it('fills the header fields and an empty draft', () => {
    const d = buildHandoffDraft(input());
    expect(d).toEqual({
      taskId: 't1',
      title: 'Fix login',
      status: 'in_progress',
      claimedAt: '2026-01-02T00:00:00.000Z',
      base,
      commits: [],
      diff: { files: 0, insertions: 0, deletions: 0 },
      files: [],
      filesTruncated: 0,
      uncommitted: [],
      uncommittedTruncated: 0,
      openSubtasks: [],
      openCriteria: [],
      dod: [],
      dodRequired: false,
      unpushed: null,
      draft: {
        changed: '',
        changedHint: '',
        files: [],
        remaining: '',
        followUps: [],
        ownerActions: [],
        notVerified: [],
        friction: [],
      },
    });
  });

  it('openCriteria: texts of the unticked criteria, [] when the task has none', () => {
    const criteria = [
      { id: 'c1', text: 'Export works', done: true },
      { id: 'c2', text: 'Offline mode', done: false },
    ];
    expect(buildHandoffDraft(input({ task: task({ criteria }) })).openCriteria).toEqual(['Offline mode']);
    expect(buildHandoffDraft(input({ task: task({ criteria: [] }) })).openCriteria).toEqual([]);
    expect(buildHandoffDraft(input()).openCriteria).toEqual([]);
  });

  it('files: sorted unique union of diff files and untracked, capped at 50 with filesTruncated', () => {
    const tracked = Array.from({ length: 48 }, (_, i) => numstat(`src/f${String(i).padStart(2, '0')}.ts`));
    const d = buildHandoffDraft(
      input({
        diff: diff({
          files: [...tracked, numstat('a.txt')],
          untracked: ['new.txt', 'a.txt', 'z ł.txt', 'new.txt'],
          insertions: 49,
          deletions: 0,
        }),
      }),
    );
    // 48 + a.txt + new.txt + z ł.txt = 51 unique paths
    expect(d.files).toHaveLength(50);
    expect(d.files[0]).toBe('a.txt');
    expect(d.files).toEqual([...d.files].sort());
    expect(d.files).not.toContain('z ł.txt');
    expect(d.filesTruncated).toBe(1);
    expect(d.draft.files).toEqual(d.files);
    expect(d.diff).toEqual({ files: 49, insertions: 49, deletions: 0 });
  });

  it('files: under the cap nothing is truncated', () => {
    const d = buildHandoffDraft(
      input({ diff: diff({ files: [numstat('b.txt'), numstat('a.txt')], untracked: ['c.txt'] }) }),
    );
    expect(d.files).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect(d.filesTruncated).toBe(0);
  });

  it('commits are capped at 50; changedHint joins at most 10 subjects with "; "', () => {
    const commits = Array.from({ length: 60 }, (_, i) => ({ sha: `sha${i}`, subject: `s${i}` }));
    const d = buildHandoffDraft(input({ commits }));
    expect(d.commits).toHaveLength(50);
    expect(d.draft.changedHint).toBe('s0; s1; s2; s3; s4; s5; s6; s7; s8; s9');
  });

  it('changedHint is clipped to 500 chars', () => {
    const commits = [
      { sha: 'x', subject: 'a'.repeat(400) },
      { sha: 'y', subject: 'b'.repeat(400) },
    ];
    const hint = buildHandoffDraft(input({ commits })).draft.changedHint;
    expect(hint.length).toBe(500);
    expect(hint.endsWith('…')).toBe(true);
    expect(hint.startsWith(`${'a'.repeat(400)}; `)).toBe(true);
  });

  it('openSubtasks: todo/in_progress/blocked in board order with the first note line (<=160 chars); done ones are left out', () => {
    const long = 'n'.repeat(300);
    const d = buildHandoffDraft(
      input({
        task: task({
          subtasks: [
            sub('s3', 'Third', 'blocked', '  \nwaiting on API\nsecond line', 2),
            sub('s1', 'First', 'done', 'finished', 0),
            sub('s2', 'Second', 'in_progress', null, 1),
            sub('s4', 'Fourth', 'todo', long, 3),
            sub('s5', 'Fifth', 'todo', '', 4),
          ],
        }),
      }),
    );
    expect(d.openSubtasks.map((s) => s.id)).toEqual(['s2', 's3', 's4', 's5']);
    expect(d.openSubtasks[0]).toEqual({ id: 's2', title: 'Second', status: 'in_progress', note: '' });
    expect(d.openSubtasks[1].note).toBe('waiting on API');
    expect(d.openSubtasks[2].note).toHaveLength(160);
    expect(d.openSubtasks[3].note).toBe('');
  });

  it('remaining: "- title (status)" plus ": note" per open subtask, joined with newlines; none -> ""', () => {
    const d = buildHandoffDraft(
      input({
        task: task({ subtasks: [sub('s1', 'Wire UI', 'in_progress', 'half done'), sub('s2', 'Docs', 'todo')] }),
      }),
    );
    expect(d.draft.remaining).toBe('- Wire UI (in_progress): half done\n- Docs (todo)');
    expect(
      buildHandoffDraft(input({ task: task({ subtasks: [sub('s1', 'Done one', 'done')] }) })).draft.remaining,
    ).toBe('');
  });

  it('dod: the task first, then the project, else []', () => {
    const dod = [{ id: 'd1', text: 'Tests pass' }];
    const projectDod = [{ id: 'p1', text: 'Typecheck' }];
    expect(buildHandoffDraft(input({ task: task({ definitionOfDone: dod }), projectDod })).dod).toEqual(dod);
    expect(buildHandoffDraft(input({ projectDod })).dod).toEqual(projectDod);
    expect(buildHandoffDraft(input({ task: task({ definitionOfDone: [] }), projectDod })).dod).toEqual(projectDod);
    expect(buildHandoffDraft(input()).dod).toEqual([]);
  });

  it('dodRequired: true exactly when the effective DoD is non-empty', () => {
    expect(buildHandoffDraft(input({ projectDod: [{ id: 'p1', text: 'Typecheck' }] })).dodRequired).toBe(true);
    expect(buildHandoffDraft(input({ task: task({ definitionOfDone: [{ id: 'd1', text: 'x' }] }) })).dodRequired).toBe(
      true,
    );
    expect(buildHandoffDraft(input({ projectDod: [] })).dodRequired).toBe(false);
  });

  it('unpushed: passed through (capped at 50), null when unknown', () => {
    const list = Array.from({ length: 60 }, (_, i) => ({ sha: String(i).padStart(40, 'a'), subject: `c${i}` }));
    expect(buildHandoffDraft(input({ unpushed: list })).unpushed).toHaveLength(50);
    expect(buildHandoffDraft(input({ unpushed: [] })).unpushed).toEqual([]);
    expect(buildHandoffDraft(input()).unpushed).toBeNull();
  });

  it('passes uncommitted through', () => {
    const d = buildHandoffDraft(input({ uncommitted: ['a.txt'] }));
    expect(d.uncommitted).toEqual(['a.txt']);
    expect(d.uncommittedTruncated).toBe(0);
  });

  it('caps uncommitted at 50 and counts the rest in uncommittedTruncated', () => {
    const uncommitted = Array.from({ length: 57 }, (_, i) => `f${String(i).padStart(2, '0')}.txt`);
    const d = buildHandoffDraft(input({ uncommitted }));
    expect(d.uncommitted).toEqual(uncommitted.slice(0, 50));
    expect(d.uncommittedTruncated).toBe(7);
  });
});

// ---------------------------------------------------------------------------
// awm-handoff.mjs as a child process
// ---------------------------------------------------------------------------

let server;
let fakeUrl;
let routes; // { 'GET /api/tasks/t1?activityLimit=0': () => [status, json] }
let requests;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    const handler = routes[`${req.method} ${req.url}`];
    const [status, json] = handler ? handler() : [404, { error: 'Task not found: nope' }];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(json));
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
  dir = mkdtempSync(join(tmpdir(), 'awm handoff ł-'));
  return () => rmSync(dir, { recursive: true, force: true });
});

function runHandoff(args, { url = fakeUrl, cwd = dir } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(...argv(SCRIPT, ...args), {
      cwd,
      env: { ...process.env, AWM_URL: url, AWM_HOME: dir, AWM_TOKEN: '', AWM_AGENT_ID: '' },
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

/** A temp repo inside this test's temp folder (removed with it). */
const makeRepo = () => makeTempRepo({ parent: dir });

describe('awm-handoff.mjs', () => {
  it.skipIf(!HAS_GIT)('prints the handoff draft JSON for a task in a repo (exit 0, read-only)', async () => {
    const { repo, commit } = makeRepo();
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    const c1 = commit('2026-01-01T10:00:00Z', 'first');
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n');
    commit('2026-01-03T10:00:00Z', 'feat: second ł');
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n'); // uncommitted
    writeFileSync(join(repo, 'new ł.txt'), 'n\n'); // untracked
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [
      200,
      task({ subtasks: [sub('s1', 'Open step', 'todo', 'note line'), sub('s2', 'Done step', 'done')] }),
    ];
    routes['GET /api/tasks/t1/activity?limit=200'] = () => [
      200,
      [
        { id: 'x2', type: 'task.status_changed', agentId: 'a1', createdAt: '2026-01-04T00:00:00.000Z' },
        { id: 'x1', type: 'task.claimed', agentId: 'a1', createdAt: '2026-01-02T00:00:00.000Z' },
      ],
    ];
    routes['GET /api/projects/p1'] = () => [
      200,
      { id: 'p1', name: 'x', definitionOfDone: [{ id: 'd1', text: 'Tests pass' }] },
    ];
    const r = await runHandoff(['--task', 't1', '--cwd', repo]);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split('\n')).toHaveLength(1);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({
      taskId: 't1',
      title: 'Fix login',
      status: 'in_progress',
      claimedAt: '2026-01-02T00:00:00.000Z',
      base: { ref: expect.any(String), sha: c1, source: 'claim' },
      filesTruncated: 0,
      uncommitted: ['a.txt', 'new ł.txt'],
      uncommittedTruncated: 0,
      dod: [{ id: 'd1', text: 'Tests pass' }],
    });
    expect(out.commits).toEqual([{ sha: expect.stringMatching(/^[0-9a-f]{40}$/), subject: 'feat: second ł' }]);
    expect(out.files).toEqual(['a.txt', 'new ł.txt']);
    expect(out.diff).toEqual({ files: 1, insertions: 2, deletions: 0 });
    expect(out.openSubtasks).toEqual([{ id: 's1', title: 'Open step', status: 'todo', note: 'note line' }]);
    expect(out.draft).toMatchObject({
      changed: '',
      changedHint: 'feat: second ł',
      files: ['a.txt', 'new ł.txt'],
      remaining: '- Open step (todo): note line',
      friction: [],
    });
    // read-only: GETs only
    expect(requests.map((q) => q.method)).toEqual(['GET', 'GET', 'GET', 'GET']);
    expect(requests.map((q) => q.url)).toContain('/api/projects/p1');
  });

  it.skipIf(!HAS_GIT)('draft.friction: failed tool calls since the claim from the tool trace, top 3', async () => {
    const { repo, commit } = makeRepo();
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    commit('2026-01-01T10:00:00Z', 'first');
    const call = (tool, summary, status, at = '2026-01-03T00:00:00.000Z') => ({ tool, summary, status, at });
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, task({ assignedAgentId: 'a1' })];
    routes['GET /api/tasks/t1/activity?limit=200'] = () => [
      200,
      [{ id: 'x1', type: 'task.claimed', agentId: 'a1', createdAt: '2026-01-02T00:00:00.000Z' }],
    ];
    routes['GET /api/agents/a1/tool-calls'] = () => [
      200,
      {
        agentId: 'a1',
        enabled: true,
        running: [],
        calls: [
          call('Read', 'a.txt', 'error'),
          call('Bash', 'git push', 'error'),
          call('Bash', 'git push', 'error'),
          call('Bash', 'ls', 'ok'),
          call('Edit', '', 'error'),
          call('Grep', '', 'error'),
          call('Old', '', 'error', '2026-01-01T00:00:00.000Z'),
        ],
      },
    ];
    const r = await runHandoff(['--task', 't1', '--cwd', repo]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).draft.friction).toEqual([
      'Bash (git push) failed 2x',
      'Read (a.txt) failed 1x',
      'Edit failed 1x',
    ]);
  });

  it.skipIf(!HAS_GIT)(
    'reviewGate: required only with gates.enabled && gates.review.enabled; state from the recorded review',
    async () => {
      const { repo, commit } = makeRepo();
      writeFileSync(join(repo, 'a.txt'), 'one\n');
      const c1 = commit('2026-01-01T10:00:00Z', 'first');
      routes['GET /api/tasks/t1/activity?limit=200'] = () => [200, []];
      const gates = { enabled: true, review: { enabled: true, steps: ['push'] } };
      const run = async (gatesValue, over = {}) => {
        routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, task(over)];
        routes['GET /api/projects/p1'] = () => [200, { id: 'p1', ...(gatesValue ? { gates: gatesValue } : {}) }];
        const r = await runHandoff(['--task', 't1', '--cwd', repo]);
        expect(r.code).toBe(0);
        return JSON.parse(r.stdout).reviewGate;
      };
      expect(await run(gates)).toEqual({ required: true, state: 'none' });
      expect(await run(gates, { gateCheck: { review: { verdict: 'pass', sha: c1, dirty: false } } })).toEqual({
        required: true,
        state: 'ok',
      });
      expect(
        await run(gates, { gateCheck: { review: { verdict: 'pass', sha: 'b'.repeat(40), dirty: false } } }),
      ).toEqual({ required: true, state: 'stale' });
      // a forced model: the record must name it, and a model the plugin does not know fails closed
      const forced = (model) => ({ enabled: true, review: { enabled: true, steps: ['push'], model } });
      const ran = (model) => ({ gateCheck: { review: { verdict: 'pass', sha: c1, dirty: false, model } } });
      expect(await run(forced('opus'), ran('opus'))).toEqual({ required: true, state: 'ok', model: 'opus' });
      expect(await run(forced('opus'), ran('sonnet'))).toEqual({ required: true, state: 'wrong-model', model: 'opus' });
      expect(await run(forced('next-1'))).toEqual({
        required: true,
        state: 'none',
        model: 'next-1',
        problem: expect.stringContaining('does not know'),
      });
      expect(await run({ enabled: true, review: { enabled: false } })).toMatchObject({ required: false });
      expect(await run({ enabled: false, review: { enabled: true } })).toMatchObject({ required: false });
      expect(await run(undefined)).toMatchObject({ required: false });
    },
  );

  it.skipIf(!HAS_GIT)('a failing project fetch gives dod [] and still exits 0', async () => {
    const { repo, commit } = makeRepo();
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    commit('2026-01-01T10:00:00Z', 'first');
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, task()];
    routes['GET /api/tasks/t1/activity?limit=200'] = () => [200, []];
    routes['GET /api/projects/p1'] = () => [500, { error: 'boom' }];
    const r = await runHandoff(['--task', 't1', '--cwd', repo]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).dod).toEqual([]);
  });

  it.skipIf(!HAS_GIT)('unpushed: null without a remote, else the commits no remote branch contains', async () => {
    const { repo, commit, run } = makeRepo();
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    commit('2026-01-01T10:00:00Z', 'pushed');
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, task()];
    routes['GET /api/tasks/t1/activity?limit=200'] = () => [200, []];
    routes['GET /api/projects/p1'] = () => [200, { id: 'p1', definitionOfDone: [{ id: 'd1', text: 'Merged' }] }];
    let out = JSON.parse((await runHandoff(['--task', 't1', '--cwd', repo])).stdout);
    expect(out.unpushed).toBeNull();
    expect(out.dodRequired).toBe(true);
    const origin = join(dir, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', origin], { stdio: 'ignore' });
    run('remote', 'add', 'origin', origin);
    run('push', '-q', 'origin', 'HEAD:refs/heads/main');
    out = JSON.parse((await runHandoff(['--task', 't1', '--cwd', repo])).stdout);
    expect(out.unpushed).toEqual([]);
    writeFileSync(join(repo, 'b.txt'), 'b\n');
    const local = commit('2026-01-02T10:00:00Z', 'local only');
    out = JSON.parse((await runHandoff(['--task', 't1', '--cwd', repo])).stdout);
    expect(out.unpushed).toEqual([{ sha: local, subject: 'local only' }]);
  });

  it.skipIf(!HAS_GIT)('the task definitionOfDone wins over the project one', async () => {
    const { repo, commit } = makeRepo();
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    commit('2026-01-01T10:00:00Z', 'first');
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, task({ definitionOfDone: [{ id: 'own', text: 'Own' }] })];
    routes['GET /api/tasks/t1/activity?limit=200'] = () => [200, []];
    routes['GET /api/projects/p1'] = () => [200, { definitionOfDone: [{ id: 'd1', text: 'Project' }] }];
    const r = await runHandoff(['--task', 't1', '--cwd', repo]);
    expect(JSON.parse(r.stdout).dod).toEqual([{ id: 'own', text: 'Own' }]);
  });

  it.skipIf(!HAS_GIT)('subtask commits count as linked commits (task order first, no duplicates)', async () => {
    const { repo, commit } = makeRepo();
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    const c1 = commit('2026-01-01T10:00:00Z', 'first');
    writeFileSync(join(repo, 'b.txt'), 'b\n');
    const c2 = commit('2026-01-03T10:00:00Z', 'second');
    // created before every commit: the claim time finds nothing, so the linked commits decide
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [
      200,
      task({
        createdAt: '2025-01-01T00:00:00.000Z',
        commits: [],
        subtasks: [{ ...sub('s1', 'Step', 'done'), commits: [c2, c2] }],
      }),
    ];
    routes['GET /api/tasks/t1/activity?limit=200'] = () => [200, []];
    const r = await runHandoff(['--task', 't1', '--cwd', repo]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).base).toMatchObject({ sha: c1, source: 'linked' });
  });

  it.skipIf(!HAS_GIT)(
    "a resumed task: files cover the earlier sessions' linked commits, not only the latest claim",
    async () => {
      const { repo, commit } = makeRepo();
      writeFileSync(join(repo, 'base.txt'), 'b\n');
      const c0 = commit('2026-01-01T10:00:00Z', 'before the task');
      writeFileSync(join(repo, 'one.txt'), '1\n');
      const c1 = commit('2026-01-02T10:00:00Z', 'session 1');
      writeFileSync(join(repo, 'two.txt'), '2\n');
      commit('2026-01-04T10:00:00Z', 'session 2');
      // session 1 (agent a0) claimed on 01-01 12:00 and linked c1; session 2 (agent a1, the assignee) claimed on 01-03.
      routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, task({ commits: [c1] })];
      routes['GET /api/tasks/t1/activity?limit=200'] = () => [
        200,
        [
          { id: 'x2', type: 'task.claimed', agentId: 'a1', createdAt: '2026-01-03T00:00:00.000Z' },
          { id: 'x1', type: 'task.claimed', agentId: 'a0', createdAt: '2026-01-01T12:00:00.000Z' },
        ],
      ];
      routes['GET /api/projects/p1'] = () => [200, { definitionOfDone: [] }];
      const r = await runHandoff(['--task', 't1', '--cwd', repo]);
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.claimedAt).toBe('2026-01-03T00:00:00.000Z');
      expect(out.base).toEqual({ ref: c0, sha: c0, source: 'linked' });
      expect(out.files).toEqual(['one.txt', 'two.txt']);
      expect(out.commits.map((c) => c.subject)).toEqual(['session 2', 'session 1']);
    },
  );

  it.skipIf(!HAS_GIT)('--base overrides the claim time; a bad --base is exit 1', async () => {
    const { repo, commit } = makeRepo();
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    commit('2026-01-01T10:00:00Z', 'first');
    writeFileSync(join(repo, 'b.txt'), 'b\n');
    commit('2026-01-03T10:00:00Z', 'second');
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, task()];
    routes['GET /api/tasks/t1/activity?limit=200'] = () => [200, []];
    const ok = await runHandoff(['--task=t1', `--cwd=${repo}`, '--base', 'HEAD~1']);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ base: { ref: 'HEAD~1', source: 'arg' }, files: ['b.txt'] });
    expect(JSON.parse(ok.stdout).commits.map((c) => c.subject)).toEqual(['second']);
    const bad = await runHandoff(['--task', 't1', '--cwd', repo, '--base', 'no-such-ref']);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toBe('');
    expect(bad.stderr).toContain('awm-handoff:');
    expect(bad.stderr).toContain('usage: node awm-handoff.mjs');
  });

  it('exit 1 without --task (nothing requested)', async () => {
    const r = await runHandoff([]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('awm-handoff: --task is required');
    expect(r.stderr).toContain('usage: node awm-handoff.mjs --task <taskId>');
    expect(requests).toHaveLength(0);
  });

  it('exit 1 for an unknown flag', async () => {
    const r = await runHandoff(['--task', 't1', '--nope']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('unknown argument --nope');
  });

  it.skipIf(!HAS_GIT)('exit 1 outside a git repository (nothing requested)', async () => {
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    const r = await runHandoff(['--task', 't1', '--cwd', plain]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('not inside a git repository');
    expect(requests).toHaveLength(0);
  });

  it.skipIf(!HAS_GIT)('exit 2 with the server address when the task is unknown (404)', async () => {
    const { repo, commit } = makeRepo();
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    commit('2026-01-01T10:00:00Z', 'first');
    const r = await runHandoff(['--task', 'nope', '--cwd', repo]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('awm-handoff:');
    expect(r.stderr).toContain('HTTP 404');
    expect(r.stderr).toContain(`(AWM at ${fakeUrl})`);
  });

  it.skipIf(!HAS_GIT)('exit 2 when the server is unreachable', async () => {
    const { repo, commit } = makeRepo();
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    commit('2026-01-01T10:00:00Z', 'first');
    const r = await runHandoff(['--task', 't1', '--cwd', repo], { url: 'http://127.0.0.1:1' });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('awm-handoff:');
    expect(r.stderr).toContain('(AWM at http://127.0.0.1:1)');
  });
});

describe('awm-handoff skill', () => {
  const text = readFileSync(join(PLUGIN, 'skills', 'awm-handoff', 'SKILL.md'), 'utf8');

  it('has the frontmatter, LF endings and the trigger phrases', () => {
    expect(text).toMatch(/^---\nname: awm-handoff\ndescription: .+\n---\n/);
    expect(text).not.toContain('\r');
    for (const phrase of [
      'awm handoff',
      'write the handoff',
      'wrap up this task',
      'finish the AWM task',
      'close the task with a summary',
    ]) {
      expect(text).toContain(`"${phrase}"`);
    }
  });

  it('documents the arguments, the script location rule and the finish paths; no protocol number', () => {
    expect(text).toContain('[taskId] [--yes] [--base <ref>]');
    expect(text).toContain('awm-doc.mjs');
    expect(text).toContain('awm-handoff.mjs');
    expect(text).toContain('dodConfirmed');
    expect(text).toContain('release_task');
    expect(text).toContain('--yes');
    expect(text).toContain('reviewGate');
    for (const list of ['followUps', 'ownerActions', 'notVerified']) expect(text).toContain(list);
    expect(text).toContain('/awm:awm-review');
    expect(text).not.toMatch(/protocolVersion|protocol (v|version )?\d/i);
  });
});
