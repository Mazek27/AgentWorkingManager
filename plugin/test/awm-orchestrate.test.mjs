// The wave planner and prompt / brief builders (pure), plugin/scripts/awm-orchestrate.mjs as a child process against
// a fake AWM server, and the awm-orchestrate skill text.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseDelegateMarker } from '../scripts/lib/delegate.mjs';
import {
  agentKindOf,
  applyOpusGuard,
  briefSkeleton,
  buildPrompt,
  DEFAULT_BATCH,
  DEFAULT_LOCK,
  DEFAULT_MAX,
  findMilestone,
  groupOf,
  HARNESS_SUBAGENT_CAP,
  OPUS_WARN_LIMIT,
  parseTaskIds,
  planWave,
  positiveInt,
  renderStatus,
} from '../scripts/lib/orchestrate.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(PLUGIN, 'scripts', 'awm-orchestrate.mjs');
const ROOT = join(PLUGIN, '..');

const t = (id, extra = {}) => ({
  id,
  title: `Task ${id}`,
  status: 'todo',
  isReady: true,
  openQuestions: 0,
  position: 0,
  priority: 'p2',
  ...extra,
});

describe('groupOf / planWave', () => {
  it('sorts tickets into the launch groups', () => {
    expect(groupOf(t('a'))).toBe('ready');
    expect(groupOf(t('a', { status: 'in_progress', assignedAgentId: 'x' }))).toBe('running');
    expect(groupOf(t('a', { status: 'in_progress', assignedAgentId: 'x', orphaned: true }))).toBe('stale');
    expect(groupOf(t('a', { assignedAgentId: 'x' }))).toBe('held');
    expect(groupOf(t('a', { assignedAgentId: 'x', orphaned: true }))).toBe('ready');
    expect(groupOf(t('a', { isReady: false, blockedBy: ['b'] }))).toBe('waiting');
    expect(groupOf(t('a', { openQuestions: 2 }))).toBe('needsInput');
    expect(groupOf(t('a', { status: 'blocked' }))).toBe('blocked');
    expect(groupOf(t('a', { childCounts: { total: 3, done: 1 } }))).toBe('epics');
    expect(groupOf(t('a', { status: 'done', childCounts: { total: 3, done: 3 } }))).toBe('finished');
    expect(groupOf(t('a', { status: 'in_review' }))).toBe('finished');
  });

  it('fills the free slots in priority, then board order, capped by the batch only when one is given', () => {
    const tasks = [
      t('r1', { status: 'in_progress', assignedAgentId: 'x' }),
      t('low', { priority: 'p3', position: 1 }),
      t('b', { position: 5 }),
      t('a', { position: 2 }),
      t('urgent', { priority: 'p0', position: 9 }),
    ];
    const plan = planWave(tasks, { max: 3 });
    expect(plan.running).toBe(1);
    expect(plan.slots).toBe(2);
    expect(plan.launch.map((x) => x.id)).toEqual(['urgent', 'a']);
    expect(plan.groups.ready.map((x) => x.id)).toEqual(['urgent', 'a', 'b', 'low']);
    expect(planWave(tasks, { max: 20, batch: 2 }).launch).toHaveLength(2);
    expect(planWave(tasks, { max: 3, running: 3 }).launch).toHaveLength(0);
    expect(planWave(tasks, { max: 3, running: 0 }).launch).toHaveLength(3);
    expect(planWave([], {}).slots).toBe(DEFAULT_MAX);
    const many = Array.from({ length: 14 }, (_, i) => t(`r${i}`, { position: i }));
    expect(planWave(many).launch).toHaveLength(14);
    expect(planWave(many, { max: 12 }).launch).toHaveLength(12);
    expect(renderStatus(planWave(many), 's')).toContain('(all in one message)');
    expect(renderStatus(planWave(many, { batch: 3 }), 's')).toContain('(at most 3 per message)');
  });

  it('defaults: 15 live orchestrators, no per-message cap, harness cap 20, the shared lock file', () => {
    expect(DEFAULT_MAX).toBe(15);
    expect(DEFAULT_BATCH).toBeNull();
    expect(HARNESS_SUBAGENT_CAP).toBe(20);
    expect(DEFAULT_LOCK).toBe('/tmp/awm-merge-deploy.lock');
  });

  it('renders the status with blockers, open questions and the consolidation hint', () => {
    const tasks = [
      t('d', { status: 'done' }),
      t('w', { isReady: false, blockedBy: ['d', 'x'] }),
      t('q', { openQuestions: 1 }),
    ];
    const text = renderStatus(planWave(tasks, { max: 2 }), 'milestone "v1"');
    expect(text).toContain('# Orchestration status: milestone "v1"');
    expect(text).toContain('waits on `x`');
    expect(text).not.toContain('waits on `d`');
    expect(text).toContain('1 open question(s)');
    expect(text).toContain('next launch: none');
    expect(renderStatus(planWave([t('d', { status: 'done' })]), 's')).toContain('run the consolidation step');
  });
});

