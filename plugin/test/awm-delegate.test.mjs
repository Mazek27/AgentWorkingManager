// The delegation marker, buildBrief (pure), plugin/scripts/awm-delegate.mjs as a child process against a fake AWM
// server, and the awm-delegate skill text.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isDelegateMarkerLine } from '../hooks/scripts/delegate-marker.mjs';
import {
  AGENT_ROLES,
  AGENT_RULES,
  buildBrief,
  delegateMarker,
  normalizeRole,
  parseDelegateMarker,
  pickSubtask,
  SUBTASK_MODELS,
} from '../scripts/lib/delegate.mjs';
import { REPO_BRIEF_MAX_CHARS } from '../scripts/lib/repo-brief.mjs';
import { argv } from './helpers/command.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(PLUGIN, 'scripts', 'awm-delegate.mjs');
const ROOT = join(PLUGIN, '..');

describe('delegation marker', () => {
  it('lists the server roles (AGENT_ROLES in @awm/shared)', () => {
    const shared = readFileSync(join(ROOT, 'packages', 'shared', 'src', 'index.ts'), 'utf8');
    const m = /export const AGENT_ROLES = \[([^\]]+)\] as const/.exec(shared);
    expect(m).not.toBeNull();
    expect(AGENT_ROLES).toEqual([...m[1].matchAll(/'([a-z]+)'/g)].map((x) => x[1]));
  });

  it('lists the subtask models (SUBTASK_MODELS in @awm/shared)', () => {
    const shared = readFileSync(join(ROOT, 'packages', 'shared', 'src', 'index.ts'), 'utf8');
    const m = /export const SUBTASK_MODELS = \[([^\]]+)\] as const/.exec(shared);
    expect(m).not.toBeNull();
    expect(SUBTASK_MODELS).toEqual([...m[1].matchAll(/'([a-z]+)'/g)].map((x) => x[1]));
  });

  it('normalizes roles case-insensitively and rejects unknown ones', () => {
    expect(normalizeRole(' Reviewer ')).toBe('reviewer');
    expect(normalizeRole('boss')).toBeNull();
    expect(normalizeRole('researcher')).toBe('other');
    expect(normalizeRole(undefined)).toBeNull();
  });

  it('round-trips task, subtask and role', () => {
    const line = delegateMarker({ taskId: 'SaUAWyxYbtVH', subtaskId: 'gaNtspVbZ77E', role: 'Implementer' });
    expect(line).toBe('AWM-Delegate: task=SaUAWyxYbtVH subtask=gaNtspVbZ77E role=implementer');
    expect(parseDelegateMarker(`${line}\n\nGoal: ...`)).toEqual({
      taskId: 'SaUAWyxYbtVH',
      subtaskId: 'gaNtspVbZ77E',
      role: 'implementer',
    });
    expect(delegateMarker({ taskId: 't-1_x' })).toBe('AWM-Delegate: task=t-1_x');
    expect(parseDelegateMarker('AWM-Delegate: task=t-1_x')).toEqual({ taskId: 't-1_x', subtaskId: null, role: null });
  });

  it('finds the marker on any line (also bulleted or quoted), first one wins; ignores invalid values', () => {
    expect(parseDelegateMarker('Intro\n- awm-delegate: role=reviewer task=abc.\n')).toEqual({
      taskId: 'abc',
      subtaskId: null,
      role: 'reviewer',
    });
    expect(parseDelegateMarker('AWM-Delegate: task=a1 role=boss subtask=x/y')).toEqual({
      taskId: 'a1',
      subtaskId: null,
      role: null,
    });
    expect(parseDelegateMarker('AWM-Delegate: task=a1\nAWM-Delegate: task=a2')).toMatchObject({ taskId: 'a1' });
    expect(parseDelegateMarker('AWM-Delegate: subtask=s1 role=planner')).toBeNull();
    expect(parseDelegateMarker('see AWM-Delegate: task=a1 in the middle of a line')).toBeNull();
    expect(parseDelegateMarker(null)).toBeNull();
    expect(isDelegateMarkerLine('  AWM-Delegate: task=a1')).toBe(true);
    expect(isDelegateMarkerLine('Fix the login bug')).toBe(false);
  });

  it('delegateMarker throws on invalid ids and roles', () => {
    expect(() => delegateMarker({ taskId: 'a b' })).toThrow(/invalid task id/);
    expect(() => delegateMarker({ taskId: 'a', subtaskId: 'x/y' })).toThrow(/invalid subtask id/);
    expect(() => delegateMarker({ taskId: 'a', role: 'boss' })).toThrow(/invalid role/);
  });
});

