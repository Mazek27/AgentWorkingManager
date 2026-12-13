// Shadow run: the Node server and another implementation (the Rust binary) on working copies of ONE backup file,
// the same generated traffic sent to both in lockstep, answers and database rows compared after normalisation.
//
//   tsx parity/shadow.ts --db <backup.db> --dir <work dir> --rust <binary> [--port 4740] [--out report.json]
//
// The backup holds real data (PR links, webhook targets, mail settings): run it without network, e.g.
// `unshare -rn sh -c 'ip link set lo up && tsx parity/shadow.ts ...'`, and keep --dir somewhere git-ignored.
// The working copies (<dir>/{node,rust}-migrate.db, <dir>/{node,rust}.db) are neutralised before a server starts:
// webhooks, push subscriptions, mail deliveries and digests deleted, GitHub repos cleared, schedules disabled.
// The report (--out, default <dir>/shadow-report.json) holds request paths and answer excerpts of the real data:
// it stays in --dir. stdout only prints counts and route templates.
//
// Phases: (1) migrate: each server opens its own copy, migrates, stops; PRAGMA integrity_check, the migrations that
// ran, search_vec. (2) replay: fresh copies, both servers up, a read sweep (every project: the GET routes the web
// UI uses, a task sample, search, MCP reads), then a write sequence (REST + MCP), both stopped, all rows compared.