describe('agentKindOf / opus guard / one owner', () => {
  const subs = (...xs) => xs.map(([estimate, model], i) => ({ id: `s${i}`, estimate, model: model ?? null }));
  it('flat for 0-2 subtasks, for 3+ only when all are S and none is opus; nested otherwise', () => {
    expect(agentKindOf(t('a', { subtasks: [] }))).toBe('flat');
    expect(agentKindOf(t('a', { subtasks: subs(['M']) }))).toBe('flat');
    expect(agentKindOf(t('a', { subtasks: subs(['L'], ['M']) }))).toBe('flat');
    expect(agentKindOf(t('a', { subtasks: subs(['S'], ['S'], ['S']) }))).toBe('flat');
    expect(agentKindOf(t('a', { subtasks: subs(['S'], ['S'], ['M']) }))).toBe('nested');
    expect(agentKindOf(t('a', { subtasks: subs(['S', 'opus']) }))).toBe('nested');
    expect(agentKindOf(t('a', { subtasks: subs(['S'], ['S'], ['S'], ['S']) }))).toBe('flat');
  });
  it('list items: counts only (estimates unknown = not all S); override wins', () => {
    expect(agentKindOf(t('a', { subtaskCounts: { total: 1 } }))).toBe('flat');
    expect(agentKindOf(t('a', { subtaskCounts: { total: 2 } }))).toBe('flat');
    expect(agentKindOf(t('a', { subtaskCounts: { total: 3 } }))).toBe('nested');
    expect(agentKindOf(t('a', { subtaskCounts: { total: 1 }, subtaskModels: { opus: 1 } }))).toBe('nested');
    expect(agentKindOf(t('a'))).toBe('flat');
    expect(agentKindOf(t('a', { subtaskCounts: { total: 9 } }), 'flat')).toBe('flat');
    expect(agentKindOf(t('a'), 'nested')).toBe('nested');
  });
  it('a ticket with an in-progress step or an assignee is never ready', () => {
    expect(groupOf(t('a', { subtaskCounts: { total: 2, in_progress: 1 } }))).toBe('held');
    expect(groupOf(t('a', { subtaskCounts: { total: 2, in_progress: 0 } }))).toBe('ready');
    const plan = planWave([t('a', { subtaskCounts: { total: 2, in_progress: 1 } }), t('b')], { max: 5 });
    expect(plan.launch.map((x) => x.id)).toEqual(['b']);
  });
  it('opus guard: 5 are fine, the 6th nested ticket is held; flat ones and confirm / sonnet pass', () => {
    expect(OPUS_WARN_LIMIT).toBe(5);
    const nested = (n) => Array.from({ length: n }, (_, i) => ({ id: `n${i}`, kind: 'nested' }));
    expect(applyOpusGuard({ launch: nested(5) })).toMatchObject({ heldForOpus: [], opusWarning: null });
    const six = applyOpusGuard({ launch: [...nested(6), { id: 'f', kind: 'flat' }] });
    expect(six.launch.map((x) => x.id)).toEqual(['n0', 'n1', 'n2', 'n3', 'n4', 'f']);
    expect(six.heldForOpus).toEqual(['n5']);
    expect(six.opusWarning).toContain('--confirm-opus');
    const running = applyOpusGuard({ launch: nested(3), runningKinds: ['nested', 'nested', 'nested', 'flat'] });
    expect(running.launch).toHaveLength(2);
    expect(running.heldForOpus).toEqual(['n2']);
    expect(applyOpusGuard({ launch: nested(6), confirm: true }).heldForOpus).toEqual([]);
    expect(applyOpusGuard({ launch: nested(6), model: 'sonnet' }).heldForOpus).toEqual([]);
  });
});

