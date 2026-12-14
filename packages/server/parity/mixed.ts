// Mixed run: the Node server and the Rust binary serve ONE SQLite file at the same time (the blue/green overlap and
// rollback rely on it), under generated agent traffic, with leader hand-overs.
//
//   tsx parity/mixed.ts --db <backup.db> --dir <work dir> --rust <binary> [--port 4760] [--minutes 60]
//                       [--agents 8] [--handover-minutes 10] [--out <report.json>]
//
// Like shadow.ts: the backup holds real data, so run it without network
// (`unshare -rn sh -c 'ip link set lo up && tsx parity/mixed.ts ...'`) and keep --dir git-ignored. The copy
// (<dir>/mixed.db) is neutralised before a server starts. stdout and the report hold counts only.
//
// Servers: node1 (Node), rust1 and rust2 (Rust) on --port, +1, +2. Every agent call goes to a random running server.
// A WebSocket subscriber per server records every event. Checked: 5xx / busy answers per server, cross-process event
// delivery (a task write through one server must reach the sockets of the others; hinted activity ids must reach
// every connected socket exactly once), wait_for_answer woken by an answer through another server, lease holders
// (generator view and project_leases), number reservations (one value never handed to two tasks), at most one
// leader, hand-over time after SIGTERM of the leader, written rows present at the end, integrity_check, RSS.

import { type ChildProcess, spawn } from 'node:child_process';
import { copyFileSync, createWriteStream, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const SERVER_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const argv: Record<string, string> = {};
for (let i = 2; i < process.argv.length; i += 2)
  argv[(process.argv[i] as string).replace(/^--/, '')] = process.argv[i + 1] as string;
if (!argv.db || !argv.dir || !argv.rust)
  throw new Error('usage: mixed.ts --db <backup.db> --dir <dir> --rust <binary>');
const DIR = resolve(argv.dir);
const RUST = resolve(argv.rust);
const PORT = Number(argv.port ?? 4760);
const MINUTES = Number(argv.minutes ?? 60);
const AGENTS = Number(argv.agents ?? 8);
const HANDOVER_MS = Number(argv['handover-minutes'] ?? 10) * 60_000;
const OUT = resolve(argv.out ?? join(DIR, 'mixed-report.json'));
const RUN = Date.now().toString(36);
const T0 = Date.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rnd = (n: number) => Math.floor(Math.random() * n);
const pickOf = <T>(xs: T[]): T => xs[rnd(xs.length)] as T;
const elapsed = () => Math.round((Date.now() - T0) / 1000);

// ---- copy -------------------------------------------------------------------------------------------------------

const DB = join(DIR, 'mixed.db');
function freshCopy(): void {
  mkdirSync(DIR, { recursive: true });
  for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) rmSync(f, { force: true });
  copyFileSync(resolve(argv.db as string), DB);
  const db = new Database(DB);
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
}

// ---- servers ----------------------------------------------------------------------------------------------------

type Kind = 'node' | 'rust';
interface Srv {
  name: string;
  kind: Kind;
  port: number;
  base: string;
  state: 'down' | 'up' | 'stopping';
  proc?: ChildProcess;
  gen: number;
  pids: number[];
  stats: { requests: number; status5xx: number; busy: number; transport: number; transportWhileStopping: number };
  rss: { t: number; kb: number }[];
}
const servers: Srv[] = [
  ['node1', 'node'],
  ['rust1', 'rust'],
  ['rust2', 'rust'],
].map(([name, kind], i) => ({
  name: name as string,
  kind: kind as Kind,
  port: PORT + i,
  base: `http://127.0.0.1:${PORT + i}`,
  state: 'down' as const,
  gen: 0,
  pids: [],
  stats: { requests: 0, status5xx: 0, busy: 0, transport: 0, transportWhileStopping: 0 },
  rss: [],
}));
const logs: string[] = [];

