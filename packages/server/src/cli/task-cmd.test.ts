import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectWithCounts, TaskDetail, TaskWithCounts } from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';
import { type CliContext, CliError, createApi, resolveBaseUrl, resolveToken } from './client.js';
import { pickProject, resolveProject, resolveTask } from './resolve.js';
import { runStatus } from './status-cmd.js';
import {
  inferImportSource,
  runCliCommand,
  taskClaim,
  taskDone,
  taskImport,
  taskList,
  taskMigrate,
  taskNote,
  taskRelease,
  taskShow,
} from './task-cmd.js';

let app: Hono;
let services: Services;
let close: () => void;
/** Every request the CLI sent: `METHOD path` plus the agent header. */
let sent: Array<{ method: string; path: string; agent: string | null; body: unknown }>;

beforeEach(() => {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  services = createServices(db, bus);
  app = createApp({
    services,
    bus,
    mcp: createMcpHandler(services),
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
  });
  sent = [];
  close = () => sqlite.close();
});
afterEach(() => close());

interface Captured {
  ctx: CliContext;
  out: () => string;
  err: () => string;
}

/** A CLI context whose fetch goes through `app.request` (no network). */
function cli(
  opts: {
    cwd?: string;
    env?: Record<string, string>;
    stdin?: string;
    offline?: boolean;
    platform?: NodeJS.Platform;
  } = {},
): Captured {
  let out = '';
  let err = '';
  const ctx: CliContext = {
    fetch: async (url, init = {}) => {
      if (opts.offline) throw new TypeError('fetch failed');
      const u = new URL(url);
      const headers = new Headers(init.headers);
      headers.set('host', u.host);
      sent.push({
        method: init.method ?? 'GET',
        path: u.pathname + u.search,
        agent: headers.get('x-awm-agent-id'),
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return app.request(url, { ...init, headers });
    },
    cwd: opts.cwd ?? '/work/elsewhere',
    env: { AWM_HOME: '/nonexistent-awm-home', ...opts.env },
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
    readStdin: async () => opts.stdin ?? '',
    columns: 200,
    platform: opts.platform ?? 'linux',
  };
  return { ctx, out: () => out, err: () => err };
}

const writes = () => sent.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`);

/** Project `demo` (rootPath /work/demo) with tasks, plus an agent. */
function seed() {
  const project = services.projects.create({ name: 'demo', rootPath: '/work/demo' });
  const todo = services.tasks.create({ projectId: project.id, title: 'Todo task', subtasks: ['a', 'b'] });
  const doing = services.tasks.create({ projectId: project.id, title: 'Doing task', status: 'in_progress' });
  const blocked = services.tasks.create({ projectId: project.id, title: 'Blocked task', status: 'blocked' });
  const done = services.tasks.create({ projectId: project.id, title: 'Done task', status: 'done' });
  const { agent } = services.agents.register({ name: 'cli-agent', project: 'demo' });
  return { project, todo, doing, blocked, done, agent };
}

const proj = (over: Partial<ProjectWithCounts>): ProjectWithCounts =>
  ({
    id: 'p',
    name: 'p',
    rootPath: null,
    rootPaths: [],
    taskCounts: { total: 0, todo: 0, in_progress: 0, done: 0, blocked: 0 },
    ...over,
  }) as ProjectWithCounts;

describe('resolveBaseUrl', () => {
  it('precedence --url > AWM_URL > AWM_PORT default, strips trailing slash and /mcp', () => {
    expect(resolveBaseUrl({}, {})).toBe('http://127.0.0.1:4000');
    expect(resolveBaseUrl({}, { AWM_PORT: '4100' })).toBe('http://127.0.0.1:4100');
    expect(resolveBaseUrl({}, { AWM_URL: 'http://127.0.0.1:5000/mcp', AWM_PORT: '4100' })).toBe(
      'http://127.0.0.1:5000',
    );
    expect(resolveBaseUrl({ url: 'http://h:1/' }, { AWM_URL: 'http://x' })).toBe('http://h:1');
  });
});

describe('project resolution', () => {
  const a = proj({ id: 'a', name: 'outer', rootPath: '/work/repo' });
  const b = proj({ id: 'b', name: 'inner', rootPath: '/work/repo/packages/web/' });
  const c = proj({ id: 'c', name: 'Pkg', rootPath: null });

  it('resolveProject matches by rootPath ancestor before folder name', () => {
    const env = {};
    expect(pickProject([a, b, c], { cwd: '/work/repo/packages/web/src', env })?.id).toBe('b');
    expect(pickProject([a, b, c], { cwd: '/work/repo/packages', env })?.id).toBe('a');
    expect(pickProject([a, b, c], { cwd: '/work/repo', env })?.id).toBe('a');
    // a sibling with a common string prefix is not an ancestor
    expect(pickProject([a], { cwd: '/work/repo2', env })).toBeUndefined();
    // folder name fallback (case-insensitive), only when no rootPath matches
    expect(pickProject([a, b, c], { cwd: '/elsewhere/pkg', env })?.id).toBe('c');
    expect(pickProject([proj({ id: 'd', name: 'repo', rootPath: '/other' }), a], { cwd: '/work/repo', env })?.id).toBe(
      'a',
    );
  });

  it('normalises Windows paths case-insensitively', () => {
    const w = proj({ id: 'w', name: 'win', rootPath: 'C:\\Users\\Me\\Repo' });
    expect(pickProject([w], { cwd: 'c:/users/me/repo/src', env: {}, platform: 'win32' })?.id).toBe('w');
  });

  it('matches any of the project roots (another OS sharing the DB)', () => {
    const dual = proj({ id: 'd', name: 'dual', rootPath: 'C:\\Users\\me\\repo', rootPaths: ['/home/me/repo'] });
    expect(pickProject([dual], { cwd: '/home/me/repo/src', env: {}, platform: 'linux' })?.id).toBe('d');
    expect(pickProject([dual], { cwd: 'c:/users/me/repo', env: {}, platform: 'win32' })?.id).toBe('d');
    // the longest root wins across projects and roots
    const inner = proj({ id: 'i', name: 'inner', rootPath: '/home/me/repo/pkg' });
    expect(pickProject([dual, inner], { cwd: '/home/me/repo/pkg/x', env: {}, platform: 'linux' })?.id).toBe('i');
  });

  it('--project / AWM_PROJECT match id or name case-insensitively and win over cwd', () => {
    expect(pickProject([a, b], { cwd: '/work/repo', env: {} }, 'INNER')?.id).toBe('b');
    expect(pickProject([a, b], { cwd: '/work/repo', env: { AWM_PROJECT: 'b' } })?.id).toBe('b');
    expect(pickProject([a, b], { cwd: '/work/repo', env: { AWM_PROJECT: 'nope' } })).toBeUndefined();
  });

  it('pickProject matches the origin remote after the root path and before the folder name', () => {
    const env = {};
    const gh = proj({ id: 'g', name: 'other-name', rootPath: '/elsewhere', repoUrl: 'https://github.com/Acme/Widget' });
    const folder = proj({ id: 'f', name: 'widget', rootPath: null });
    const origin = 'git@github.com:acme/widget.git';
    expect(pickProject([folder, gh], { cwd: '/x/widget', env, originUrl: origin })?.id).toBe('g');
    expect(
      pickProject([folder, gh], { cwd: '/x/widget', env, originUrl: 'https://github.com/acme/widget.git' })?.id,
    ).toBe('g');
    // root-path match beats origin
    const rooted = proj({ id: 'r', name: 'rooted', rootPath: '/x/widget' });
    expect(pickProject([gh, rooted], { cwd: '/x/widget/src', env, originUrl: origin })?.id).toBe('r');
    // no origin or a different repo: folder name as before
    expect(pickProject([folder, gh], { cwd: '/x/widget', env })?.id).toBe('f');
    expect(pickProject([folder, gh], { cwd: '/x/widget', env, originUrl: 'git@github.com:acme/else.git' })?.id).toBe(
      'f',
    );
  });

  it('resolveProject asks git for the origin only when no root matched', async () => {
    const gh = proj({ id: 'g', name: 'other-name', rootPath: '/elsewhere', repoUrl: 'https://github.com/acme/widget' });
    const api = { call: async () => [gh] } as never;
    const calls: string[] = [];
    const base = {
      cwd: '/x/widget',
      env: {},
      gitOriginUrl: async (c: string) => (calls.push(c), 'git@github.com:acme/widget.git'),
    } as never;
    expect((await resolveProject(base, api))?.id).toBe('g');
    expect(calls).toEqual(['/x/widget']);
    const rooted = { ...(base as object), cwd: '/elsewhere/sub' } as never;
    await resolveProject(rooted, api);
    expect(calls).toEqual(['/x/widget']);
  });

  it('resolveProject errors with known project names when nothing matches', async () => {
    seed();
    services.projects.create({ name: 'other' });
    const { ctx, err } = cli({ cwd: '/somewhere/unrelated' });
    expect(await runCliCommand(ctx, () => taskList(ctx, {}))).toBe(1);
    expect(err()).toBe('No AWM project for /somewhere/unrelated; pass --project <name>. Known: demo, other\n');
    const unknown = cli();
    expect(await runCliCommand(unknown.ctx, () => taskList(unknown.ctx, { project: 'zzz' }))).toBe(1);
    expect(unknown.err()).toContain('Unknown AWM project "zzz". Known: demo, other');
    expect(services.projects.list()).toHaveLength(2); // never creates one
  });
});

describe('resolveTask', () => {
  it('resolves a unique prefix and rejects ambiguous / too-short prefixes', async () => {
    const { project, todo } = seed();
    const { ctx } = cli();
    const api = createApi(ctx, {});
    const p = async () => services.projects.list().find((x) => x.id === project.id)!;
    expect((await resolveTask(api, todo.id.slice(0, 6), p)).id).toBe(todo.id);
    // full id: looked up directly, any project
    expect((await resolveTask(api, todo.id, async () => Promise.reject(new Error('unused')))).id).toBe(todo.id);
    // a task key (any case): looked up directly, any project
    const key = services.tasks.get(todo.id)!.key!;
    expect((await resolveTask(api, key.toLowerCase(), async () => Promise.reject(new Error('unused')))).id).toBe(
      todo.id,
    );
    await expect(resolveTask(api, 'abc', p)).rejects.toThrow('need at least 4 characters');
    await expect(resolveTask(api, '~~~~', p)).rejects.toThrow(
      'Task not found: no task id in project demo starts with "~~~~"',
    );

    // ambiguity: a stub API returning two ids with the same prefix
    const shared = 'Zz9Q';
    const fake = (ids: string[]) =>
      createApi({ ...ctx, fetch: async () => new Response(JSON.stringify(ids.map((id) => ({ id })))) }, {});
    await expect(resolveTask(fake([`${shared}aaaaaaaa`, `${shared}bbbbbbbb`]), shared, p)).rejects.toThrow(
      `Ambiguous id "${shared}": ${shared}aaaaaaaa, ${shared}bbbbbbbb`,
    );
  });
});

describe('awm task', () => {
  it('task list defaults to open tasks; --all and --status override; --json is raw', async () => {
    seed();
    const c = cli({ cwd: '/work/demo/src' });
    expect(await runCliCommand(c.ctx, () => taskList(c.ctx, {}))).toBe(0);
    const lines = c.out().trimEnd().split('\n');
    expect(lines[0]).toBe('project demo (3 tasks)');
    expect(lines.slice(1).map((l) => l.split(/\s{2,}/)[2])).toEqual(['todo', 'in_progress', 'blocked']);
    expect(lines[1]).toMatch(/^DEM-\d +\S{8} {2}todo +0\/2 {2}- +Todo task$/);
    expect(sent[sent.length - 1]!.path).toMatch(/status=todo%2Cin_progress%2Cblocked$/);

    const all = cli({ cwd: '/work/demo' });
    await taskList(all.ctx, { all: true });
    expect(all.out()).toContain('project demo (4 tasks)');
    expect(all.out()).toContain('Done task');

    const st = cli({ cwd: '/work/demo' });
    await taskList(st.ctx, { status: 'done', json: true });
    const raw = JSON.parse(st.out()) as TaskWithCounts[];
    expect(raw.map((t) => t.title)).toEqual(['Done task']);
    expect(raw[0]!.subtaskCounts).toBeDefined();

    const empty = cli({ env: { AWM_PROJECT: 'demo' } });
    services.projects.create({ name: 'blank' });
    await taskList(empty.ctx, { project: 'blank' });
    expect(empty.out()).toBe('No open tasks.\n');
  });

  it('task show prints the detail; --json is the TaskDetail', async () => {
    const { todo } = seed();
    services.tasks.addNote(todo.id, { text: 'first line\nsecond line' });
    const c = cli({ cwd: '/work/demo' });
    await taskShow(c.ctx, todo.id.slice(0, 5), {});
    expect(c.out()).toMatch(new RegExp(`^DEM-\\d  ${todo.id}  todo  Todo task`));
    expect(c.out()).toMatch(/Subtasks:\n {2}\[ \] \S+ {2}a\n {2}\[ \] \S+ {2}b/);
    expect(c.out()).toMatch(/Note entries:\n {2}\[\S+\] human: first line second line/);
    const j = cli({ cwd: '/work/demo' });
    await taskShow(j.ctx, todo.id, { json: true });
    expect((JSON.parse(j.out()) as TaskDetail).subtasks).toHaveLength(2);
  });

  it('task claim as agent calls POST claim and sends x-awm-agent-id', async () => {
    const { todo, agent } = seed();
    const c = cli({ cwd: '/work/demo', env: { AWM_AGENT_ID: agent.id } });
    expect(await runCliCommand(c.ctx, () => taskClaim(c.ctx, todo.id.slice(0, 6), {}))).toBe(0);
    expect(c.out()).toBe(`claimed ${todo.id.slice(0, 8)} "Todo task"\n`);
    expect(writes()).toEqual([`POST /api/tasks/${todo.id}/claim`]);
    expect(sent.every((r) => r.agent === agent.id)).toBe(true);
    expect(services.tasks.get(todo.id)).toMatchObject({ status: 'in_progress', assignedAgentId: agent.id });

    // a second, live agent gets the server's 409 text
    const { agent: other } = services.agents.register({ name: 'other', project: 'demo' });
    const o = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(o.ctx, () => taskClaim(o.ctx, todo.id, { agent: other.id }))).toBe(1);
    expect(o.err()).toMatch(/^Task is held by cli-agent \(last seen .+\)\n$/);
  });

  it('task claim prints the wipWarning on its own line when the agent exceeds the WIP limit', async () => {
    const { project, todo, doing, agent } = seed();
    services.tasks.claim(doing.id, agent.id);
    services.projects.update(project.id, { wipLimit: 1 });
    const c = cli({ cwd: '/work/demo', env: { AWM_AGENT_ID: agent.id } });
    expect(await runCliCommand(c.ctx, () => taskClaim(c.ctx, todo.id, {}))).toBe(0);
    expect(c.out()).toBe(
      `claimed ${todo.id.slice(0, 8)} "Todo task"\n` +
        `WIP limit exceeded: you now have 2 tasks in progress (limit 1): #${todo.id} 'Todo task', #${doing.id} 'Doing task'. ` +
        'Finish or release_task one before taking more.\n',
    );
    expect(services.tasks.get(todo.id)).toMatchObject({ status: 'in_progress', assignedAgentId: agent.id });
  });

  it('task claim as human sets in_progress without assignee and refuses done/blocked', async () => {
    const { todo, blocked, done } = seed();
    const c = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(c.ctx, () => taskClaim(c.ctx, todo.id, {}))).toBe(0);
    expect(c.out()).toBe(
      `started ${todo.id.slice(0, 8)} "Todo task" (unassigned; set AWM_AGENT_ID to claim as an agent)\n`,
    );
    expect(writes()).toEqual([`PATCH /api/tasks/${todo.id}`]);
    expect(services.tasks.get(todo.id)).toMatchObject({ status: 'in_progress', assignedAgentId: null });

    sent = [];
    const b = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(b.ctx, () => taskClaim(b.ctx, blocked.id, {}))).toBe(1);
    expect(b.err()).toBe('Task is blocked; set it to todo or in_progress first\n');
    const d = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(d.ctx, () => taskClaim(d.ctx, done.id, {}))).toBe(1);
    expect(d.err()).toBe('Task is done\n');
    expect(writes()).toEqual([]);
  });

  it('task release requires an agent id', async () => {
    const { todo, agent } = seed();
    const h = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(h.ctx, () => taskRelease(h.ctx, todo.id, {}))).toBe(2);
    expect(h.err()).toContain('release needs an agent id (--agent / AWM_AGENT_ID)');
    expect(sent).toEqual([]);

    services.tasks.claim(todo.id, agent.id);
    const a = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(a.ctx, () => taskRelease(a.ctx, todo.id, { agent: agent.id, note: 'bye' }))).toBe(0);
    expect(a.out()).toBe(`released ${todo.id.slice(0, 8)} (todo)\n`);
    expect(sent.at(-1)).toMatchObject({
      method: 'POST',
      path: `/api/tasks/${todo.id}/release`,
      agent: agent.id,
      body: { note: 'bye' },
    });
    expect(services.tasks.get(todo.id)).toMatchObject({ status: 'todo', assignedAgentId: null });
    expect(services.tasks.get(todo.id)!.noteEntries.map((e) => e.body)).toEqual(['bye']);
  });

  it('task done writes note first then status, warns on open subtasks, is idempotent on done', async () => {
    const { todo, done } = seed();
    const c = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(c.ctx, () => taskDone(c.ctx, todo.id, { note: 'finished' }))).toBe(0);
    expect(writes()).toEqual([`POST /api/tasks/${todo.id}/notes`, `PATCH /api/tasks/${todo.id}`]);
    expect(c.out()).toBe(`done ${todo.id.slice(0, 8)} "Todo task"\n`);
    expect(c.err()).toBe('warning: 2 subtasks still open\n');
    expect(services.tasks.get(todo.id)).toMatchObject({ status: 'done' });
    expect(services.tasks.get(todo.id)!.noteEntries.map((e) => e.body)).toEqual(['finished']);

    sent = [];
    const again = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(again.ctx, () => taskDone(again.ctx, done.id, { note: 'x' }))).toBe(0);
    expect(again.out()).toBe(`already done ${done.id.slice(0, 8)}\n`);
    expect(writes()).toEqual([]);
  });

  it('task note appends to task and to a subtask; reads stdin for "-"', async () => {
    const { todo, agent } = seed();
    const detail = services.tasks.get(todo.id)!;
    const c = cli({ cwd: '/work/demo', env: { AWM_AGENT_ID: agent.id } });
    expect(await runCliCommand(c.ctx, () => taskNote(c.ctx, todo.id, 'plain note', {}))).toBe(0);
    expect(c.out()).toBe(`noted ${todo.id.slice(0, 8)}\n`);
    expect(services.tasks.get(todo.id)!.noteEntries.map((e) => e.body)).toEqual(['plain note']);
    expect(services.tasks.get(todo.id)!.activity[0]).toMatchObject({ type: 'note.added', agentName: 'cli-agent' });

    const sub = detail.subtasks[0]!;
    const s = cli({ cwd: '/work/demo', stdin: 'multi\nline "quoted"\n' });
    expect(await runCliCommand(s.ctx, () => taskNote(s.ctx, todo.id, '-', { subtask: sub.id }))).toBe(0);
    expect(sent.at(-1)!.body).toEqual({ text: 'multi\nline "quoted"', subtaskId: sub.id });
    expect(services.tasks.get(todo.id)!.noteEntries.at(-1)).toMatchObject({
      body: 'multi\nline "quoted"',
      subtaskId: sub.id,
    });

    const e = cli({ cwd: '/work/demo', stdin: '  \n' });
    expect(await runCliCommand(e.ctx, () => taskNote(e.ctx, todo.id, '-', {}))).toBe(2);
    expect(e.err()).toBe('Note text is empty\n');

    const bad = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(bad.ctx, () => taskNote(bad.ctx, todo.id, 'x', { subtask: 'nope' }))).toBe(1);
    expect(bad.err()).toMatch(/not found/i);
  });

  it('unreachable server -> exit code 2 with hint; HTTP error -> server message, exit 1', async () => {
    const off = cli({ offline: true, env: { AWM_URL: 'http://127.0.0.1:4999/mcp' } });
    expect(await runCliCommand(off.ctx, () => taskList(off.ctx, {}))).toBe(2);
    expect(off.err()).toBe('AWM server not reachable at http://127.0.0.1:4999 (start it with: awm serve)\n');

    seed();
    const c = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(c.ctx, () => taskShow(c.ctx, 'abcdefghijkl', {}))).toBe(1);
    expect(c.err()).toBe('Task not found: abcdefghijkl\n');
    const v = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(v.ctx, () => taskList(v.ctx, { status: 'nope' }))).toBe(1);
    expect(v.err()).toMatch(/^Validation failed: status(\.0)?: Invalid option/);
    expect(new CliError('x').exitCode).toBe(1);
  });
});

