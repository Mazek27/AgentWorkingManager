// Load generator: N simulated agents against a throwaway server that runs on a COPY of a backup file.
//   pnpm load --db <backup.db> [--agents 20,100,500] [--duration 60] [--think-ms 1000] [--read-ratio 3] [--out report.json]
// Target = the harness target (AWM_PARITY_TARGET, default the built Node server), so the same run works against Rust.
// Not part of `pnpm parity` (no scenarios, no goldens). Report: docs/load-test.md.

import { writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import Database from 'better-sqlite3';
import { startTarget, type Target } from './harness.js';

type Args = Record<string, string>;
const argv: Args = {};
for (let i = 2; i < process.argv.length; i += 2)
  argv[(process.argv[i] as string).replace(/^--/, '')] = process.argv[i + 1] as string;
const DB = argv.db;
if (!DB)
  throw new Error(
    'usage: pnpm load --db <backup.db> [--agents 20,100,500] [--duration 60] [--think-ms 1000] [--read-ratio 3] [--out file.json]',
  );
const LEVELS = (argv.agents ?? '20,100,500').split(',').map(Number);
const DURATION_S = Number(argv.duration ?? 60);
const THINK_MS = Number(argv['think-ms'] ?? 1000);
const READ_RATIO = Number(argv['read-ratio'] ?? 3);

// ---- call mix -------------------------------------------------------------------------------------------------
// Writes: the activity log of the last 30 days (the only per-call record in a backup: the tool trace is live-only).
// Each activity type is one write call; types without a mapping are dropped. Reads are not logged anywhere, so
// their share is the --read-ratio assumption (reads per write), split by a fixed guess.
const WRITE_MAP: Record<string, string> = {
  'note.added': 'add_note',
  'subtask.status_changed': 'update_subtask',
  'subtask.updated': 'update_subtask',
  'subtask.created': 'add_subtasks',
  'links.changed': 'add_links',
  'agent.registered': 'register_agent',
  'task.status_changed': 'update_task',
  'task.updated': 'update_task',
  'task.created': 'create_task',
  'task.claimed': 'create_task',
  'criterion.updated': 'update_criterion',
  'message.posted': 'post_message',
  'task.check_reported': 'report_check',
  'lease.acquired': 'lease',
};
const READ_SPLIT: Record<string, number> = {
  get_task: 0.4,
  list_tasks: 0.2,
  read_messages: 0.15,
  'rest:task': 0.1,
  'rest:tasks_page': 0.1,
  'rest:activity': 0.05,
};

export function deriveMix(dbFile: string): { weights: Record<string, number>; rows: number; since: string } {
  const db = new Database(dbFile, { readonly: true });
  const since = new Date(Date.now() - 30 * 864e5).toISOString();
  const rows = db.prepare('select type, count(*) c from activity where created_at > ? group by type').all(since) as {
    type: string;
    c: number;
  }[];
  db.close();
  const writes: Record<string, number> = {};
  let mapped = 0;
  for (const r of rows) {
    const call = WRITE_MAP[r.type];
    if (!call) continue;
    writes[call] = (writes[call] ?? 0) + r.c;
    mapped += r.c;
  }
  // Writes share 1/(1+R) of all calls, reads R/(1+R).
  const weights: Record<string, number> = {};
  for (const [k, v] of Object.entries(writes)) weights[k] = v / mapped / (1 + READ_RATIO);
  for (const [k, v] of Object.entries(READ_SPLIT)) weights[k] = (v * READ_RATIO) / (1 + READ_RATIO);
  return { weights, rows: mapped, since };
}

function pick(weights: Record<string, number>, r: number): string {
  let acc = 0;
  const keys = Object.keys(weights);
  for (const k of keys) {
    acc += weights[k] as number;
    if (r < acc) return k;
  }
  return keys[keys.length - 1] as string;
}

// ---- measurement ----------------------------------------------------------------------------------------------
interface Stat {
  lat: number[];
  errors: number;
  busy: number;
  http5xx: number;
  timeouts: number;
}
const newStat = (): Stat => ({ lat: [], errors: 0, busy: 0, http5xx: 0, timeouts: 0 });
const pct = (a: number[], p: number): number => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] as number;
};
const rnd = (n: number): number => Math.floor(Math.random() * n);
const hex = (): string => Array.from({ length: 40 }, () => rnd(16).toString(16)).join('');
const exp = (mean: number): number => -Math.log(1 - Math.random()) * mean;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface Agent {
  agentId: string;
  taskId: string;
  subtaskIds: string[];
  criterionIds: string[];
  n: number;
}