async function start(s: Srv): Promise<void> {
  const home = join(DIR, `home-${s.name}`);
  mkdirSync(home, { recursive: true });
  const log = join(DIR, `${s.name}-${++s.gen}.log`);
  logs.push(log);
  const out = createWriteStream(log);
  const args = ['serve', '--host', '127.0.0.1', '--port', String(s.port), '--db', DB, '--no-auth', '--no-push'];
  const proc = spawn(
    s.kind === 'node' ? process.execPath : RUST,
    s.kind === 'node' ? [join(SERVER_DIR, 'dist/cli.js'), ...args] : args,
    {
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
        AWM_LOG_LEVEL: 'info',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  proc.stdout?.pipe(out);
  proc.stderr?.pipe(out);
  s.proc = proc;
  if (proc.pid) s.pids.push(proc.pid);
  const deadline = Date.now() + 120_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`${s.name}: exited early (${proc.exitCode}), see ${log}`);
    try {
      if ((await fetch(`${s.base}/api/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`${s.name}: not healthy`);
    await sleep(200);
  }
  s.state = 'up';
  ws(s);
}

function stop(s: Srv): Promise<number | null> {
  const proc = s.proc;
  s.state = 'stopping';
  return new Promise((res) => {
    if (!proc || proc.exitCode !== null) {
      s.state = 'down';
      return res(proc?.exitCode ?? null);
    }
    const kill = setTimeout(() => proc.kill('SIGKILL'), 40_000);
    proc.once('exit', (code) => {
      clearTimeout(kill);
      s.state = 'down';
      res(code);
    });
    proc.kill('SIGTERM');
  });
}

const up = () => servers.filter((s) => s.state === 'up');

// ---- calls ------------------------------------------------------------------------------------------------------

interface Answer {
  ok: boolean;
  status: number;
  body: any;
  srv: Srv;
  what: string;
  t0: number;
  t1: number;
}
const BUSY = /SQLITE_BUSY|database is locked|database table is locked/i;
const errorSamples: { srv: string; what: string; status: number; text: string }[] = [];

async function call(s: Srv, what: string, url: string, init: RequestInit): Promise<Answer> {
  const t0 = Date.now();
  s.stats.requests++;
  try {
    const res = await fetch(`${s.base}${url}`, init);
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* text */
    }
    const isErr = body?.result?.isError === true || body?.error !== undefined;
    if (res.status >= 500) s.stats.status5xx++;
    if (BUSY.test(text)) s.stats.busy++;
    if ((res.status >= 500 || BUSY.test(text)) && errorSamples.length < 50)
      errorSamples.push({ srv: s.name, what, status: res.status, text: text.slice(0, 300) });
    return { ok: res.ok && !isErr, status: res.status, body, srv: s, what, t0, t1: Date.now() };
  } catch (e) {
    if (s.state === 'up') {
      s.stats.transport++;
      if (errorSamples.length < 50) errorSamples.push({ srv: s.name, what, status: 0, text: String(e).slice(0, 200) });
    } else s.stats.transportWhileStopping++;
    return { ok: false, status: 0, body: null, srv: s, what, t0, t1: Date.now() };
  }
}

let rpcId = 0;
const toolCounts: Record<string, Record<string, number>> = {};
async function tool(s: Srv, name: string, args: unknown): Promise<Answer & { data: any }> {
  const a = await call(s, `mcp:${name}`, '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const c = (toolCounts[`mcp:${name}`] ??= { ok: 0, fail: 0 });
  c[a.ok ? 'ok' : 'fail'] = (c[a.ok ? 'ok' : 'fail'] ?? 0) + 1;
  if (!a.ok && a.status !== 0 && failSamples.length < 40)
    failSamples.push({ what: `mcp:${name}`, srv: s.name, text: JSON.stringify(a.body).slice(0, 300) });
  return { ...a, data: a.body?.result?.structuredContent };
}
async function rest(s: Srv, method: string, path: string, body?: unknown, agent?: string): Promise<Answer> {
  const label = `${method} ${path.replace(/\/[A-Za-z0-9_-]{10,}/g, '/:id')}`;
  const a = await call(s, label, path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(agent ? { 'x-awm-agent-id': agent } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const c = (toolCounts[label] ??= { ok: 0, fail: 0 });
  c[a.ok ? 'ok' : 'fail'] = (c[a.ok ? 'ok' : 'fail'] ?? 0) + 1;
  if (!a.ok && a.status !== 0 && failSamples.length < 40)
    failSamples.push({ what: label, srv: s.name, text: JSON.stringify(a.body).slice(0, 300) });
  return a;
}
const failSamples: { what: string; srv: string; text: string }[] = [];

// ---- WebSocket subscribers --------------------------------------------------------------------------------------

interface Sock {
  srv: string;
  kind: Kind;
  connected: [number, number][]; // [from, to] intervals with an open, subscribed socket
  events: { t: number; type: string; taskId?: string; activityId?: string; questionId?: string }[];
  current?: number;
}
const socks: Record<string, Sock> = {};

function ws(s: Srv): void {
  const sock = (socks[s.name] ??= { srv: s.name, kind: s.kind, connected: [], events: [] });
  const gen = s.gen;
  const sockEnd = () => {
    if (sock.current !== undefined) sock.connected.push([sock.current, Date.now()]);
    sock.current = undefined;
  };
  let w: WebSocket;
  try {
    w = new WebSocket(`ws://127.0.0.1:${s.port}/api/ws`, 'awm.v1');
  } catch {
    return void setTimeout(() => s.gen === gen && s.state === 'up' && ws(s), 1000);
  }
  w.onmessage = (m) => {
    const msg = JSON.parse(String(m.data));
    if (msg.type === 'hello') {
      w.send(JSON.stringify({ type: 'subscribe', projects: '*', hints: true }));
      sock.current = Date.now();
    } else if (msg.type === 'event') {
      const e = msg.event;
      sock.events.push({
        t: Date.now(),
        type: e.type,
        taskId: e.taskId,
        activityId: e.activity?.id,
        questionId: e.questionId,
      });
    }
  };
  w.onclose = () => {
    sockEnd();
    setTimeout(() => s.gen === gen && s.state === 'up' && ws(s), 1000);
  };
  w.onerror = () => {
    /* onclose follows */
  };
  const ping = setInterval(() => {
    if (w.readyState === WebSocket.OPEN) w.send(JSON.stringify({ type: 'ping' }));
    else if (w.readyState === WebSocket.CLOSED) clearInterval(ping);
  }, 20_000);
}

// ---- generator bookkeeping --------------------------------------------------------------------------------------

/** Task writes: a task.changed for taskId must reach the sockets of the other servers. */
const taskWrites: { t0: number; t1: number; srv: string; kind: Kind; taskId: string; what: string }[] = [];
const written = {
  tasks: new Set<string>(),
  notes: new Set<string>(),
  comments: new Set<string>(),
  messages: new Set<string>(),
  questions: new Set<string>(),
  answers: new Set<string>(),
  reservations: new Set<string>(),
};
const numberOwner = new Map<string, string>(); // value -> taskId
const numberConflicts: { value: string; tasks: string[] }[] = [];
const waits = { asked: 0, answered: 0, wokenAnswered: 0, timedOut: 0, failed: 0, latencyMs: [] as number[] };
const lease = { acquired: 0, notAcquired: 0, renewed: 0, released: 0, overlaps: 0, renewFail: 0 };
let leaseHolder: { agent: string; since: number } | null = null;
const anomalies: string[] = [];
let marker = 0;
const mark = () => `mx${RUN}#${++marker}`;

// ---- agents -----------------------------------------------------------------------------------------------------

const PROJECT = `Mixed Run ${RUN}`;
let projectId = '';
let running = true;

async function agent(i: number): Promise<void> {
  let id = '';
  while (!id && running) {
    const r = await tool(pickOf(up()), 'register_agent', {
      name: `mx-agent-${i}`,
      project: PROJECT,
      role: 'implementer',
      protocolVersion: 52,
    });
    id = r.data?.agentId ?? '';
    projectId ||= r.data?.projectId ?? '';
    if (!id) await sleep(1000);
  }
  // Local view of the task, so that no-op writes (same status, same paths, same priority) expect no event.
  let task: { id: string; subtasks: string[]; st: Record<string, string>; paths: Set<string>; prio: string } | null =
    null;
  const srv = () => pickOf(up());
  const other = (s: Srv) => pickOf(up().filter((x) => x !== s).length ? up().filter((x) => x !== s) : up());
  const taskWrite = (a: Answer) => {
    if (a.ok && task)
      taskWrites.push({ t0: a.t0, t1: a.t1, srv: a.srv.name, kind: a.srv.kind, taskId: task.id, what: a.what });
  };
  while (running) {
    await sleep(200 + rnd(1300));
    if (!running || up().length === 0) break;
    if (!task) {
      const title = `${mark()} task of agent ${i}`;
      const viaRest = Math.random() < 0.3;
      const s = srv();
      const c = viaRest
        ? await rest(s, 'POST', '/api/tasks', { projectId, title, subtasks: [{ title: 'one' }, { title: 'two' }] })
        : await tool(s, 'create_task', { agentId: id, title, subtasks: ['one', 'two'], priority: 'p2' });
      const tid = viaRest ? c.body?.id : (c as { data: any }).data?.id;
      if (!c.ok || !tid) continue;
      written.tasks.add(title);
      const cl = await tool(srv(), 'claim_task', { agentId: id, taskId: tid });
      if (!cl.ok) continue;
      const g = await rest(srv(), 'GET', `/api/tasks/${tid}`);
      task = {
        id: tid,
        subtasks: (g.body?.subtasks ?? []).map((x: { id: string }) => x.id),
        st: Object.fromEntries((g.body?.subtasks ?? []).map((x: { id: string; status: string }) => [x.id, x.status])),
        paths: new Set(),
        prio: g.body?.priority ?? '',
      };
      taskWrite(cl);
      continue;
    }
    const roll = rnd(100);
    const s = srv();
    if (roll < 15) {
      const text = `${mark()} note`;
      const r = await tool(s, 'add_note', { agentId: id, taskId: task.id, text });
      if (r.ok) written.notes.add(text);
      taskWrite(r);
    } else if (roll < 25) {
      const st = task.subtasks.length ? pickOf(task.subtasks) : null;
      if (!st) continue;
      const status = pickOf(['in_progress', 'done', 'todo'].filter((x) => x !== task?.st[st]));
      const r = await tool(s, 'update_subtask', { agentId: id, subtaskId: st, status });
      if (r.ok) task.st[st] = status;
      taskWrite(r);
    } else if (roll < 33) {
      const body = `${mark()} comment`;
      const r =
        Math.random() < 0.5
          ? await tool(s, 'add_comment', { agentId: id, taskId: task.id, body })
          : await rest(s, 'POST', `/api/tasks/${task.id}/comments`, { body });
      if (r.ok) written.comments.add(body);
    } else if (roll < 40) {
      const text = `${mark()} message`;
      const r = await tool(s, 'post_message', { agentId: id, projectId, text });
      if (r.ok) written.messages.add(text);
    } else if (roll < 44) {
      await tool(s, 'read_messages', { agentId: id });
    } else if (roll < 50) {
      // Question asked through one server, waited on through another, answered through a third.
      const question = `${mark()} question?`;
      const q = await tool(s, 'ask_human', { agentId: id, taskId: task.id, question, options: ['A', 'B'] });
      const qid = q.data?.questionId;
      if (!qid) continue;
      written.questions.add(question);
      waits.asked++;
      const ws1 = other(s);
      const t = Date.now();
      const wait = tool(ws1, 'wait_for_answer', { agentId: id, questionId: qid, timeoutSeconds: 15 });
      await sleep(400);
      const ans = `${mark()} answer`;
      const a = await rest(other(ws1), 'POST', `/api/questions/${qid}/answer`, { answer: ans });
      if (a.ok) written.answers.add(ans);
      const w = await wait;
      if (!w.ok) waits.failed++;
      else if (w.data?.timedOut) {
        waits.timedOut++;
        if (a.ok && ws1.state === 'up')
          anomalies.push(`t+${elapsed()}s wait_for_answer on ${ws1.name} timed out after answer via ${a.srv.name}`);
      } else {
        waits.answered++;
        if (w.t1 - t > 1000) waits.wokenAnswered++;
        waits.latencyMs.push(w.t1 - a.t1);
      }
    } else if (roll < 62) {
      // One lease name for all agents: contention.
      const r = await tool(s, 'acquire_lease', {
        agentId: id,
        name: 'mx-lock',
        ttlSeconds: 20,
        wait: true,
        timeoutSec: 4,
        taskId: task.id,
      });
      if (!r.data?.acquired) {
        lease.notAcquired++;
        continue;
      }
      lease.acquired++;
      if (leaseHolder && leaseHolder.agent !== id) {
        lease.overlaps++;
        anomalies.push(`t+${elapsed()}s lease mx-lock acquired by ${i} via ${s.name} while held by another agent`);
      }
      leaseHolder = { agent: id, since: Date.now() };
      await sleep(200 + rnd(1500));
      if (Math.random() < 0.4) {
        const rn = await tool(srv(), 'renew_lease', { agentId: id, name: 'mx-lock', ttlSeconds: 20 });
        lease[rn.ok ? 'renewed' : 'renewFail']++;
      }
      if (leaseHolder?.agent === id) leaseHolder = null;
      const rl = await tool(srv(), 'release_lease', { agentId: id, name: 'mx-lock' });
      if (rl.data?.released) lease.released++;
    } else if (roll < 67) {
      const paths = [`src/mixed/${pickOf(['a', 'b', 'c', 'd'])}.ts`, `docs/${i}/**`];
      const fresh = paths.some((x) => !task?.paths.has(x));
      const r = await tool(s, 'reserve_paths', { agentId: id, taskId: task.id, paths });
      if (r.ok) for (const x of paths) task.paths.add(x);
      if (fresh) taskWrite(r);
    } else if (roll < 74) {
      const r = await tool(s, 'reserve_number', { agentId: id, counter: 'mx-num', taskId: task.id, floor: '0' });
      const v = r.data?.reservation?.value;
      if (r.ok && v) {
        written.reservations.add(r.data.reservation.id);
        const owner = numberOwner.get(v);
        if (owner && owner !== task.id) numberConflicts.push({ value: v, tasks: [owner, task.id] });
        else numberOwner.set(v, task.id);
      }
    } else if (roll < 80) {
      const priority = pickOf(['p0', 'p1', 'p2', 'p3'].filter((x) => x !== task?.prio));
      const r = await rest(s, 'PATCH', `/api/tasks/${task.id}`, { priority });
      if (r.ok) task.prio = priority;
      taskWrite(r);
    } else if (roll < 90) {
      if (Math.random() < 0.5) await rest(s, 'GET', `/api/projects/${projectId}/tasks`);
      else await tool(s, 'get_task', { agentId: id, taskId: task.id });
    } else if (roll < 95) {
      const r = await tool(s, 'update_task', {
        agentId: id,
        taskId: task.id,
        status: 'done',
        summary: { changed: 'generated', files: ['src/mixed/a.ts'], remaining: 'none' },
      });
      taskWrite(r);
      if (r.ok) task = null;
    } else {
      await tool(s, 'list_reservations', { agentId: id, counter: 'mx-num' });
    }
  }
}

// ---- monitors ---------------------------------------------------------------------------------------------------

const leaderSamples: { t: number; leaders: string[] }[] = [];
const healthErrors: Record<string, number> = {};
let multiLeader = 0;
async function leaders(): Promise<string[]> {
  const out: string[] = [];
  await Promise.all(
    up().map(async (s) => {
      try {
        const r = await fetch(`${s.base}/api/health/details`);
        if (!r.ok) {
          healthErrors[`${s.name}:${r.status}`] = (healthErrors[`${s.name}:${r.status}`] ?? 0) + 1;
          return;
        }
        if ((await r.json()).leader === true) out.push(s.name);
      } catch {
        /* stopping */
      }
    }),
  );
  return out;
}

const dbChecks = { samples: 0, leaderRows: 0, leaseRowsMax: 0, busy: 0 };
function dbCheck(): void {
  try {
    const d = new Database(DB, { readonly: true, timeout: 2000 });
    try {
      dbChecks.samples++;
      const l = (d.prepare("SELECT count(*) n FROM leases WHERE name = 'leader'").get() as { n: number }).n;
      dbChecks.leaderRows = Math.max(dbChecks.leaderRows, l);
      if (projectId) {
        const n = (
          d
            .prepare(
              "SELECT count(*) n FROM project_leases WHERE project_id = ? AND name = 'mx-lock' AND expires_at > ?",
            )
            .get(projectId, new Date().toISOString()) as { n: number }
        ).n;
        dbChecks.leaseRowsMax = Math.max(dbChecks.leaseRowsMax, n);
      }
    } finally {
      d.close();
    }
  } catch (e) {
    if (BUSY.test(String(e))) dbChecks.busy++;
    else anomalies.push(`t+${elapsed()}s db check: ${String(e).slice(0, 120)}`);
  }
}

function rssSample(): void {
  for (const s of servers) {
    const pid = s.proc?.pid;
    if (!pid || s.state === 'down') continue;
    try {
      const m = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
      if (m) s.rss.push({ t: elapsed(), kb: Number(m[1]) });
    } catch {
      /* gone */
    }
  }
}

const handovers: { t: number; from: string; fromKind: Kind; to: string | null; toKind?: Kind; ms: number | null }[] =
  [];
async function handover(): Promise<void> {
  const ls = await leaders();
  if (ls.length !== 1) {
    anomalies.push(`t+${elapsed()}s handover skipped: leaders = [${ls.join(',')}]`);
    return;
  }
  const from = servers.find((s) => s.name === ls[0]) as Srv;
  const t = Date.now();
  const stopping = stop(from);
  let to: string | null = null;
  while (Date.now() - t < 30_000) {
    const now = await leaders();
    if (now.length > 0) {
      to = now[0] as string;
      break;
    }
    await sleep(200);
  }
  const ms = to ? Date.now() - t : null;
  handovers.push({
    t: elapsed(),
    from: from.name,
    fromKind: from.kind,
    to,
    toKind: servers.find((s) => s.name === to)?.kind,
    ms,
  });
  console.log(`t+${elapsed()}s handover ${from.name} -> ${to} in ${ms} ms`);
  await stopping;
  await sleep(10_000);
  await start(from);
}

// ---- checks at the end ------------------------------------------------------------------------------------------

function wasConnected(sock: Sock, from: number, to: number): boolean {
  return sock.connected.some(([a, b]) => a <= from && b >= to);
}

function eventChecks() {
  for (const s of Object.values(socks)) if (s.current !== undefined) s.connected.push([s.current, Date.now()]);
  // (1) task writes through server X reach the sockets of the other servers within 5 s (task.changed, or
  // subtask.changed for update_subtask).
  const byTask: Record<string, Map<string, number[]>> = {};
  for (const s of Object.values(socks)) {
    const m = new Map<string, number[]>();
    for (const e of s.events)
      if ((e.type === 'task.changed' || e.type === 'subtask.changed') && e.taskId)
        m.set(e.taskId, [...(m.get(e.taskId) ?? []), e.t]);
    byTask[s.srv] = m;
  }
  const delivery: Record<string, { expected: number; missed: number; ms: number[] }> = {};
  const missedBy: Record<string, number> = {};
  for (const w of taskWrites)
    for (const s of Object.values(socks)) {
      if (!wasConnected(s, w.t0 - 1000, w.t1 + 5000)) continue;
      const key = `${w.kind}->${s.kind}${w.srv === s.srv ? ' (same)' : ''}`;
      const d = (delivery[key] ??= { expected: 0, missed: 0, ms: [] });
      d.expected++;
      const hit = (byTask[s.srv]?.get(w.taskId) ?? []).find((t) => t >= w.t0 && t <= w.t1 + 5000);
      if (hit === undefined) {
        d.missed++;
        missedBy[`${w.what} via ${w.kind}`] = (missedBy[`${w.what} via ${w.kind}`] ?? 0) + 1;
      } else d.ms.push(Math.max(0, hit - w.t1));
    }
  // (2) hinted activity ids: each socket sees each id at most once, and every socket connected around it sees it.
  const first = new Map<string, number>();
  const dup: Record<string, number> = {};
  const missedHints: Record<string, number> = {};
  for (const s of Object.values(socks)) {
    const seen = new Set<string>();
    for (const e of s.events) {
      if (!e.activityId) continue;
      if (seen.has(e.activityId)) dup[s.srv] = (dup[s.srv] ?? 0) + 1;
      seen.add(e.activityId);
      first.set(e.activityId, Math.min(first.get(e.activityId) ?? Infinity, e.t));
    }
    (s as Sock & { seen?: Set<string> }).seen = seen;
  }
  for (const [aid, t] of first)
    for (const s of Object.values(socks) as (Sock & { seen: Set<string> })[])
      if (wasConnected(s, t - 2000, t + 5000) && !s.seen.has(aid)) missedHints[s.srv] = (missedHints[s.srv] ?? 0) + 1;
  const summary = Object.fromEntries(
    Object.entries(delivery).map(([k, d]) => [k, { expected: d.expected, missed: d.missed, ...stats(d.ms) }]),
  );
  return {
    eventsPerSocket: Object.fromEntries(Object.values(socks).map((s) => [s.srv, s.events.length])),
    taskWriteDelivery: summary,
    taskWriteMissedBy: missedBy,
    hintedActivityIds: first.size,
    duplicatedHints: dup,
    missedHints,
  };
}

function stats(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  const q = (f: number) => s[Math.min(s.length - 1, Math.floor(f * s.length))] ?? 0;
  return { n: s.length, median: q(0.5), p95: q(0.95), max: s[s.length - 1] ?? 0 };
}

function reconcile() {
  const d = new Database(DB, { readonly: true });
  try {
    const like = `mx${RUN}#%`;
    const col = (sql: string) => new Set((d.prepare(sql).all(like) as { v: string }[]).map((r) => r.v));
    const inDb = {
      tasks: col('SELECT title v FROM tasks WHERE title LIKE ?'),
      notes: col('SELECT body v FROM note_entries WHERE body LIKE ?'),
      comments: col('SELECT body v FROM task_comments WHERE body LIKE ?'),
      messages: col('SELECT text v FROM messages WHERE text LIKE ?'),
      questions: col('SELECT question v FROM questions WHERE question LIKE ?'),
      answers: col('SELECT answer v FROM questions WHERE answer LIKE ?'),
    };
    const out: Record<string, { written: number; found: number; missing: number }> = {};
    for (const [k, set] of Object.entries(inDb)) {
      const w = written[k as keyof typeof written];
      out[k] = {
        written: w.size,
        found: [...w].filter((x) => set.has(x)).length,
        missing: [...w].filter((x) => !set.has(x)).length,
      };
    }
    const res = new Set(
      (d.prepare("SELECT id FROM number_reservations WHERE counter = 'mx-num'").all() as { id: string }[]).map(
        (r) => r.id,
      ),
    );
    out.reservations = {
      written: written.reservations.size,
      found: [...written.reservations].filter((x) => res.has(x)).length,
      missing: [...written.reservations].filter((x) => !res.has(x)).length,
    };
    const dupActive = d
      .prepare(
        "SELECT value, count(*) n FROM number_reservations WHERE counter = 'mx-num' AND status = 'active' GROUP BY project_id, value HAVING n > 1",
      )
      .all().length;
    const integrity = (d.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[])
      .map((r) => r.integrity_check)
      .join('; ');
    const origins = d.prepare('SELECT count(DISTINCT origin) n, count(*) rows FROM server_events').get();
    // Messages keep only the newest 1000 per project (post-time retention); every post leaves a message.posted row.
    const posted = projectId
      ? (
          d
            .prepare("SELECT count(*) n FROM activity WHERE project_id = ? AND type = 'message.posted'")
            .get(projectId) as {
            n: number;
          }
        ).n
      : 0;
    return {
      rows: out,
      messagePostedActivity: posted,
      duplicateActiveNumbers: dupActive,
      integrity,
      serverEvents: origins,
    };
  } finally {
    d.close();
  }
}

function grepLogs() {
  const pat = { busy: BUSY, panic: /panicked|panic:/i, error: /"level":(50|60)|\bERROR\b|level=error/ };
  const out: Record<string, Record<string, number>> = {};
  const samples: string[] = [];
  for (const f of logs) {
    const name = f.slice(DIR.length + 1);
    const text = readFileSync(f, 'utf8');
    out[name] = {};
    for (const [k, re] of Object.entries(pat)) {
      const lines = text.split('\n').filter((l) => re.test(l));
      out[name][k] = lines.length;
      for (const l of lines.slice(0, 3)) if (samples.length < 30) samples.push(`${name}: ${l.slice(0, 240)}`);
    }
  }
  return { counts: out, samples };
}

// ---- main -------------------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  freshCopy();
  // Node first (migrations are already applied in the copy; the order should not matter).
  for (const s of servers) await start(s);
  console.log(`up: ${servers.map((s) => `${s.name}=${s.proc?.pid}`).join(' ')} run=${RUN}`);
  const end = T0 + MINUTES * 60_000;
  const timers = [
    setInterval(rssSample, 30_000),
    setInterval(dbCheck, 2_000),
    setInterval(async () => {
      const ls = await leaders();
      leaderSamples.push({ t: elapsed(), leaders: ls });
      if (ls.length > 1) {
        multiLeader++;
        anomalies.push(`t+${elapsed()}s two leaders: ${ls.join(',')}`);
      }
    }, 5_000),
    setInterval(() => {
      const r = servers.map(
        (s) => `${s.name}:${s.state} req=${s.stats.requests} 5xx=${s.stats.status5xx} busy=${s.stats.busy}`,
      );
      console.log(`t+${elapsed()}s ${r.join(' | ')} anomalies=${anomalies.length}`);
    }, 60_000),
  ];
  rssSample();
  const agentsDone = Array.from({ length: AGENTS }, (_, i) => agent(i + 1));
  let nextHandover = T0 + HANDOVER_MS;
  while (Date.now() < end) {
    await sleep(1000);
    if (Date.now() >= nextHandover && Date.now() < end - 60_000) {
      await handover();
      nextHandover = Date.now() + HANDOVER_MS;
    }
  }
  running = false;
  await Promise.all(agentsDone);
  await sleep(6000); // last relay ticks
  for (const t of timers) clearInterval(t);
  rssSample();
  const exit: Record<string, number | null> = {};
  for (const s of servers) exit[s.name] = await stop(s);
  const report = {
    run: RUN,
    minutes: +((Date.now() - T0) / 60_000).toFixed(1),
    agents: AGENTS,
    servers: servers.map((s) => ({ name: s.name, kind: s.kind, pids: s.pids, ...s.stats })),
    exit,
    handovers,
    leader: {
      samples: leaderSamples.length,
      multiLeader,
      noLeaderSamples: leaderSamples.filter((x) => x.leaders.length === 0).length,
      healthErrors,
    },
    dbChecks,
    lease,
    waits: { ...waits, latencyMs: stats(waits.latencyMs) },
    numbers: { distinct: numberOwner.size, conflicts: numberConflicts.length },
    events: eventChecks(),
    reconcile: reconcile(),
    logs: grepLogs(),
    rss: Object.fromEntries(
      servers.map((s) => {
        const kb = s.rss.map((x) => x.kb);
        return [
          s.name,
          {
            samples: kb.length,
            firstMb: +((kb[0] ?? 0) / 1024).toFixed(1),
            maxMb: +(Math.max(...kb) / 1024).toFixed(1),
            lastMb: +((kb[kb.length - 1] ?? 0) / 1024).toFixed(1),
            series: s.rss,
          },
        ];
      }),
    ),
    calls: toolCounts,
    anomalies,
    errorSamples,
    failSamples,
  };
  writeFileSync(OUT, JSON.stringify(report, null, 2));
  const { series: _s, ...rest } = report as never as { series: unknown };
  void _s;
  console.log(
    JSON.stringify(
      {
        ...rest,
        rss: Object.fromEntries(Object.entries(report.rss).map(([k, v]) => [k, { ...v, series: undefined }])),
        calls: undefined,
      },
      null,
      1,
    ),
  );
  console.log(`report: ${OUT}`);
  process.exit(0); // reconnect / ping timers of the sockets
}

main().catch(async (e) => {
  console.error(e);
  for (const s of servers) if (s.proc?.pid && s.proc.exitCode === null) s.proc.kill('SIGKILL');
  process.exit(1);
});