describe('buildBrief', () => {
  const task = { id: 't1', title: 'Agent roles' };

  it('implementer: only the marker, the scope line and AGENT_RULES (the awm:implementer agent carries the rest)', () => {
    const own = buildBrief({ task, role: 'implementer', project: 'AgentWorkingManager' });
    expect(own).toBe(
      `AWM-Delegate: task=t1 role=implementer\n\nYou are the implementer for AWM task #t1 "Agent roles".\n\n${AGENT_RULES}`,
    );
    const sub = buildBrief({ task, subtask: { id: 's2', title: 'Step' }, role: 'implementer' });
    expect(sub).toBe(
      `AWM-Delegate: task=t1 subtask=s2 role=implementer\n\nYou are the implementer for step subtask #s2 "Step" of AWM task #t1 "Agent roles".\n\n${AGENT_RULES}`,
    );
    expect(parseDelegateMarker(sub)).toEqual({ taskId: 't1', subtaskId: 's2', role: 'implementer' });
  });

  it('every brief carries the short AGENT_RULES block: one ToolSearch with the tool names, and the three rules', () => {
    expect(AGENT_RULES.length).toBeLessThan(600);
    for (const s of [
      'ONE ToolSearch',
      'select:Monitor',
      'claim_task',
      'update_task',
      'no heredocs',
      'completion notice',
    ])
      expect(AGENT_RULES, s).toContain(s);
    for (const role of AGENT_ROLES) expect(buildBrief({ task, role })).toContain(AGENT_RULES);
    expect(buildBrief({ task, role: 'implementer', full: true })).toContain(AGENT_RULES);
  });

  it("names the subtask's model in the scope line (slim and full header) so the caller launches on it", () => {
    const subtask = { id: 's2', title: 'Step', model: 'haiku' };
    const slim = buildBrief({ task, subtask, role: 'implementer' });
    expect(slim).toBe(
      `AWM-Delegate: task=t1 subtask=s2 role=implementer\n\nYou are the implementer for step subtask #s2 "Step" (model haiku) of AWM task #t1 "Agent roles".\n\n${AGENT_RULES}`,
    );
    expect(buildBrief({ task, subtask, role: 'reviewer' })).toContain(
      'step subtask #s2 "Step" (model haiku) of AWM task #t1',
    );
    expect(buildBrief({ task, subtask: { id: 's2', title: 'Step', model: null }, role: 'implementer' })).not.toContain(
      '(model',
    );
    expect(buildBrief({ task, subtask: { id: 's2', title: 'Step', model: 'gpt' }, role: 'implementer' })).not.toContain(
      '(model',
    );
  });

  it('other roles keep the full header without --full', () => {
    expect(buildBrief({ task, role: 'planner' })).toContain('claim_task t1');
  });

  it('own task (full header): marker first, the role, claim / finish with update_task done + summary', () => {
    const text = buildBrief({ task, role: 'implementer', project: 'AgentWorkingManager', full: true });
    const lines = text.split('\n');
    expect(lines[0]).toBe('AWM-Delegate: task=t1 role=implementer');
    expect(parseDelegateMarker(text)).toEqual({ taskId: 't1', subtaskId: null, role: 'implementer' });
    expect(text).toContain('You are the implementer for AWM task #t1 "Agent roles".');
    expect(text).toContain('project "AgentWorkingManager", role "implementer"');
    expect(text).toContain('claim_task t1');
    expect(text).toContain('update_task t1 status "done"');
    expect(text).toContain('summary {changed, files, remaining}');
    expect(text).toContain('release_task t1');
    expect(text).not.toContain('\r');
  });

  it('subtask: scoped to the step, never changes the task status, finishes with update_subtask', () => {
    const text = buildBrief({ task, subtask: { id: 's2', title: 'UI "filter"' }, role: 'reviewer' });
    expect(text.split('\n')[0]).toBe('AWM-Delegate: task=t1 subtask=s2 role=reviewer');
    expect(text).toContain(`step subtask #s2 "UI 'filter'" of AWM task #t1`);
    expect(text).toContain('add_note (subtaskId s2)');
    expect(text).toContain('Do not change the status of task t1');
    expect(text).toContain('update_subtask s2 status "done"');
    expect(text).not.toContain('claim_task t1');
    expect(text).not.toContain('project "');
  });

  it('rejects an unknown role', () => {
    expect(() => buildBrief({ task, role: 'boss' })).toThrow(/invalid role/);
  });

  it('pickSubtask finds a subtask of the task or throws', () => {
    const detail = {
      id: 't1',
      subtasks: [
        { id: 's1', title: 'One', status: 'todo' },
        { id: 's2', title: 'Two', model: 'opus' },
        { id: 's3', title: 'Three', model: 'gpt' },
      ],
    };
    expect(pickSubtask(detail, undefined)).toBeNull();
    expect(pickSubtask(detail, 's1')).toEqual({ id: 's1', title: 'One', model: null });
    expect(pickSubtask(detail, 's2')).toEqual({ id: 's2', title: 'Two', model: 'opus' });
    expect(pickSubtask(detail, 's3')).toEqual({ id: 's3', title: 'Three', model: null });
    expect(() => pickSubtask(detail, 's9')).toThrow(/not a subtask of task t1/);
  });
});