import { type ChildProcess, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { dumpDb } from './dbdump.js';
import { Normaliser } from './normalise.js';

const SERVER_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const argv: Record<string, string> = {};
for (let i = 2; i < process.argv.length; i += 2)
  argv[(process.argv[i] as string).replace(/^--/, '')] = process.argv[i + 1] as string;
if (!argv.db || !argv.dir || !argv.rust)
  throw new Error('usage: shadow.ts --db <backup.db> --dir <dir> --rust <binary>');
const DIR = resolve(argv.dir);
const BACKUP = resolve(argv.db);
const RUST = resolve(argv.rust);
const PORT = Number(argv.port ?? 4740);
const OUT = resolve(argv.out ?? join(DIR, 'shadow-report.json'));

type Side = 'node' | 'rust';
const SIDES: Side[] = ['node', 'rust'];

// ---- working copies ---------------------------------------------------------------------------------------------

function freshCopy(name: string): string {
  const file = join(DIR, `${name}.db`);
  for (const f of [file, `${file}-wal`, `${file}-shm`]) rmSync(f, { force: true });
  copyFileSync(BACKUP, file);
  const db = new Database(file);
  const has = (t: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  for (const t of ['webhook_deliveries', 'webhooks', 'push_subscriptions', 'mail_deliveries', 'project_digests'])
    if (has(t)) db.prepare(`DELETE FROM ${t}`).run();
  if (has('server_settings'))
    db.prepare(
      "DELETE FROM server_settings WHERE key LIKE '%smtp%' OR key LIKE '%push%' OR key LIKE '%vapid%' OR key LIKE '%mail%' OR key LIKE '%github%'",
    ).run();
  db.prepare('UPDATE projects SET github_repo = NULL').run();
  if (has('schedules')) db.prepare('UPDATE schedules SET enabled = 0').run();
  db.close();
  return file;
}

function ledger(file: string): string[] {
  const db = new Database(file, { readonly: true });
  try {
    return (db.prepare('SELECT id FROM _migrations ORDER BY id').all() as { id: string }[]).map((r) => r.id);
  } finally {
    db.close();
  }
}

function inspect(file: string): { integrity: string; searchVec: string[] } {
  const db = new Database(file, { readonly: true });
  try {
    const integrity = (db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[])
      .map((r) => r.integrity_check)
      .join('; ');
    const searchVec = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'search_vec%' OR name = 'search_embeddings'")
        .all() as {
        name: string;
      }[]
    ).map((r) => r.name);
    return { integrity, searchVec };
  } finally {
    db.close();
  }
}

// ---- servers ----------------------------------------------------------------------------------------------------

interface Server {
  side: Side;
  base: string;
  proc: ChildProcess;
  stop(): Promise<number | null>;
}

const started: { side: Side; pid: number | undefined; db: string }[] = [];

async function startServer(side: Side, db: string, port: number, tag: string): Promise<Server> {
  const home = join(DIR, `home-${tag}`);
  mkdirSync(home, { recursive: true });
  const cmd = side === 'node' ? process.execPath : RUST;
  const args = [
    ...(side === 'node' ? [join(SERVER_DIR, 'dist/cli.js')] : []),
    'serve',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--db',
    db,
    '--no-auth',
    '--no-push',
  ];
  const { createWriteStream } = await import('node:fs');
  const log = createWriteStream(join(DIR, `${tag}.log`));
  const proc = spawn(cmd, args, {
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      AWM_HOME: home,
      AWM_AUTH: 'off',
      AWM_PUSH: 'off',
      AWM_AGENT_AUTH: 'off',
      AWM_RATE_LIMIT: '0',
      AWM_EMBED: 'off',
      AWM_EMBED_URL: 'http://127.0.0.1:9',
      AWM_EMBED_TIMEOUT_MS: '1000',
      AWM_LOG_LEVEL: 'info',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.pipe(log);
  proc.stderr?.pipe(log);
  started.push({ side, pid: proc.pid, db });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 120_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`${tag}: exited early (code ${proc.exitCode}), see ${tag}.log`);
    try {
      if ((await fetch(`${base}/api/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) {
      proc.kill('SIGKILL');
      throw new Error(`${tag}: not healthy`);
    }
    await sleep(200);
  }
  return {
    side,
    base,
    proc,
    stop: () =>
      new Promise((res) => {
        if (proc.exitCode !== null) return res(proc.exitCode);
        const kill = setTimeout(() => proc.kill('SIGKILL'), 15_000);
        proc.once('exit', (code) => {
          clearTimeout(kill);
          res(code);
        });
        proc.kill('SIGTERM');
      }),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Answer {
  status: number;
  body: unknown;
  ms: number;
}

async function rest(base: string, method: string, path: string, body?: unknown, agent?: string): Promise<Answer> {
  const t0 = performance.now();
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(agent ? { 'x-awm-agent-id': agent } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const ms = performance.now() - t0;
  let parsed: unknown = text === '' ? null : text;
  if (text && (res.headers.get('content-type') ?? '').includes('json')) parsed = JSON.parse(text);
  return { status: res.status, body: parsed, ms };
}

let rpcId = 0;
async function tool(base: string, name: string, args: unknown): Promise<Answer> {
  const t0 = performance.now();
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json = (await res.json()) as { result?: unknown; error?: unknown };
  return { status: res.status, body: json.error ? { rpcError: json.error } : json.result, ms: performance.now() - t0 };
}

// ---- comparison -------------------------------------------------------------------------------------------------

/** JSON with sorted keys. */
function canon(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, (x as Record<string, unknown>)[k]]),
        )
      : x,
  );
}

/** First path where a and b differ, with short excerpts. */
const asJson = (v: unknown): unknown => {
  if (typeof v !== 'string' || !/^[[{]/.test(v)) return undefined;
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
};
// Durations that run to "now" (open status intervals, session lengths): the two servers answer a few ms apart.
const CLOCK_KEY = /Ms$|^(todo|in_progress|in_review|done|blocked)$/;
const CLOCK_SLACK_MS = 5000;

/** Normalises, then also the ids used as object keys (`before.fields {<fieldId>: ...}`) via the JSON text. */
const normAll = (n: Normaliser, v: unknown): unknown => JSON.parse(n.apply(JSON.stringify(n.apply(v))) as string);

/** First object whose keys come in another order (same values). */
function keyOrder(a: unknown, b: unknown, path: string): { path: string; node: string; rust: string } | null {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return null;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (!Array.isArray(a) && ka.join() !== kb.join())
    return { path: path || '.', node: ka.join(','), rust: kb.join(',') };
  for (const k of ka) {
    const d = keyOrder((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
    if (d) return d;
  }
  return null;
}

function firstDiff(a: unknown, b: unknown, path = ''): { path: string; node: string; rust: string } | null {
  if (canon(a) === canon(b)) return null;
  // A JSON text (MCP content) is compared as a value; its key order is reported separately.
  const ja = asJson(a);
  const jb = asJson(b);
  if (ja !== undefined && jb !== undefined) {
    const d = firstDiff(ja, jb, `${path}<json>`);
    if (d || canon(ja) !== canon(jb)) return d;
    const o = keyOrder(ja, jb, '');
    return o ? { path: `${path}<json key order>${o.path}`, node: o.node, rust: o.rust } : null;
  }
  const key = path.slice(path.lastIndexOf('.') + 1);
  // Freshly generated secrets (agent credentials) differ by design.
  if (typeof a === 'string' && typeof b === 'string' && /(token|secret|credential|hash|password)$/i.test(key))
    return null;
  if (typeof a === 'number' && typeof b === 'number' && CLOCK_KEY.test(key) && Math.abs(a - b) < CLOCK_SLACK_MS)
    return null;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length)
      return { path: `${path}.length`, node: String(a.length), rust: String(b.length) };
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b as object)])].sort();
    for (const k of keys) {
      const d = firstDiff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
      if (d) return d;
    }
    return null; // every child equal (clock slack, secrets)
  }
  const cut = (v: unknown) => (v === undefined ? '<absent>' : canon(v).slice(0, 300));
  return { path: path || '.', node: cut(a), rust: cut(b) };
}

interface Step {
  phase: 'read' | 'write';
  label: string;
  kind: 'rest' | 'mcp';
  request: unknown;
  status: Record<Side, number>;
  ms: Record<Side, number>;
  /** identical = raw equal; normalised = equal after Normaliser; different. */
  result: 'identical' | 'normalised' | 'keyOrder' | 'different';
  diff?: { path: string; node: string; rust: string };
}

const steps: Step[] = [];

// ---- lockstep driver --------------------------------------------------------------------------------------------

type Vars = Record<string, unknown>;
const pick = (v: unknown, path: string): unknown =>
  path === ''
    ? v
    : path.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]), v);
function fill(v: unknown, vars: Vars): unknown {
  if (typeof v === 'string') {
    const whole = /^\{\{([\w.]+)\}\}$/.exec(v);
    if (whole) return pick(vars, whole[1] as string);
    return v.replace(/\{\{([\w.]+)\}\}/g, (_m, k) => String(pick(vars, k)));
  }
  if (Array.isArray(v)) return v.map((x) => fill(x, vars));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, vars)]));
  return v;
}

class Pair {
  vars: Record<Side, Vars> = { node: {}, rust: {} };
  norm: Record<Side, Normaliser> = { node: new Normaliser(), rust: new Normaliser() };
  constructor(
    private servers: Record<Side, Server>,
    public phase: 'read' | 'write',
  ) {}

  /** Same value on both sides (data of the copy). */
  set(name: string, value: unknown): void {
    for (const s of SIDES) this.vars[s][name] = value;
  }

  private async run(
    label: string,
    kind: 'rest' | 'mcp',
    send: (base: string, vars: Vars) => Promise<Answer>,
    request: unknown,
    save: Record<string, string>,
  ): Promise<Record<Side, Answer>> {
    const out = {} as Record<Side, Answer>;
    for (const s of SIDES) out[s] = await send(this.servers[s].base, this.vars[s]);
    for (const s of SIDES)
      for (const [name, path] of Object.entries(save)) this.vars[s][name] = pick(out[s].body, path);
    const a = { status: out.node.status, body: out.node.body };
    const b = { status: out.rust.status, body: out.rust.body };
    let result: Step['result'] = 'identical';
    let diff: Step['diff'];
    if (canon(a) !== canon(b)) {
      // Reads: ids of the copy are the same on both sides, only timestamps / volatiles are masked. Writes: new ids
      // are numbered per side in call order.
      if (this.phase === 'write') {
        this.norm.node.learn(a);
        this.norm.rust.learn(b);
      }
      const na = normAll(this.phase === 'write' ? this.norm.node : new Normaliser(), a);
      const nb = normAll(this.phase === 'write' ? this.norm.rust : new Normaliser(), b);
      diff = firstDiff(na, nb) ?? undefined;
      result = !diff ? 'normalised' : diff.path.includes('<json key order>') ? 'keyOrder' : 'different';
    } else if (this.phase === 'write') {
      this.norm.node.learn(a);
      this.norm.rust.learn(b);
    }
    steps.push({
      phase: this.phase,
      label,
      kind,
      request,
      status: { node: out.node.status, rust: out.rust.status },
      ms: { node: out.node.ms, rust: out.rust.ms },
      result,
      diff,
    });
    return out;
  }

  rest(
    label: string,
    method: string,
    path: string,
    body?: unknown,
    o: { save?: Record<string, string>; agent?: string } = {},
  ) {
    return this.run(
      label,
      'rest',
      (base, vars) =>
        rest(
          base,
          method,
          fill(path, vars) as string,
          fill(body, vars),
          o.agent ? (fill(o.agent, vars) as string) : undefined,
        ),
      { method, path, body },
      o.save ?? {},
    );
  }

  tool(name: string, args: Record<string, unknown>, o: { save?: Record<string, string>; label?: string } = {}) {
    return this.run(
      o.label ?? `mcp:${name}`,
      'mcp',
      (base, vars) => tool(base, name, fill(args, vars)),
      { tool: name, args },
      // Tool results: save paths start at structuredContent.
      Object.fromEntries(Object.entries(o.save ?? {}).map(([k, p]) => [k, `structuredContent.${p}`])),
    );
  }
}

// ---- traffic ----------------------------------------------------------------------------------------------------

const KEYWORDS = ['migration', 'deploy', 'rust', 'test', 'board', 'websocket'];

async function readSweep(p: Pair, db: string): Promise<void> {
  const d = new Database(db, { readonly: true });
  const projects = (d.prepare('SELECT id FROM projects ORDER BY created_at, id').all() as { id: string }[]).map(
    (r) => r.id,
  );
  // Fixed instants derived from the data, not from the clock: the last activity row minus 1 and 3 days.
  const last = Date.parse((d.prepare('SELECT max(created_at) m FROM activity').get() as { m: string }).m);
  const since = new Date(last - 864e5).toISOString();
  const at = new Date(last - 3 * 864e5).toISOString();
  const sample = (pid: string) =>
    (
      d
        .prepare(
          `SELECT id FROM (SELECT id, updated_at FROM tasks WHERE project_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 3)
           UNION SELECT id FROM (SELECT id FROM tasks WHERE project_id = ? AND deleted_at IS NULL ORDER BY id LIMIT 2)`,
        )
        .all(pid, pid) as { id: string }[]
    ).map((r) => r.id);
  const globals = [
    '/api/health',
    '/api/meta',
    '/api/config',
    '/api/projects',
    '/api/agents',
    '/api/agents?includeRemoved=true',
    '/api/overview',
    '/api/overview?view=summary',
    '/api/questions?status=open',
    '/api/questions?status=answered',
    '/api/tips?days=7',
    '/api/users',
    '/api/invites',
    '/api/workers',
    '/api/agents/effort',
  ];
  for (const g of globals) await p.rest(`GET ${g}`, 'GET', g);
  for (const q of KEYWORDS) {
    await p.rest('GET /api/search?q=&mode=keyword', 'GET', `/api/search?q=${q}&mode=keyword`);
    await p.rest(
      'GET /api/search?q=&mode=hybrid&kinds=task',
      'GET',
      `/api/search?q=${q}&mode=hybrid&kinds=task&limit=10`,
    );
  }
  const perProject = [
    '',
    '/tasks',
    '/tasks?view=card',
    '/tasks?view=graph',
    '/tasks?status=in_progress',
    '/tasks/page?limit=50',
    '/tasks/index',
    '/tasks/index?includeArchived=true',
    '/counts',
    '/activity?limit=50',
    '/agents',
    '/milestones',
    '/milestones/page?limit=20&offset=0',
    '/sprints',
    '/labels',
    '/fields',
    '/decisions',
    '/messages?limit=50',
    '/questions',
    '/notes',
    '/relations',
    '/trash',
    '/digest',
    '/digest?format=md',
    `/changes?since=${encodeURIComponent(since)}`,
    '/export',
    '/export/tasks',
    '/metrics',
    '/timeline',
    `/time-travel?at=${encodeURIComponent(at)}`,
    '/counters',
    '/counters?includeReleased=1',
    '/leases',
    '/mentionables',
    '/views',
    '/templates',
    '/schedules',
    '/app-types',
    '/handoffs',
    '/flaky-tests',
    '/paths',
    '/review',
    '/tips?days=7',
    '/access',
  ];
  const perTask = [
    '',
    '?includeDeleted=true&activityLimit=0',
    '/activity',
    '/comments',
    '/criteria',
    '/handoffs',
    '/note-entries',
    '/note-versions',
    '/trace',
    '/watchers',
    '/worker-runs',
    '/paths',
    '/links',
    '/subtasks',
  ];
  for (const pid of projects) {
    for (const r of perProject)
      await p.rest(`GET /api/projects/:id${r.replace(/=[^&]*\d[^&]*/g, '=<t>')}`, 'GET', `/api/projects/${pid}${r}`);
    for (const q of KEYWORDS.slice(0, 2))
      await p.rest('GET /api/search?q=&projectId=', 'GET', `/api/search?q=${q}&mode=keyword&projectId=${pid}`);
    await p.tool('list_tasks', { projectId: pid });
    await p.tool('list_tasks', { projectId: pid, view: 'full', includeDone: true }, { label: 'mcp:list_tasks full' });
    await p.tool('list_milestones', { projectId: pid });
    await p.tool('list_labels', { projectId: pid });
    await p.tool('list_decisions', { projectId: pid });
    await p.tool('recall', { query: 'deploy', projectId: pid });
    for (const t of sample(pid)) {
      for (const r of perTask) await p.rest(`GET /api/tasks/:id${r}`, 'GET', `/api/tasks/${t}${r}`);
      await p.tool('get_task', { taskId: t });
      await p.tool('get_task', { taskId: t, view: 'full' }, { label: 'mcp:get_task full' });
      await p.tool('list_documents', { taskId: t });
      await p.tool('list_comments', { taskId: t });
    }
  }
  await p.tool('list_projects', {});
  d.close();
}

async function writes(p: Pair, db: string): Promise<void> {
  const d = new Database(db, { readonly: true });
  // One real project and one of its open, unassigned, unblocked tasks: writes on existing rows too.
  const real = d
    .prepare(
      `SELECT t.id task, p.id project, p.name name FROM tasks t JOIN projects p ON p.id = t.project_id
       WHERE t.status = 'todo' AND t.assigned_agent_id IS NULL AND t.deleted_at IS NULL AND t.archived_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM task_dependencies x WHERE x.task_id = t.id)
       ORDER BY t.created_at DESC LIMIT 1`,
    )
    .get() as { task: string; project: string; name: string } | undefined;
  d.close();
  const P = 'Shadow Replay';
  await p.tool(
    'register_agent',
    { name: 'shadow-a', project: P, role: 'implementer', protocolVersion: 52 },
    {
      save: { a: 'agentId', p: 'projectId' },
    },
  );
  await p.rest(
    'POST /api/agents/register',
    'POST',
    '/api/agents/register',
    { name: 'shadow-b', project: P, role: 'reviewer' },
    {
      save: { b: 'agentId' },
    },
  );
  await p.rest('POST /api/projects', 'POST', '/api/projects', { name: 'Shadow Import Target' }, { save: { p2: 'id' } });
  await p.rest('GET /api/projects/:id', 'GET', '/api/projects/{{p}}');
  await p.tool(
    'create_task',
    {
      agentId: '{{a}}',
      title: 'Shadow first',
      description: 'generated',
      priority: 'p1',
      subtasks: ['Step one', { title: 'Step two', estimate: 'M', model: 'sonnet' }],
      criteria: ['It works', 'It is tested'],
      dueDate: '2030-01-15',
      estimate: 'L',
    },
    { save: { t1: 'id' } },
  );
  await p.rest(
    'POST /api/tasks',
    'POST',
    '/api/tasks',
    {
      projectId: '{{p}}',
      title: 'Shadow second',
      subtasks: [{ title: 'one' }, { title: 'two' }],
      priority: 'p2',
    },
    { save: { t2: 'id' } },
  );
  await p.tool(
    'create_tasks',
    {
      agentId: '{{a}}',
      tasks: [
        { key: 'a', title: 'Batch A', subtasks: ['A1', 'A2'], priority: 'p1' },
        { key: 'b', title: 'Batch B', blockedBy: ['a'] },
        { key: 'c', title: 'Batch C', parentId: 'a' },
      ],
    },
    { save: { t3: 'tasks.0.id', t4: 'tasks.1.id' } },
  );
  await p.rest('GET /api/tasks/:id', 'GET', '/api/tasks/{{t1}}', undefined, {
    save: { s1: 'subtasks.0.id', s2: 'subtasks.1.id', c1: 'criteria.0.id', c2: 'criteria.1.id' },
  });
  await p.tool('claim_task', { taskId: '{{t1}}', agentId: '{{a}}' });
  await p.tool('reserve_paths', { taskId: '{{t1}}', agentId: '{{a}}', paths: ['src/a.ts', 'src/lib/**'] });
  await p.tool('set_agent_description', { agentId: '{{a}}', description: 'Runs the shadow replay.' });
  await p.tool('update_subtask', { subtaskId: '{{s1}}', agentId: '{{a}}', status: 'in_progress' });
  await p.tool('add_note', { taskId: '{{t1}}', subtaskId: '{{s1}}', agentId: '{{a}}', text: 'A subtask note' });
  await p.tool('update_subtask', {
    subtaskId: '{{s1}}',
    agentId: '{{a}}',
    status: 'done',
    notes: 'planned',
    files: ['plan.md'],
  });
  await p.tool('add_note', { taskId: '{{t1}}', agentId: '{{a}}', text: 'A task note about zanzibar' });
  await p.tool('add_criteria', { taskId: '{{t1}}', agentId: '{{a}}', texts: ['Documented'] });
  await p.tool('update_criterion', { criterionId: '{{c1}}', agentId: '{{a}}', done: true });
  await p.tool('add_comment', { taskId: '{{t1}}', agentId: '{{a}}', body: 'First comment' }, { save: { cm1: 'id' } });
  await p.tool('add_comment', { taskId: '{{t1}}', agentId: '{{b}}', body: 'A reply', replyTo: '{{cm1}}' });
  await p.tool('react', { targetKind: 'comment', targetId: '{{cm1}}', emoji: '👍', agentId: '{{b}}' });
  await p.rest('POST /api/tasks/:id/comments', 'POST', '/api/tasks/{{t2}}/comments', { body: 'a REST comment' });
  await p.tool('post_message', { projectId: '{{p}}', agentId: '{{a}}', text: 'broadcast one' });
  await p.rest('POST /api/messages', 'POST', '/api/messages', { projectId: '{{p}}', text: 'hello board' });
  await p.tool('read_messages', { agentId: '{{b}}' });
  await p.tool(
    'ask_human',
    { taskId: '{{t1}}', agentId: '{{a}}', question: 'Which one?', options: ['A', 'B'] },
    {
      save: { q1: 'questionId' },
    },
  );
  await p.rest('POST /api/questions/:id/answer', 'POST', '/api/questions/{{q1}}/answer', { answer: 'A' });
  await p.tool('wait_for_answer', { questionId: '{{q1}}', agentId: '{{a}}', timeoutSeconds: 1 });
  await p.tool(
    'ask_human',
    { taskId: '{{t1}}', agentId: '{{a}}', question: 'Free text?' },
    { save: { q2: 'questionId' } },
  );
  await p.tool('cancel_question', { questionId: '{{q2}}', agentId: '{{a}}', reason: 'decided elsewhere' });
  await p.tool('add_links', {
    taskId: '{{t1}}',
    agentId: '{{a}}',
    files: ['x.ts', 'y.ts'],
    commits: ['1234567'],
    prs: ['https://github.com/example/repo/pull/2'],
  });
  await p.rest('POST /api/tasks/:id/links', 'POST', '/api/tasks/{{t2}}/links', {
    files: ['a.ts'],
    commits: ['abcdef1'],
  });
  await p.tool('link_tasks', { taskId: '{{t1}}', kind: 'relates', targets: ['{{t2}}'], agentId: '{{a}}' });
  await p.rest('POST /api/tasks/:id/relations', 'POST', '/api/tasks/{{t2}}/relations', {
    kind: 'relates',
    targets: ['{{t3}}'],
  });
  await p.tool('set_label', { projectId: '{{p}}', agentId: '{{a}}', name: 'bug', color: 'red' });
  await p.rest('POST /api/projects/:id/labels', 'POST', '/api/projects/{{p}}/labels', {
    name: 'shadow',
    color: 'blue',
  });
  await p.tool('update_task', { taskId: '{{t2}}', agentId: '{{a}}', labels: ['bug', 'shadow'] });
  await p.tool('define_field', {
    projectId: '{{p}}',
    agentId: '{{a}}',
    name: 'Effort',
    type: 'number',
    filterable: true,
  });
  await p.tool('set_field', { taskId: '{{t1}}', agentId: '{{a}}', name: 'Effort', value: 5 });
  await p.tool('set_milestone', {
    projectId: '{{p}}',
    agentId: '{{a}}',
    name: 'v1',
    description: 'First',
    dueDate: '2030-03-01',
  });
  await p.rest('PATCH /api/tasks/:id', 'PATCH', '/api/tasks/{{t2}}', { status: 'in_progress', priority: 'p1' });
  await p.rest('PATCH /api/tasks/:id', 'PATCH', '/api/tasks/{{t2}}', { milestone: 'v1' });
  await p.rest('DELETE /api/tasks/:id', 'DELETE', '/api/tasks/{{t4}}');
  await p.rest('GET /api/projects/:id/trash', 'GET', '/api/projects/{{p}}/trash');
  await p.rest('POST /api/tasks/:id/restore', 'POST', '/api/tasks/{{t4}}/restore');
  await p.tool('acquire_lease', {
    name: 'merge-deploy',
    agentId: '{{a}}',
    ttlSeconds: 600,
    taskId: '{{t1}}',
    note: 'merging',
  });
  await p.tool('acquire_lease', { name: 'merge-deploy', agentId: '{{b}}' }, { label: 'mcp:acquire_lease (held)' });
  await p.tool('release_lease', { name: 'merge-deploy', agentId: '{{a}}' });
  await p.tool(
    'reserve_number',
    { counter: 'migration', taskId: '{{t1}}', floor: '41', agentId: '{{a}}', note: 'first' },
    {
      save: { r1: 'reservationId' },
    },
  );
  await p.tool('list_reservations', { projectId: '{{p}}', agentId: '{{a}}' });
  await p.tool('attach_document', {
    taskId: '{{t1}}',
    agentId: '{{a}}',
    name: 'spec.md',
    content: '# Spec\n\nVersion one.\n',
  });
  await p.tool('propose_decision', { agentId: '{{a}}', title: 'Use Rust', decision: 'Maybe later.', taskId: '{{t1}}' });
  await p.tool('update_task', {
    taskId: '{{t1}}',
    agentId: '{{a}}',
    status: 'done',
    summary: { changed: 'the shadow work', files: ['x.ts'], remaining: 'none' },
  });
  await p.tool('release_task', { taskId: '{{t3}}', agentId: '{{a}}', note: 'not mine' });
  await p.tool('recall', { query: 'zanzibar', agentId: '{{a}}' });
  await p.tool('get_task', { taskId: '{{t1}}', agentId: '{{a}}', view: 'full' });
  await p.rest('GET /api/projects/:id/export', 'GET', '/api/projects/{{p}}/export', undefined, { save: { exp: '' } });
  // Import the side's own export into the second project.
  for (const s of SIDES) p.vars[s].expJson = JSON.stringify(p.vars[s].exp);
  await p.rest('POST /api/projects/:id/import (dry)', 'POST', '/api/projects/{{p2}}/import', {
    source: 'awm-json',
    content: '{{expJson}}',
    dryRun: true,
  });
  await p.rest('POST /api/projects/:id/import', 'POST', '/api/projects/{{p2}}/import', {
    source: 'awm-json',
    content: '{{expJson}}',
    dryRun: false,
  });
  if (real) {
    p.set('rt', real.task);
    p.set('rp', real.project);
    p.set('rname', real.name);
    await p.tool(
      'register_agent',
      { name: 'shadow-real', project: '{{rname}}', role: 'implementer' },
      {
        save: { ra: 'agentId' },
        label: 'mcp:register_agent (existing project)',
      },
    );
    await p.tool('claim_task', { taskId: '{{rt}}', agentId: '{{ra}}' }, { label: 'mcp:claim_task (existing task)' });
    await p.tool(
      'add_note',
      { taskId: '{{rt}}', agentId: '{{ra}}', text: 'shadow note' },
      { label: 'mcp:add_note (existing task)' },
    );
    await p.rest('PATCH /api/tasks/:id (existing)', 'PATCH', '/api/tasks/{{rt}}', { priority: 'p0' });
    await p.tool(
      'release_task',
      { taskId: '{{rt}}', agentId: '{{ra}}', note: 'shadow done' },
      { label: 'mcp:release_task (existing task)' },
    );
    await p.rest('GET /api/projects/:id/tasks (existing, after writes)', 'GET', '/api/projects/{{rp}}/tasks');
  }
  for (const r of [
    '/tasks',
    '/activity?limit=200',
    '/counts',
    '/metrics',
    '/digest',
    '/labels',
    '/fields',
    '/milestones',
  ])
    await p.rest(`GET /api/projects/:id${r} (after writes)`, 'GET', `/api/projects/{{p}}${r}`);
  await p.rest('GET /api/projects/:id/tasks (import target)', 'GET', '/api/projects/{{p2}}/tasks');
  await p.tool('list_tasks', { projectId: '{{p}}', includeDone: true }, { label: 'mcp:list_tasks (after writes)' });
}

// ---- rows -------------------------------------------------------------------------------------------------------

interface TableDiff {
  table: string;
  rows: Record<Side, number>;
  residual: Record<Side, number>;
  different: number;
  examples: { node?: unknown; rust?: unknown }[];
}

function compareRows(norm: Record<Side, Normaliser>): TableDiff[] {
  const dump = { node: dumpDb(join(DIR, 'node.db')), rust: dumpDb(join(DIR, 'rust.db')) } as Record<
    Side,
    Record<string, Record<string, unknown>[]>
  >;
  const tables = [...new Set([...Object.keys(dump.node), ...Object.keys(dump.rust)])].sort();
  const out: TableDiff[] = [];
  for (const table of tables) {
    const rows = { node: dump.node[table] ?? [], rust: dump.rust[table] ?? [] };
    // Rows equal byte for byte (the untouched copy, identical writes) cancel out.
    const count = new Map<string, number>();
    for (const r of rows.node) count.set(canon(r), (count.get(canon(r)) ?? 0) + 1);
    const restRust: Record<string, unknown>[] = [];
    for (const r of rows.rust) {
      const k = canon(r);
      const n = count.get(k) ?? 0;
      if (n > 0) count.set(k, n - 1);
      else restRust.push(r);
    }
    const left = new Map(count);
    const restNode = rows.node.filter((r) => {
      const k = canon(r);
      const n = left.get(k) ?? 0;
      if (n > 0) {
        left.set(k, n - 1);
        return true;
      }
      return false;
    });
    const residual = { node: restNode, rust: restRust };
    // Ids inside JSON columns (activity payloads) are learned too.
    const deep = (r: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(r).map(([k, v]) => [k, asJson(v) ?? v]));
    for (const s of SIDES) norm[s].learn(residual[s].map(deep));
    const nn = restNode.map((r) => canon(normAll(norm.node, r)));
    const nr = restRust.map((r) => canon(normAll(norm.rust, r)));
    const m = new Map<string, number>();
    for (const k of nn) m.set(k, (m.get(k) ?? 0) + 1);
    const onlyRust: string[] = [];
    for (const k of nr) {
      const n = m.get(k) ?? 0;
      if (n > 0) m.set(k, n - 1);
      else onlyRust.push(k);
    }
    const onlyNode = [...m.entries()].flatMap(([k, n]) => Array(n).fill(k) as string[]);
    const different = Math.max(onlyNode.length, onlyRust.length);
    out.push({
      table,
      rows: { node: rows.node.length, rust: rows.rust.length },
      residual: { node: restNode.length, rust: restRust.length },
      different,
      examples: Array.from({ length: Math.min(5, different) }, (_, i) => ({
        node: onlyNode[i] && JSON.parse(onlyNode[i] as string),
        rust: onlyRust[i] && JSON.parse(onlyRust[i] as string),
      })),
    });
  }
  return out;
}

// ---- main -------------------------------------------------------------------------------------------------------

function stats(xs: number[]): { n: number; median: number; p95: number } {
  const s = [...xs].sort((a, b) => a - b);
  const q = (f: number) => s[Math.min(s.length - 1, Math.floor(f * s.length))] ?? 0;
  return { n: s.length, median: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1) };
}

async function main(): Promise<void> {
  if (!existsSync(BACKUP)) throw new Error(`no backup at ${BACKUP}`);
  const report: Record<string, unknown> = { backup: BACKUP, startedAt: new Date().toISOString() };
  const before = ledger(BACKUP);

  // (1) migrate
  const t0 = Date.now();
  const migrate: Record<string, unknown> = { searchVecObjectsInBackup: inspect(BACKUP).searchVec.length };
  for (const [i, side] of SIDES.entries()) {
    const file = freshCopy(`${side}-migrate`);
    const tag = `${side}-migrate`;
    let error: string | undefined;
    try {
      const srv = await startServer(side, file, PORT + 10 + i, tag);
      await sleep(3000);
      await srv.stop();
    } catch (e) {
      error = (e as Error).message;
    }
    const after = ledger(file);
    migrate[side] = { error, ran: after.filter((id) => !before.includes(id)), ...inspect(file) };
  }
  migrate.ms = Date.now() - t0;
  report.migrate = migrate;
  console.log('migrate:', JSON.stringify(migrate));

  // (2) replay
  const files = { node: freshCopy('node'), rust: freshCopy('rust') };
  const servers = {
    node: await startServer('node', files.node, PORT, 'node'),
    rust: await startServer('rust', files.rust, PORT + 1, 'rust'),
  };
  // Let the startup jobs (archive sweep, stale agents, scheduler tick) settle on both.
  await sleep(8000);
  const tr = Date.now();
  const reads = new Pair(servers, 'read');
  await readSweep(reads, files.node);
  const readMs = Date.now() - tr;
  const tw = Date.now();
  const w = new Pair(servers, 'write');
  await writes(w, files.node);
  const writeMs = Date.now() - tw;
  await sleep(1500);
  const exit = { node: await servers.node.stop(), rust: await servers.rust.stop() };
  const tc = Date.now();
  const tables = compareRows(w.norm);
  const rowMs = Date.now() - tc;

  const summary = (phase: Step['phase']) => {
    const s = steps.filter((x) => x.phase === phase);
    return {
      requests: s.length,
      identical: s.filter((x) => x.result === 'identical').length,
      identicalAfterNormalising: s.filter((x) => x.result === 'normalised').length,
      sameValueOtherKeyOrderInText: s.filter((x) => x.result === 'keyOrder').length,
      different: s.filter((x) => x.result === 'different').length,
    };
  };
  const byLabel = new Map<string, Step[]>();
  for (const s of steps) byLabel.set(s.label, [...(byLabel.get(s.label) ?? []), s]);
  const differences = [...byLabel.entries()]
    .map(([label, s]) => ({
      label,
      total: s.length,
      different: s.filter((x) => x.result === 'different').length,
      keyOrder: s.filter((x) => x.result === 'keyOrder').length,
      paths: [...new Set(s.flatMap((x) => (x.diff ? [x.diff.path.replace(/\.\d+(?=\.|$)/g, '.N')] : [])))],
    }))
    .filter((x) => x.different + x.keyOrder > 0);
  const latency = [...byLabel.entries()]
    .filter(([, s]) => s[0]?.phase === 'read')
    .map(([label, s]) => ({
      label,
      node: stats(s.map((x) => x.ms.node)),
      rust: stats(s.map((x) => x.ms.rust)),
    }));
  Object.assign(report, {
    reads: summary('read'),
    writes: summary('write'),
    durationsMs: { read: readMs, write: writeMs, rows: rowMs },
    exitCodes: exit,
    integrityAfter: { node: inspect(files.node).integrity, rust: inspect(files.rust).integrity },
    tables: {
      compared: tables.length,
      withDifferences: tables.filter((t) => t.different > 0).length,
      rowsDifferent: tables.reduce((n, t) => n + t.different, 0),
    },
    tableDiffs: tables.filter((t) => t.different > 0 || t.rows.node !== t.rows.rust),
    differences,
    latency,
    started,
    steps: steps.filter((s) => s.result === 'different' || s.result === 'keyOrder'),
  });
  writeFileSync(OUT, JSON.stringify(report, null, 2));
  // stdout: counts and route templates only.
  console.log(
    JSON.stringify(
      {
        reads: report.reads,
        writes: report.writes,
        durationsMs: report.durationsMs,
        exitCodes: exit,
        integrityAfter: report.integrityAfter,
        tables: report.tables,
        tableDiffs: tables
          .filter((t) => t.different > 0 || t.rows.node !== t.rows.rust)
          .map((t) => ({ table: t.table, rows: t.rows, residual: t.residual, different: t.different })),
        differences,
        pids: started.map((s) => s.pid),
      },
      null,
      1,
    ),
  );
  console.log(`report: ${OUT}`);
}

main().catch(async (e) => {
  console.error(e);
  for (const s of started)
    if (s.pid)
      try {
        process.kill(s.pid, 'SIGKILL');
      } catch {
        /* gone */
      }
  process.exit(1);
});