describe('helpers', () => {
  it('parseTaskIds, positiveInt, findMilestone', () => {
    expect(parseTaskIds('a, b c,,a')).toEqual(['a', 'b', 'c']);
    expect(positiveInt(undefined, 'max', 15)).toBe(15);
    expect(positiveInt('4', 'max', 15)).toBe(4);
    expect(() => positiveInt('0', 'max', 15)).toThrow(/--max must be/);
    expect(() => positiveInt('x', 'batch', 8)).toThrow(/--batch must be/);
    const ms = [{ id: 'm1', name: 'Features One' }];
    expect(findMilestone(ms, 'features one')).toBe(ms[0]);
    expect(findMilestone(ms, 'm1')).toBe(ms[0]);
    expect(findMilestone(ms, 'nope')).toBeUndefined();
  });

  it('buildPrompt: the delegate marker first, the brief path, the marker-wins rule', () => {
    const text = buildPrompt({
      task: { id: 't1', title: 'Due "dates"' },
      briefPath: '/tmp/s p/brief.md',
      branch: 'feat/t1',
    });
    expect(text.split('\n')[0]).toBe('AWM-Delegate: task=t1 role=implementer');
    expect(parseDelegateMarker(text)).toEqual({ taskId: 't1', subtaskId: null, role: 'implementer' });
    expect(text).toContain(`AWM task #t1 "Due 'dates'"`);
    expect(text).toContain('cat "/tmp/s p/brief.md"');
    expect(text).toContain('claim_task t1');
    expect(text).toContain('on branch `feat/t1`');
    expect(text).toContain('the id on that first line is the right one');
    expect(text).not.toContain('\r');
    expect(() => buildPrompt({ task: { id: 't1', title: 'x' }, briefPath: ' ' })).toThrow(/brief path/);
  });

  it('buildPrompt inlines the context; flat = owns the whole task, nested = orchestrator', () => {
    const detail = {
      id: 't1',
      title: 'Due dates',
      description: 'Add due dates.\n'.concat('x'.repeat(7000)),
      criteria: [{ id: 'c1', text: 'Shows a badge', done: false }],
      subtasks: [{ id: 's1', status: 'todo', estimate: 'S', model: 'sonnet', title: 'Schema', notes: 'n'.repeat(500) }],
      questions: [{ question: 'Which colour?', answer: 'Red', status: 'answered' }],
    };
    const dod = [{ id: 'd1', text: 'Tests pass' }];
    const flat = buildPrompt({ task: detail, briefPath: '/b.md', kind: 'flat', detail, dod });
    expect(flat.split('\n')[0]).toBe('AWM-Delegate: task=t1 role=implementer');
    expect(flat).toContain('Add due dates.');
    expect(flat).toContain('... (truncated, get_task for the rest)');
    expect(flat).toContain('- d1: Tests pass');
    expect(flat).toContain('- c1: Shows a badge [open]');
    expect(flat).toContain('- s1 [todo, estimate S, model sonnet] Schema - notes: ');
    expect(flat).not.toContain('n'.repeat(400));
    expect(flat).toContain('Which colour? -> Red');
    expect(flat).toContain('owns this whole task: no subagents');
    expect(flat).toContain('do not re-read the task with get_task');
    const nested = buildPrompt({ task: detail, briefPath: '/b.md', kind: 'nested', detail, dod });
    expect(nested).toContain('You are the task orchestrator');
    expect(nested).toContain('delegating each subtask to an awm:implementer');
    expect(nested).toContain('do not re-read the task with get_task');
  });

  it('briefSkeleton: the lock, merge, deploy from the worktree at origin/main, heartbeat and handoff', () => {
    const text = briefSkeleton({ scope: 'milestone "v1"', lock: '/tmp/l.lock', project: 'Demo' });
    expect(text).toContain('## Brief (task orchestrator, milestone "v1")');
    expect(text).toContain('awm-lock.mjs" acquire --agent <your agentId> --task <taskId> --owner "<ticket>"');
    expect(text).toContain('awm-lock.mjs" renew --agent <your agentId> --token <token>');
    expect(text).toContain('awm-lock.mjs" release --agent <your agentId> --token <token>');
    expect(text).toContain('board lease `merge-deploy`');
    expect(text).toContain('acquire_lease');
    expect(text).toContain('reserve_number');
    expect(text).toContain('`superseded` = renumber');
    expect(text).toContain('the flock file `/tmp/l.lock`');
    expect(text).toContain('never delete it');
    expect(text).toContain('never use a noclobber');
    expect(text).toContain('`timeout: 600000`');
    expect(text).toContain('Each `acquire` call is your heartbeat while you wait');
    expect(text).toContain('One `add_note` for the whole merge cycle: the merged SHA and the health check result');
    expect(text).toContain('No heartbeat or progress notes');
    expect(text).toContain('No status broadcasts');
    // AWM-560: no status broadcasts and no lease / heartbeat bookkeeping notes.
    expect(text).not.toContain('"deploying <ticket>"');
    expect(text).not.toContain('`post_message` what was merged');
    expect(text).not.toContain('fits inside the lease');
    expect(text).not.toContain('`add_note` right before `acquire`');
    expect(text).not.toContain('still queued on the merge lock');
    expect(text).not.toMatch(/`add_note` with progress/);
    expect(text).toContain('INSIDE the lease at merge time');
    expect(text).toContain('then re-check the numbers on that freshly merged main');
    expect(text).not.toContain("bash -c '<steps>'");
    expect(text).toContain('git fetch origin && git merge origin/main');
    expect(text).toContain('gh pr merge <number or branch> --merge --delete-branch --repo <owner>/<repo>');
    expect(text).toContain('git branch -D <your branch>');
    expect(text).toContain('name its path in your final report');
    expect(text).toContain('git checkout --detach origin/main');
    expect(text).toContain('project "Demo"');
    expect(text).toContain('every 10 minutes');
    expect(text).toContain('summary {changed, files, remaining}');
    expect(text).toContain('TODO');
    expect(briefSkeleton()).toContain(`the flock file \`${DEFAULT_LOCK}\``);
  });
});