// ---------------------------------------------------------------------------
// awm-delegate.mjs as a child process
// ---------------------------------------------------------------------------

let server;
let fakeUrl;
let routes;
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
  dir = mkdtempSync(join(tmpdir(), 'awm delegate ł-'));
  return () => rmSync(dir, { recursive: true, force: true });
});

function runDelegate(args, { url = fakeUrl, cwd = dir } = {}) {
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

describe('awm-delegate.mjs brief', () => {
  const detail = {
    id: 't1',
    projectId: 'p1',
    title: 'Agent roles',
    subtasks: [
      { id: 's1', title: 'Schema', status: 'todo', model: null },
      { id: 's2', title: 'Wire it', status: 'todo', model: 'sonnet' },
    ],
  };

  it('prints the header for an own task with the project name (read-only: GETs only)', async () => {
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, detail];
    routes['GET /api/projects/p1'] = () => [200, { id: 'p1', name: 'AgentWorkingManager' }];
    const r = await runDelegate(['brief', '--task', 't1', '--role', 'Planner']);
    expect(r.code).toBe(0);
    expect(r.stdout.split('\n')[0]).toBe('AWM-Delegate: task=t1 role=planner');
    expect(r.stdout).toContain('project "AgentWorkingManager"');
    expect(requests.every((q) => q.method === 'GET')).toBe(true);
  });

  it('implementer: the short header; --full gives the full one', async () => {
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, detail];
    routes['GET /api/projects/p1'] = () => [200, { id: 'p1', name: 'AgentWorkingManager' }];
    const slim = await runDelegate(['brief', '--task', 't1', '--role', 'implementer']);
    expect(slim.code).toBe(0);
    expect(slim.stdout.split('\n').slice(0, 3)).toEqual([
      'AWM-Delegate: task=t1 role=implementer',
      '',
      'You are the implementer for AWM task #t1 "Agent roles".',
    ]);
    expect(slim.stdout).not.toContain('claim_task t1');
    const bare = await runDelegate(['brief', '--task', 't1', '--role', 'implementer', '--bare']);
    expect(bare.stdout.trim().split('\n')).toHaveLength(3 + 1 + AGENT_RULES.split('\n').length);
    expect(bare.stdout).not.toContain('Context');
    const full = await runDelegate(['brief', '--task', 't1', '--role', 'implementer', '--full']);
    expect(full.code).toBe(0);
    expect(full.stdout).toContain('claim_task t1');
  });

  it('a task-level brief inlines the context; a subtask brief the step notes and criteria', async () => {
    const rich = {
      ...detail,
      description: 'Make roles work.',
      criteria: [{ id: 'c1', text: 'Roles listed', done: true }],
      subtasks: [
        { id: 's1', title: 'Schema', status: 'todo', estimate: 'S', model: 'sonnet', notes: 'Use the zod enum' },
        { id: 's2', title: 'Wire it', status: 'todo', estimate: 'M', model: null, notes: null },
      ],
      questions: [{ question: 'Keep old?', answer: 'Yes', status: 'answered' }],
    };
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, rich];
    routes['GET /api/projects/p1'] = () => [
      200,
      { id: 'p1', name: 'AgentWorkingManager', definitionOfDone: [{ id: 'd1', text: 'Tests pass' }] },
    ];
    const r = await runDelegate(['brief', '--task', 't1', '--role', 'implementer']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.split('\n')[0]).toBe('AWM-Delegate: task=t1 role=implementer');
    expect(r.stdout).toContain('Make roles work.');
    expect(r.stdout).toContain('- d1: Tests pass');
    expect(r.stdout).toContain('- c1: Roles listed [done]');
    expect(r.stdout).toContain('- s1 [todo, estimate S, model sonnet] Schema - notes: Use the zod enum');
    expect(r.stdout).toContain('Keep old? -> Yes');
    const sub = await runDelegate(['brief', '--task', 't1', '--subtask', 's1', '--role', 'implementer']);
    expect(sub.stdout.split('\n')[0]).toBe('AWM-Delegate: task=t1 subtask=s1 role=implementer');
    expect(sub.stdout).toContain('Use the zod enum');
    expect(sub.stdout).toContain('- c1: Roles listed [done]');
    expect(sub.stdout).not.toContain('Make roles work.');
    const bare = await runDelegate(['brief', '--task', 't1', '--role', 'implementer', '--bare']);
    expect(bare.stdout).not.toContain('Make roles work.');
  });

  it('appends the repository notes file (also --bare, from a subdirectory), capped and confined to the repo', async () => {
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, detail];
    routes['GET /api/projects/p1'] = () => [200, { id: 'p1', name: 'AgentWorkingManager' }];
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, '.claude'), { recursive: true });
    mkdirSync(join(repo, 'sub'));
    execFileSync('git', ['init', '-q', repo]);
    const add = (file) => execFileSync('git', ['-C', repo, 'add', '-f', '--', file]);
    const run = (...extra) =>
      runDelegate(['brief', '--task', 't1', '--role', 'implementer', ...extra], { cwd: join(repo, 'sub') });
    const plain = (await run()).stdout;
    const bare = (await run('--bare')).stdout;

    writeFileSync(join(repo, '.claude', 'awm-brief.md'), '  \n');
    add('.claude/awm-brief.md');
    expect((await run()).stdout).toBe(plain);

    writeFileSync(join(repo, '.claude', 'awm-brief.md'), 'Use port 4100.\n');
    const section = '\n## Repository notes (.claude/awm-brief.md)\n\nUse port 4100.\n';
    expect((await run()).stdout).toBe(plain + section);
    expect((await run('--bare')).stdout).toBe(bare + section);

    writeFileSync(join(repo, 'env.md'), `${'a'.repeat(REPO_BRIEF_MAX_CHARS)}TAIL`);
    add('env.md');
    writeFileSync(join(repo, '.claude', 'awm.json'), JSON.stringify({ briefFile: 'env.md' }));
    const long = (await run()).stdout;
    expect(long).toContain('## Repository notes (env.md)');
    expect(long).toContain(`a\n[cut at ${REPO_BRIEF_MAX_CHARS} characters: read env.md for the rest]`);
    expect(long).not.toContain('TAIL');

    writeFileSync(join(dir, 'secret'), 'SECRET');
    symlinkSync(join(dir, 'secret'), join(repo, 'link.md'));
    // Tracked or not, each of these stays out of the prompt: `.git/`, a non-.md file, an untracked file.
    writeFileSync(join(repo, '.git', 'notes.md'), 'SECRET');
    writeFileSync(join(repo, '.env'), 'SECRET');
    add('.env');
    writeFileSync(join(repo, 'local.md'), 'SECRET');
    for (const briefFile of ['../secret', join(dir, 'secret'), 'link.md', 'sub', '.git/notes.md', '.env', 'local.md']) {
      writeFileSync(join(repo, '.claude', 'awm.json'), JSON.stringify({ briefFile }));
      const r = await run();
      expect(r.code, briefFile).toBe(0);
      expect(r.stdout, briefFile).toBe(plain);
      expect(r.stderr, briefFile).toContain('skipped');
    }
  });

  it('prints the header for a subtask; a subtask of another task is a usage error', async () => {
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, detail];
    routes['GET /api/projects/p1'] = () => [500, { error: 'boom' }];
    const ok = await runDelegate(['brief', '--task=t1', '--subtask=s1', '--role=reviewer']);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain('AWM-Delegate: task=t1 subtask=s1 role=reviewer');
    expect(ok.stdout).toContain('"Schema" of AWM task');
    expect(ok.stdout).not.toContain('(model');
    const modelled = await runDelegate(['brief', '--task', 't1', '--subtask', 's2', '--role', 'implementer']);
    expect(modelled.code).toBe(0);
    expect(modelled.stdout).toContain('step subtask #s2 "Wire it" (model sonnet) of AWM task #t1');
    const bad = await runDelegate(['brief', '--task', 't1', '--subtask', 's9', '--role', 'reviewer']);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('subtask s9 is not a subtask of task t1');
  });

  it('usage errors (exit 1, nothing sent) and an unknown task / unreachable server (exit 2)', async () => {
    for (const args of [
      [],
      ['nope', '--task', 't1', '--role', 'other'],
      ['brief', '--role', 'other'],
      ['brief', '--task', 't1'],
      ['brief', '--task', 't1', '--role', 'boss'],
    ]) {
      const r = await runDelegate(args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.stderr).toContain('usage: node awm-delegate.mjs brief');
    }
    expect(requests).toHaveLength(0);
    const missing = await runDelegate(['brief', '--task', 'nope', '--role', 'other']);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('awm-delegate:');
    const down = await runDelegate(['brief', '--task', 't1', '--role', 'other'], { url: 'http://127.0.0.1:1' });
    expect(down.code).toBe(2);
    expect(down.stderr).toContain('(AWM at http://127.0.0.1:1)');
  });
});