describe('awm task import', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'awm-import-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, content: string): string => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };
  const titles = (projectId: string) => services.tasks.list(projectId).map((t) => t.title);

  it('--dry-run prints the preview and writes nothing', async () => {
    const { project } = seed();
    const csv = file('tasks.csv', 'title,status,labels\nImported one,done,ui\nImported two,todo,ui;api\n');
    const c = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(c.ctx, () => taskImport(c.ctx, csv, { dryRun: true }))).toBe(0);
    expect(c.out()).toContain('preview csv (awm) into demo: 2 rows, 2 tasks, 0 subtasks');
    expect(c.out()).toContain('new labels: ui, api');
    expect(c.out()).toContain('dry run: nothing written');
    expect(sent.filter((r) => r.path.endsWith('/import')).every((r) => (r.body as { dryRun: boolean }).dryRun)).toBe(
      true,
    );
    expect(titles(project.id)).not.toContain('Imported one');
  });

  it('writes after a clean preview and prints the created counts', async () => {
    const { project } = seed();
    const csv = file('tasks.csv', 'title,status\nImported one,done\nImported two,todo\n');
    const c = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(c.ctx, () => taskImport(c.ctx, csv, {}))).toBe(0);
    expect(c.out()).toContain('imported 2 tasks, 0 subtasks into demo (0 new labels, 0 new milestones)');
    expect(titles(project.id)).toEqual(expect.arrayContaining(['Imported one', 'Imported two']));
    expect(sent.filter((r) => r.path.endsWith('/import')).map((r) => (r.body as { dryRun: boolean }).dryRun)).toEqual([
      true,
      false,
    ]);
  });

  it('--map and --status-map override the detected columns and values', async () => {
    const { project } = seed();
    const csv = file('odd.csv', 'Thing,Stage,Tag\nMapped task,Doing,x\n');
    const c = cli({ cwd: '/work/demo' });
    const code = await runCliCommand(c.ctx, () =>
      taskImport(c.ctx, csv, { map: 'Thing=title, Stage=status, Tag=labels', statusMap: 'Doing=in_progress' }),
    );
    expect(code).toBe(0);
    const t = services.tasks.list(project.id).find((x) => x.title === 'Mapped task')!;
    expect(t.status).toBe('in_progress');
    const real = sent.filter((r) => r.path.endsWith('/import')).at(-1)!.body as { options: { columns: unknown[] } };
    expect(real.options.columns).toEqual(['title', 'status', 'labels']);
  });

  it('exits 1 without writing when the file has errors', async () => {
    const { project } = seed();
    const csv = file('bad.csv', 'status,labels\ntodo,x\n');
    const c = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(c.ctx, () => taskImport(c.ctx, csv, {}))).toBe(1);
    expect(c.out()).toContain('errors (1):');
    expect(c.err()).toContain('Nothing imported');
    expect(sent.filter((r) => r.path.endsWith('/import'))).toHaveLength(1);
    expect(services.tasks.list(project.id)).toHaveLength(4);
  });

  it('usage errors exit 2 before any request', async () => {
    seed();
    const csv = file('tasks.csv', 'title\nA\n');
    const cases: Array<[string, Parameters<typeof taskImport>[2]]> = [
      [csv, { format: 'xml' }],
      [csv, { map: 'Title' }],
      [csv, { map: 'title=nonsense' }],
      [csv, { statusMap: 'Doing=started' }],
      [csv, { delimiter: 'x' }],
      [join(dir, 'missing.csv'), {}],
      [csv, { map: 'Nope=title' }],
    ];
    for (const [path, opts] of cases) {
      const c = cli({ cwd: '/work/demo' });
      expect(await runCliCommand(c.ctx, () => taskImport(c.ctx, path, opts))).toBe(2);
      expect(c.err()).not.toBe('');
    }
    const json = file('t.json', '{"cards":[]}');
    const c = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(c.ctx, () => taskImport(c.ctx, json, { map: 'a=title' }))).toBe(2);
  });

  it('infers the source from the extension and content', () => {
    expect(inferImportSource('b.json', '{"cards":[],"lists":[]}')).toBe('trello');
    expect(inferImportSource('b.json', '{"format":"awm-export"}')).toBe('awm-json');
    expect(inferImportSource('export.txt', '  {"format": "awm-export"}')).toBe('awm-json');
    expect(inferImportSource('t.csv', 'title\nA')).toBe('csv');
  });
});