async function runLevel(n: number, weights: Record<string, number>) {
  const target = await startTarget({}, DB);
  const stats = new Map<string, Stat>();
  const writeCalls = new Set(Object.values(WRITE_MAP));
  let writes = 0;
  let measuring = false;
  const record = (name: string, ms: number, err?: string): void => {
    if (!measuring) return;
    const st = stats.get(name) ?? newStat();
    stats.set(name, st);
    st.lat.push(ms);
    if (writeCalls.has(name)) writes++;
    if (err) {
      st.errors++;
      if (/SQLITE_BUSY|database is locked|busy/i.test(err)) st.busy++;
      if (/^HTTP 5\d\d/.test(err)) st.http5xx++;
      if (/timeout|abort/i.test(err)) st.timeouts++;
    }
  };
  const timed = async (name: string, f: () => Promise<{ err?: string; value?: any }>): Promise<any> => {
    const t0 = performance.now();
    let r: { err?: string; value?: any };
    try {
      r = await f();
    } catch (e) {
      r = { err: String(e) };
    }
    record(name, performance.now() - t0, r.err);
    return r.value;
  };
  const tool = (name: string, call: string, args: Record<string, unknown>) =>
    timed(name, async () => {
      const r = await target.tool(call, args);
      if (r.rpcError) return { err: `rpc ${JSON.stringify(r.rpcError)}` };
      if (r.isError) return { err: String(r.content?.[0]?.text ?? 'isError') };
      return { value: r.structuredContent };
    });
  const rest = (name: string, path: string) =>
    timed(name, async () => {
      const r = await target.rest('GET', path);
      return r.status >= 400 ? { err: `HTTP ${r.status}` } : { value: r.body };
    });

  // Busiest project of the copy: agents share it, like the real board.
  const projects = (await target.rest('GET', '/api/projects')).body as {
    id: string;
    name: string;
    taskCount?: number;
  }[];
  const db = new Database(target.dbPath, { readonly: true });
  const top = db
    .prepare(
      'select p.id, p.name from projects p order by (select count(*) from tasks t where t.project_id = p.id) desc limit 1',
    )
    .get() as {
    id: string;
    name: string;
  };
  db.close();
  void projects;

  // Setup (not measured): register + one task with 3 subtasks and 2 criteria per agent.
  const agents: Agent[] = [];
  const setup = async (i: number): Promise<void> => {
    const reg = await target.tool('register_agent', { name: `load-${i}`, project: top.name });
    const agentId = reg.structuredContent.agentId as string;
    const t = (
      await target.tool('create_task', {
        agentId,
        title: `load task ${i}`,
        subtasks: ['a', 'b', 'c'],
        criteria: ['x', 'y'],
      })
    ).structuredContent;
    const full = (await target.tool('get_task', { taskId: t.id, agentId, view: 'full' })).structuredContent;
    agents[i] = {
      agentId,
      taskId: t.id,
      subtaskIds: (full.subtasks ?? []).map((s: { id: string }) => s.id),
      criterionIds: (full.criteria ?? []).map((c: { id: string }) => c.id),
      n: 0,
    };
  };
  for (let i = 0; i < n; i += 25)
    await Promise.all(Array.from({ length: Math.min(25, n - i) }, (_, j) => setup(i + j)));

  const doCall = async (a: Agent, kind: string): Promise<void> => {
    a.n++;
    const base = { agentId: a.agentId };
    switch (kind) {
      case 'add_note':
        return void (await tool(kind, kind, {
          ...base,
          taskId: a.taskId,
          text: `note ${a.n} ${'lorem ipsum '.repeat(20)}`,
        }));
      case 'update_subtask':
        return void (await tool(kind, kind, {
          ...base,
          subtaskId: a.subtaskIds[rnd(a.subtaskIds.length)],
          status: ['todo', 'in_progress', 'done'][rnd(3)],
        }));
      case 'add_subtasks':
        return void (await tool(kind, kind, { ...base, taskId: a.taskId, titles: [`step ${a.n}`] }));
      case 'add_links':
        return void (await tool(kind, kind, {
          ...base,
          taskId: a.taskId,
          commits: [hex()],
          files: [`src/f${rnd(50)}.ts`],
        }));
      case 'register_agent':
        return void (await tool(kind, kind, { name: `load-${agents.indexOf(a)}`, project: top.name }));
      case 'update_task':
        return void (await tool(kind, kind, { ...base, taskId: a.taskId, status: ['in_progress', 'blocked'][rnd(2)] }));
      case 'create_task':
        return void (await tool(kind, kind, { ...base, title: `load extra ${a.n}`, subtasks: ['s1', 's2'] }));
      case 'update_criterion':
        return void (await tool(kind, kind, {
          ...base,
          criterionId: a.criterionIds[rnd(a.criterionIds.length)],
          done: Math.random() < 0.5,
        }));
      case 'post_message':
        return void (await tool(kind, kind, { ...base, text: `hello ${a.n}` }));
      case 'report_check':
        return void (await tool(kind, kind, {
          ...base,
          taskId: a.taskId,
          kind: 'test',
          status: 'passed',
          command: 'vitest related',
          total: 12,
          durationMs: 1500,
        }));
      case 'lease': {
        // Ten lease names shared by all agents; a held one is a normal answer, not an error.
        const name = `load-${rnd(10)}`;
        const got = await tool(kind, 'acquire_lease', { ...base, name, ttlSeconds: 30 });
        if (got?.acquired !== false) await tool('lease_release', 'release_lease', { ...base, name });
        return;
      }
      case 'get_task':
        return void (await tool(kind, kind, { ...base, taskId: a.taskId }));
      case 'list_tasks':
        return void (await tool(kind, kind, base));
      case 'read_messages':
        return void (await tool(kind, kind, { ...base, limit: 20 }));
      case 'rest:task':
        return void (await rest(kind, `/api/tasks/${a.taskId}`));
      case 'rest:tasks_page':
        return void (await rest(kind, `/api/projects/${top.id}/tasks/page?limit=50`));
      case 'rest:activity':
        return void (await rest(kind, `/api/projects/${top.id}/activity?limit=50`));
    }
  };

  // Probe: /api/health every 100 ms. It touches no database, so its latency is the event-loop / accept-queue wait.
  const probe = newStat();
  let stop = false;
  const probeLoop = (async () => {
    while (!stop) {
      const t0 = performance.now();
      try {
        await fetch(`${target.baseURL}/api/health`);
        if (measuring) probe.lat.push(performance.now() - t0);
      } catch {
        probe.errors++;
      }
      await sleep(100);
    }
  })();

  const metricsBefore = await metricsSnapshot(target);
  measuring = true;
  const t0 = performance.now();
  const loops = agents.map(async (a) => {
    await sleep(rnd(THINK_MS)); // desynchronise the agents
    while (!stop) {
      await doCall(a, pick(weights, Math.random()));
      await sleep(exp(THINK_MS));
    }
  });
  await sleep(DURATION_S * 1000);
  measuring = false;
  const elapsed = (performance.now() - t0) / 1000;
  stop = true;
  await Promise.all([...loops, probeLoop]);
  const metricsAfter = await metricsSnapshot(target);
  await target.dispose();

  const per: Record<string, unknown> = {};
  let total = 0;
  let errors = 0;
  let busy = 0;
  for (const [k, st] of [...stats].sort()) {
    total += st.lat.length;
    errors += st.errors;
    busy += st.busy;
    per[k] = {
      count: st.lat.length,
      p50: +pct(st.lat, 50).toFixed(1),
      p99: +pct(st.lat, 99).toFixed(1),
      errors: st.errors,
      busy: st.busy,
      http5xx: st.http5xx,
      timeouts: st.timeouts,
    };
  }
  return {
    agents: n,
    durationS: +elapsed.toFixed(1),
    calls: total,
    callsPerSec: +(total / elapsed).toFixed(1),
    writesPerSec: +(writes / elapsed).toFixed(1),
    errors,
    busyErrors: busy,
    healthProbe: {
      p50: +pct(probe.lat, 50).toFixed(1),
      p99: +pct(probe.lat, 99).toFixed(1),
      max: +Math.max(0, ...probe.lat).toFixed(1),
      samples: probe.lat.length,
    },
    serverMetrics: { before: metricsBefore, after: metricsAfter },
    perCall: per,
  };
}