// ---------------------------------------------------------------------------
// awm-orchestrate.mjs as a child process
// ---------------------------------------------------------------------------

let server;
let fakeUrl;
let routes;
let requests;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    const handler = routes[`${req.method} ${req.url}`];
    const [status, json] = handler ? handler() : [404, { error: 'Not found' }];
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
  dir = mkdtempSync(join(tmpdir(), 'awm orchestrate ł-'));
  return () => rmSync(dir, { recursive: true, force: true });
});

function runOrchestrate(args, { url = fakeUrl } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: dir,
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

describe('awm-orchestrate.mjs', () => {
  const tasks = [
    t('run1', { status: 'in_progress', assignedAgentId: 'x', assignedAgent: { name: 'orch-1' } }),
    t('ready1', { position: 1 }),
    t('ready2', { position: 2 }),
    t('wait1', { isReady: false, blockedBy: ['run1'] }),
  ];
  const project = { id: 'p1', name: 'Demo' };

  function board() {
    routes['GET /api/projects'] = () => [200, [project]];
    routes['GET /api/projects/p1/milestones'] = () => [200, [{ id: 'm1', name: 'Features One' }]];
    routes['GET /api/projects/p1/tasks?includeArchived=true&milestone=m1'] = () => [200, tasks];
    routes['GET /api/projects/p1/tasks?includeArchived=true&parent=e1'] = () => [200, tasks.slice(1, 2)];
    routes['GET /api/projects/p1/tasks?includeArchived=true'] = () => [200, tasks];
    routes['GET /api/projects/p1'] = () => [200, { ...project, definitionOfDone: [{ id: 'd1', text: 'Tests pass' }] }];
    for (const x of tasks) routes[`GET /api/tasks/${x.id}?activityLimit=0`] = () => [200, detailOf(x)];
  }
  const detailOf = (x) => ({
    ...x,
    description: `Do ${x.id}`,
    criteria: [{ id: `c-${x.id}`, text: 'It works', done: false }],
    subtasks: x.fullSubtasks ?? [
      { id: `s-${x.id}`, title: 'Only step', status: 'todo', estimate: 'M', model: 'sonnet' },
    ],
    questions: [],
  });

  it('status: the groups of a milestone by name, read-only (GETs only)', async () => {
    board();
    const r = await runOrchestrate(['status', '--milestone', 'features one', '--project', 'demo', '--max', '2']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('# Orchestration status: milestone "Features One"');
    expect(r.stdout).toContain('Slots: 1 running of max 2, 1 free; next launch: `ready1`');
    expect(r.stdout).toContain('agent orch-1');
    expect(r.stdout).toContain('waits on `run1`');
    expect(requests.every((q) => q.method === 'GET')).toBe(true);
  });

  it('status --json; --parent and --tasks scopes', async () => {
    board();
    const j = await runOrchestrate(['status', '--milestone=m1', '--project=p1', '--json']);
    expect(j.code, j.stderr).toBe(0);
    const out = JSON.parse(j.stdout);
    expect(out.launch).toEqual(['ready1', 'ready2']);
    expect(out.counts).toMatchObject({ running: 1, ready: 2, waiting: 1 });
    expect(out.groups.waiting[0]).toMatchObject({ id: 'wait1', isReady: false, blockedBy: ['run1'] });
    const parent = await runOrchestrate(['status', '--parent', 'e1', '--project', 'p1', '--json']);
    expect(JSON.parse(parent.stdout).launch).toEqual(['ready1']);
    const list = await runOrchestrate(['status', '--tasks', 'wait1,ready2', '--project', 'p1', '--json']);
    expect(JSON.parse(list.stdout).launch).toEqual(['ready2']);
  });

  it('next: one prompt per free slot, marker first, brief path, --running and --batch', async () => {
    board();
    const r = await runOrchestrate([
      'next',
      '--milestone',
      'm1',
      '--project',
      'p1',
      '--brief',
      '/s/brief.md',
      '--branch-prefix',
      'feat/',
    ]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('2 prompt(s) for milestone "Features One"');
    expect(r.stdout).toContain('launch them all in one message');
    expect(r.stdout).toContain(
      '----- ready1 "Task ready1" (flat: subagent_type "awm:implementer", model "sonnet") -----\nAWM-Delegate: task=ready1 role=implementer',
    );
    expect(r.stdout).toContain('on branch `feat/ready2`');
    const j = await runOrchestrate([
      'next',
      '--milestone',
      'm1',
      '--project',
      'p1',
      '--brief',
      '/s/brief.md',
      '--batch',
      '1',
      '--json',
    ]);
    const out = JSON.parse(j.stdout);
    expect(out.prompts.map((p) => p.taskId)).toEqual(['ready1']);
    expect(out.waitingReady).toBe(1);
    expect(out.prompts[0]).toMatchObject({
      description: 'Implement ticket ready1',
      kind: 'flat',
      subagentType: 'awm:implementer',
      model: 'sonnet',
    });
    expect(out.prompts[0].prompt).toContain('Do ready1');
    expect(out.prompts[0].prompt).toContain('c-ready1: It works');
    expect(out.prompts[0].prompt).toContain('d1: Tests pass');
    expect(out.prompts[0].prompt).toContain('s-ready1 [todo, estimate M, model sonnet] Only step');
    expect(out.opusWarning).toBeNull();
    expect(parseDelegateMarker(out.prompts[0].prompt)).toMatchObject({ taskId: 'ready1', role: 'implementer' });
    const full = await runOrchestrate([
      'next',
      '--milestone',
      'm1',
      '--project',
      'p1',
      '--brief',
      '/s/b.md',
      '--max',
      '15',
      '--running',
      '15',
    ]);
    expect(full.code).toBe(0);
    expect(full.stdout).toContain('No ticket to launch');
  });

  it('next: a milestone of 1-subtask tickets launches only flat implementers; --kind nested forces orchestrators', async () => {
    board();
    const base = ['next', '--milestone', 'm1', '--project', 'p1', '--brief', '/b.md', '--json'];
    const out = JSON.parse((await runOrchestrate(base)).stdout);
    expect(out.prompts.map((p) => [p.kind, p.subagentType, p.model])).toEqual([
      ['flat', 'awm:implementer', 'sonnet'],
      ['flat', 'awm:implementer', 'sonnet'],
    ]);
    const nout = JSON.parse((await runOrchestrate([...base, '--kind', 'nested'])).stdout);
    expect(nout.prompts.map((p) => [p.kind, p.subagentType, p.model])).toEqual([
      ['nested', 'awm:orchestrator', 'opus'],
      ['nested', 'awm:orchestrator', 'opus'],
    ]);
    expect(nout.prompts[0].prompt).toContain('task orchestrator');
    const s = JSON.parse((await runOrchestrate([...base, '--kind', 'nested', '--model', 'sonnet'])).stdout);
    expect(s.prompts[0].model).toBe('sonnet');
  });

  it('next: --max above the harness cap is refused; an in-progress step keeps a ticket out of the launch', async () => {
    board();
    const r = await runOrchestrate(['next', '--milestone', 'm1', '--project', 'p1', '--brief', '/b.md', '--max', '21']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('harness cap of 20');
    tasks.push(t('busy', { position: 0, subtaskCounts: { total: 2, in_progress: 1 } }));
    try {
      board();
      const j = await runOrchestrate(['next', '--milestone', 'm1', '--project', 'p1', '--brief', '/b.md', '--json']);
      expect(JSON.parse(j.stdout).prompts.map((p) => p.taskId)).toEqual(['ready1', 'ready2']);
    } finally {
      tasks.pop();
    }
  });

  it('next: the 6th nested ticket is held without --confirm-opus (flat ones still go out)', async () => {
    const nestedFull = [
      { id: 'a', title: 'A', status: 'todo', estimate: 'M', model: 'sonnet' },
      { id: 'b', title: 'B', status: 'todo', estimate: 'M', model: 'sonnet' },
      { id: 'c', title: 'C', status: 'todo', estimate: 'L', model: 'sonnet' },
    ];
    tasks.push(...Array.from({ length: 6 }, (_, i) => t(`n${i}`, { position: 10 + i, fullSubtasks: nestedFull })));
    try {
      board();
      const args = ['next', '--milestone', 'm1', '--project', 'p1', '--brief', '/b.md'];
      const out = JSON.parse((await runOrchestrate([...args, '--json'])).stdout);
      expect(out.heldForOpus).toEqual(['n5']);
      expect(out.opusWarning).toContain('--confirm-opus');
      expect(out.prompts.map((p) => p.taskId)).toEqual(['ready1', 'ready2', 'n0', 'n1', 'n2', 'n3', 'n4']);
      const text = await runOrchestrate(args);
      expect(text.stdout).toContain('Warning: 6 opus agents');
      const ok = JSON.parse((await runOrchestrate([...args, '--confirm-opus', '--json'])).stdout);
      expect(ok.heldForOpus).toEqual([]);
      expect(ok.opusWarning).toBeNull();
      expect(ok.prompts).toHaveLength(8);
    } finally {
      tasks.length = 4;
    }
  });

  it('brief: the skeleton without any request', async () => {
    const r = await runOrchestrate(['brief', '--milestone', 'v1', '--lock', '/tmp/x.lock']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('## Brief (task orchestrator, milestone "v1")');
    expect(r.stdout).toContain('the flock file `/tmp/x.lock`');
    expect(requests).toHaveLength(0);
  });

  it('usage errors (exit 1) and an unreachable server (exit 2)', async () => {
    board();
    for (const args of [
      [],
      ['go'],
      ['status', '--project', 'p1'],
      ['status', '--milestone', 'm1', '--tasks', 'a', '--project', 'p1'],
      ['status', '--milestone', 'm1', '--project', 'p1', '--max', '0'],
      ['next', '--milestone', 'm1', '--project', 'p1'],
      ['brief', '--milestone', 'a', '--scope', 'b'],
    ]) {
      const r = await runOrchestrate(args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.stderr).toContain('usage: node awm-orchestrate.mjs status');
    }
    const unknownMs = await runOrchestrate(['status', '--milestone', 'nope', '--project', 'p1']);
    expect(unknownMs.code).toBe(1);
    expect(unknownMs.stderr).toContain('unknown milestone nope');
    const unknownTask = await runOrchestrate(['status', '--tasks', 'zz', '--project', 'p1']);
    expect(unknownTask.code).toBe(1);
    expect(unknownTask.stderr).toContain('not a live task of project Demo: zz');
    const noProject = await runOrchestrate(['status', '--milestone', 'm1']);
    expect(noProject.code).toBe(1);
    expect(noProject.stderr).toContain('pass --project');
    const down = await runOrchestrate(['status', '--milestone', 'm1', '--project', 'p1'], {
      url: 'http://127.0.0.1:1',
    });
    expect(down.code).toBe(2);
    expect(down.stderr).toContain('(AWM at http://127.0.0.1:1)');
  });
});

describe('awm-orchestrate skill', () => {
  const text = readFileSync(join(PLUGIN, 'skills', 'awm-orchestrate', 'SKILL.md'), 'utf8');

  it('has the frontmatter, LF endings and the trigger phrases', () => {
    expect(text).toMatch(/^---\nname: awm-orchestrate\ndescription: This skill should be used when .+\n---\n/);
    expect(text).not.toContain('\r');
    for (const phrase of ['awm orchestrate', 'run the milestone', 'orchestrate these tasks'])
      expect(text).toContain(`"${phrase}"`);
  });

  it('documents the script, the launch rules, the lock, the loop and the consolidation; no protocol number', () => {
    expect(text).toContain('awm-orchestrate.mjs" brief');
    expect(text).toContain('awm-orchestrate.mjs" status');
    expect(text).toContain('awm-orchestrate.mjs" next');
    expect(text).toContain('awm-doc.mjs');
    expect(text).toContain('`awm:orchestrator`');
    expect(text).toContain('isolation: "worktree"');
    expect(text).toContain('all free slots in one message');
    expect(text).not.toContain('at most 8');
    expect(text).toContain('20');
    expect(text).toContain('flock');
    expect(text).toContain('awm-lock.mjs');
    expect(text).toContain('never delete that file');
    expect(text).toContain('noclobber');
    expect(text).toContain('release --token');
    expect(text).toContain('origin/main');
    expect(text).toContain('first line');
    expect(text).toContain('10 minutes');
    expect(text).toContain('`timeout: 600000`');
    expect(text).toContain('one heartbeat per retry');
    expect(text).toContain('INSIDE the lease');
    expect(text).toContain('create_tasks');
    expect(text).toContain('/api/health');
    expect(text).not.toMatch(/protocolVersion|protocol (v|version )?\d/i);
  });

  it('documents flat vs nested, subagent_type / model from the JSON, the opus guard and one owner per ticket', () => {
    expect(text).toContain('`awm:implementer`');
    expect(text).toContain('`subagentType`');
    expect(text).toContain('--confirm-opus');
    expect(text).toContain('--kind');
    expect(text).toContain('ask the user');
    expect(text).toContain('never');
  });
});

describe('plugin manifests list awm-orchestrate', () => {
  it('plugin.json, marketplace.json and the plugin README name the skill and the script', () => {
    const pluginJson = readFileSync(join(PLUGIN, '.claude-plugin', 'plugin.json'), 'utf8');
    const marketplace = readFileSync(join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8');
    const readme = readFileSync(join(PLUGIN, 'README.md'), 'utf8');
    expect(pluginJson).toContain('awm-orchestrate');
    expect(marketplace).toContain('awm-orchestrate');
    expect(readme).toContain('/awm:awm-orchestrate');
    expect(readme).toContain('awm-orchestrate.mjs');
    expect(readme).toContain('`awm-lock.mjs`');
  });
});