describe('awm status', () => {
  it('status prints counts, omits zero parts, prints "idle" when all zero', async () => {
    seed();
    const c = cli({ cwd: '/work/demo/packages' });
    expect(await runStatus(c.ctx, {})).toBe(0);
    expect(c.out()).toBe('awm demo: 1 doing, 1 todo, 1 blocked\n');
    expect(sent.map((r) => r.path)).toEqual(['/api/projects']);

    services.projects.create({ name: 'quiet', rootPath: '/work/quiet' });
    const q = cli({ cwd: '/work/quiet' });
    await runStatus(q.ctx, {});
    expect(q.out()).toBe('awm quiet: idle\n');

    const j = cli({ cwd: '/work/demo' });
    await runStatus(j.ctx, { json: true });
    expect(JSON.parse(j.out())).toEqual({ project: 'demo', todo: 1, in_progress: 1, blocked: 1, done: 1 });
  });

  it('status shows tasks in review for a project with the review gate', async () => {
    seed();
    const demo = services.projects.getByName('demo')!;
    services.projects.update(demo.id, { reviewRequired: true });
    const t = services.tasks.list(demo.id).find((x) => x.status === 'in_progress')!;
    services.tasks.update(t.id, { status: 'in_review' });
    const c = cli({ cwd: '/work/demo' });
    await runStatus(c.ctx, {});
    expect(c.out()).toBe('awm demo: 1 in review, 1 todo, 1 blocked\n');
    const j = cli({ cwd: '/work/demo' });
    await runStatus(j.ctx, { json: true });
    expect(JSON.parse(j.out())).toEqual({
      project: 'demo',
      todo: 1,
      in_progress: 0,
      in_review: 1,
      blocked: 1,
      done: 1,
    });
  });

  it('status prints nothing and exits 0 when server unreachable or project unknown', async () => {
    const off = cli({ offline: true, cwd: '/work/demo' });
    expect(await runStatus(off.ctx, {})).toBe(0);
    expect(off.out() + off.err()).toBe('');

    seed();
    const none = cli({ cwd: '/nowhere' });
    expect(await runStatus(none.ctx, {})).toBe(0);
    expect(none.out() + none.err()).toBe('');

    const verbose = cli({ offline: true });
    expect(await runStatus(verbose.ctx, { verbose: true })).toBe(2);
    expect(verbose.out()).toBe('');
    expect(verbose.err()).toContain('AWM server not reachable');
  });
});