describe('awm-delegate skill', () => {
  const text = readFileSync(join(PLUGIN, 'skills', 'awm-delegate', 'SKILL.md'), 'utf8');

  it('has the frontmatter, LF endings and the trigger phrases', () => {
    expect(text).toMatch(/^---\nname: awm-delegate\ndescription: This skill should be used when .+\n---\n/);
    expect(text).not.toContain('\r');
    for (const phrase of [
      'awm delegate',
      'delegate this to a subagent',
      'hand this off to a subagent',
      'spawn an implementer',
    ]) {
      expect(text).toContain(`"${phrase}"`);
    }
  });

  it('documents the roles, the script, the marker, the launch and the handoff read; no protocol number', () => {
    for (const role of AGENT_ROLES) expect(text).toContain(`\`${role}\``);
    expect(text).toContain('awm-doc.mjs');
    expect(text).toContain('awm-delegate.mjs" brief --task <taskId> [--subtask <subtaskId>] --role <role>');
    expect(text).toContain('AWM-Delegate: task=<taskId> subtask=<subtaskId> role=<role>');
    expect(text).toContain('create_task');
    expect(text).toContain('add_subtasks');
    expect(text).toContain('Agent (Task) tool');
    expect(text).toContain('get_task <taskId>');
    expect(text).toContain('summary');
    expect(text).toContain('hooks.subagents: false');
    expect(text).toContain('`awm:implementer`');
    expect(text).toContain('--full');
    expect(text).toContain('--bare');
    expect(text).toContain('flat');
    expect(text).not.toMatch(/protocolVersion|protocol (v|version )?\d/i);
  });
});

describe('plugin manifests list awm-delegate', () => {
  it('plugin.json, marketplace.json and the plugin README name the skill', () => {
    const pluginJson = readFileSync(join(PLUGIN, '.claude-plugin', 'plugin.json'), 'utf8');
    const marketplace = readFileSync(join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8');
    const readme = readFileSync(join(PLUGIN, 'README.md'), 'utf8');
    expect(pluginJson).toContain('awm-delegate');
    expect(marketplace).toContain('awm-delegate');
    expect(readme).toContain('/awm:awm-delegate');
  });
});