/** Server-side counters from `/metrics` (Prometheus text): total HTTP requests, summed request seconds, rss. */
async function metricsSnapshot(t: Target): Promise<Record<string, number>> {
  const text = String((await t.rest('GET', '/metrics')).body);
  const sum = (re: RegExp): number => [...text.matchAll(re)].reduce((a, m) => a + Number(m[1]), 0);
  return {
    httpRequests: sum(/^awm_http_request_duration_seconds_count\{[^}]*\} (\S+)$/gm),
    httpSeconds: +sum(/^awm_http_request_duration_seconds_sum\{[^}]*\} (\S+)$/gm).toFixed(2),
    rssMb: +(sum(/^process_resident_memory_bytes (\S+)$/gm) / 1048576).toFixed(0),
  };
}

const mix = deriveMix(DB);
const report: Record<string, unknown> = {
  machine: { cpus: cpus().length, cpuModel: cpus()[0]?.model, ramGb: +(totalmem() / 2 ** 30).toFixed(1) },
  settings: { durationS: DURATION_S, thinkMs: THINK_MS, readRatio: READ_RATIO, db: DB },
  mix: {
    activityRowsUsed: mix.rows,
    since: mix.since,
    weights: Object.fromEntries(Object.entries(mix.weights).map(([k, v]) => [k, +v.toFixed(4)])),
  },
  runs: [] as unknown[],
};
for (const n of LEVELS) {
  const t0 = Date.now();
  console.error(`[load] ${n} agents for ${DURATION_S}s ...`);
  const r = await runLevel(n, mix.weights);
  (report.runs as unknown[]).push({ ...r, wallS: +((Date.now() - t0) / 1000).toFixed(0) });
  console.error(
    `[load] ${n}: ${r.callsPerSec} calls/s, ${r.writesPerSec} writes/s, ${r.errors} errors, health p99 ${r.healthProbe.p99} ms`,
  );
}
const json = JSON.stringify(report, null, 2);
if (argv.out) writeFileSync(argv.out, json);
else console.log(json);