describe('API token', () => {
  const TOKEN = 'cli-token-0123456789';

  /** Swaps `app` for one that requires TOKEN from every (non-loopback) client. */
  function protect() {
    const bus = new EventBus();
    app = createApp({
      services,
      bus,
      mcp: createMcpHandler(services),
      port: 4000,
      staticDir: '/nonexistent-awm-static-dir',
      auth: { token: TOKEN, source: 'flag', requireLoopback: false },
      isLoopbackPeer: () => false,
    });
  }

  it('resolveToken: --token > AWM_TOKEN > $AWM_HOME/token, none otherwise', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const home = mkdtempSync(path.join(tmpdir(), 'awm-cli-token-'));
    try {
      expect(resolveToken({}, { AWM_HOME: home })).toBeUndefined();
      writeFileSync(path.join(home, 'token'), 'from-file-0123456789\n');
      expect(resolveToken({}, { AWM_HOME: home })).toBe('from-file-0123456789');
      expect(resolveToken({}, { AWM_HOME: home, AWM_TOKEN: 'from-env' })).toBe('from-env');
      expect(resolveToken({ token: 'from-flag' }, { AWM_HOME: home, AWM_TOKEN: 'from-env' })).toBe('from-flag');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('task list sends the token; without one a 401 explains how to set it', async () => {
    seed();
    protect();
    const anon = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(anon.ctx, () => taskList(anon.ctx, {}))).toBe(1);
    expect(anon.err()).toContain('requires a token: set AWM_TOKEN or pass --token');

    const wrong = cli({ cwd: '/work/demo', env: { AWM_TOKEN: 'wrong-token-0123456789' } });
    expect(await runCliCommand(wrong.ctx, () => taskList(wrong.ctx, {}))).toBe(1);
    expect(wrong.err()).toContain('rejected the token');

    const ok = cli({ cwd: '/work/demo', env: { AWM_TOKEN: TOKEN } });
    expect(await runCliCommand(ok.ctx, () => taskList(ok.ctx, {}))).toBe(0);
    expect(ok.out()).toContain('Todo task');
    const flag = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(flag.ctx, () => taskList(flag.ctx, { token: TOKEN }))).toBe(0);
    expect(await runStatus(flag.ctx, { token: TOKEN })).toBe(0);
    expect(flag.out()).toContain('awm demo:');
  });
});

describe('awm task import: migration flags', () => {
  it('--preserve-timestamps and --map-assignees go into the import options', async () => {
    const { project } = seed();
    const dir = mkdtempSync(join(tmpdir(), 'awm-import-'));
    try {
      const path = join(dir, 'tasks.csv');
      writeFileSync(
        path,
        'title,status,created_at,completed_at\nOld one,done,2026-01-01T00:00:00.000Z,2026-01-02T00:00:00.000Z\n',
      );
      const c = cli({ cwd: '/work/demo' });
      expect(
        await runCliCommand(c.ctx, () => taskImport(c.ctx, path, { preserveTimestamps: true, mapAssignees: true })),
      ).toBe(0);
      const real = sent.filter((r) => r.path.endsWith('/import')).at(-1)!.body as { options: Record<string, unknown> };
      expect(real.options).toMatchObject({ preserveTimestamps: true, mapAssignees: true });
      const t = services.tasks.list(project.id, { includeDone: true }).find((x) => x.title === 'Old one')!;
      expect(t.createdAt).toBe('2026-01-01T00:00:00.000Z');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('awm task migrate', () => {
  /** The "remote" AWM is this app too: the server's remote fetch loops back into `app.request`. */
  beforeEach(() => {
    close();
    const { sqlite, db } = openDb(':memory:');
    const bus = new EventBus();
    const remoteFetch: typeof fetch = async (input, init) => {
      const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const headers = new Headers(init?.headers);
      headers.set('host', 'localhost:4000');
      sent.push({
        method: 'GET',
        path: `remote:${u.pathname}${u.search}`,
        agent: null,
        body: headers.get('authorization'),
      });
      return app.request(u.pathname + u.search, { ...init, headers });
    };
    services = createServices(db, bus, { remoteImport: { fetch: remoteFetch } });
    app = createApp({
      services,
      bus,
      mcp: createMcpHandler(services),
      port: 4000,
      staticDir: '/nonexistent-awm-static-dir',
      isLoopbackPeer: () => true,
    });
    close = () => sqlite.close();
  });

  it('previews, then migrates the remote project into the current one; flags become the request', async () => {
    const { project } = seed();
    const source = services.projects.create({ name: 'Source Board', rootPath: '/work/source' });
    services.tasks.create({ projectId: source.id, title: 'From afar', status: 'done' });
    services.tasks.create({ projectId: source.id, title: 'Still open', subtasks: ['s1'] });
    const c = cli({ cwd: '/work/demo', env: { AWM_REMOTE_TOKEN: 'remote-secret-token' } });
    const code = await runCliCommand(c.ctx, () =>
      taskMigrate(c.ctx, 'http://10.0.0.9:4000/', 'source board', {
        preserveTimestamps: true,
        mapAssignees: true,
        scope: 'all',
        archived: false,
        documents: false,
      }),
    );
    expect(code).toBe(0);
    expect(c.out()).toContain(`pulled "Source Board" (${source.id}) from http://10.0.0.9:4000`);
    expect(c.out()).toContain('preview awm-json into demo: 2 rows, 2 tasks, 1 subtask');
    expect(c.out()).toContain('migrated 2 tasks, 1 subtask into demo (0 new labels, 0 new milestones)');
    expect(services.tasks.list(project.id, { includeDone: true }).map((t) => t.title)).toEqual(
      expect.arrayContaining(['From afar', 'Still open']),
    );
    const posts = sent.filter((r) => r.path.endsWith('/import/remote'));
    expect(posts.map((r) => (r.body as { dryRun: boolean }).dryRun)).toEqual([true, false]);
    expect(posts[0]!.body).toEqual({
      url: 'http://10.0.0.9:4000/',
      token: 'remote-secret-token',
      project: 'source board',
      dryRun: true,
      options: { preserveTimestamps: true, mapAssignees: true },
      scope: 'all',
      includeArchived: false,
      documents: false,
    });
    // The server sent the remote token, not the CLI's own.
    expect(sent.filter((r) => r.path.startsWith('remote:')).every((r) => r.body === 'Bearer remote-secret-token')).toBe(
      true,
    );
    expect(
      sent.some(
        (r) =>
          r.path.startsWith('remote:/api/projects/') &&
          r.path.includes('/export/tasks?format=json&scope=all&includeArchived=false&documents=false'),
      ),
    ).toBe(true);
  });

  it('--dry-run stops after the preview; a server error (unknown remote project) exits 1', async () => {
    seed();
    services.projects.create({ name: 'Source Board', rootPath: '/work/source' });
    const c = cli({ cwd: '/work/demo' });
    expect(
      await runCliCommand(c.ctx, () => taskMigrate(c.ctx, 'http://10.0.0.9:4000', 'Source Board', { dryRun: true })),
    ).toBe(0);
    expect(c.out()).toContain('dry run: nothing written');
    expect(sent.filter((r) => r.path.endsWith('/import/remote'))).toHaveLength(1);
    const bad = cli({ cwd: '/work/demo' });
    expect(await runCliCommand(bad.ctx, () => taskMigrate(bad.ctx, 'http://10.0.0.9:4000', 'nope', {}))).toBe(1);
    expect(bad.err()).toContain('Remote project not found: "nope"');
  });

  it('usage errors exit 2 before any request', async () => {
    seed();
    for (const [url, project, opts] of [
      ['not a url', 'x', {}],
      ['ftp://10.0.0.9', 'x', {}],
      ['http://10.0.0.9:4000', 'x', { scope: 'closed' }],
    ] as const) {
      const c = cli({ cwd: '/work/demo' });
      expect(await runCliCommand(c.ctx, () => taskMigrate(c.ctx, url, project, opts))).toBe(2);
    }
    expect(sent).toEqual([]);
  });
});
