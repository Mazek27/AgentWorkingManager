// Writes a `.dump` of a board with GENERATED data of about the live size, as the seed of the load test.
//   node scripts/pg-test.mjs -- pnpm --filter @awm/parity exec tsx load-seed.ts <seed.dump>
// (AWM_PARITY_TARGET = the awm binary, as an absolute path.) See docs/load-test.md.

import { writeFileSync } from 'node:fs';
import { startTarget } from './harness.js';
import { pgTool, psql } from './pg.js';

const file = process.argv[2];
if (!file) throw new Error('usage: tsx load-seed.ts <seed.dump>');

const rnd = (n: number): number => Math.floor(Math.random() * n);
const pickOf = <T>(a: T[]): T => a[rnd(a.length)] as T;
const WORDS = 'board task agent server query index handoff review deploy branch commit test lease note message'.split(
  ' ',
);
const text = (chars: number): string => {
  let s = '';
  const n = chars / 2 + rnd(chars);
  while (s.length < n) s += `${pickOf(WORDS)} `;
  return s.trim();
};
const id = (p: string, i: number): string => `${p}${String(i).padStart(20 - p.length, '0')}`;
const now = Date.now();
const ago = (days: number): string => new Date(now - Math.random() * days * 864e5).toISOString();
const statements: string[] = [];
const literal = (v: unknown): string =>
  v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replaceAll("'", "''")}'`;
const insert = (table: string, row: Record<string, unknown>): void => {
  statements.push(
    `insert into ${table} (${Object.keys(row).join()}) values (${Object.values(row).map(literal).join()});`,
  );
};

// Activity types in about the proportions of the calls of the real board.
const TYPES: [string, number][] = [
  ['subtask.status_changed', 30],
  ['note.added', 18],
  ['task.status_changed', 9],
  ['criterion.updated', 8],
  ['links.changed', 8],
  ['message.posted', 7],
  ['agent.registered', 6],
  ['task.updated', 5],
  ['task.created', 3],
  ['task.claimed', 3],
  ['task.check_reported', 2],
  ['lease.acquired', 1],
];
const TYPE_POOL = TYPES.flatMap(([t, w]) => Array<string>(w).fill(t));
// tasks and agents per project; the first is the busiest one, which the agents of the load test share.
const PROJECTS = [
  { name: 'busy', tasks: 2500, agents: 1000 },
  { name: 'second', tasks: 800, agents: 350 },
  { name: 'third', tasks: 300, agents: 150 },
];
const ACTIVITY = 215_000;
const MESSAGES = 15_000;
const total = PROJECTS.reduce((a, p) => a + p.tasks, 0);

const generate = (): void => {
  let t = 0;
  let a = 0;
  let s = 0;
  let c = 0;
  let m = 0;
  let e = 0;
  PROJECTS.forEach((p, pi) => {
    const projectId = id('proj', pi);
    insert('projects', {
      id: projectId,
      name: p.name,
      key: p.name.toUpperCase(),
      next_task_number: p.tasks + 1,
      created_at: ago(1),
      updated_at: ago(1),
    });
    const agents = Array.from({ length: p.agents }, () => {
      const agentId = id('agent', a);
      const at = ago(90);
      insert('agents', {
        id: agentId,
        name: `agent-${a++}`,
        project_id: projectId,
        registered_at: at,
        last_seen_at: at,
      });
      return agentId;
    });
    const tasks = Array.from({ length: p.tasks }, (_, n) => {
      const taskId = id('task', t++);
      const at = ago(90);
      const r = Math.random();
      const status = r < 0.9 ? 'done' : r < 0.96 ? 'todo' : r < 0.99 ? 'in_progress' : 'blocked';
      insert('tasks', {
        id: taskId,
        project_id: projectId,
        number: n + 1,
        title: text(60),
        description: text(1500),
        notes: text(800),
        status,
        assigned_agent_id: status === 'todo' ? null : pickOf(agents),
        position: n,
        summary:
          status === 'done' ? JSON.stringify({ changed: text(600), files: ['src/a.ts'], remaining: text(100) }) : null,
        files: JSON.stringify(['src/a.ts', 'src/b.ts']),
        // What the archive sweep does with done tasks older than two weeks.
        archived_at: status === 'done' && at < new Date(now - 14 * 864e5).toISOString() ? at : null,
        created_at: at,
        updated_at: at,
      });
      for (let i = rnd(9); i > 0; i--)
        insert('subtasks', {
          id: id('sub', s++),
          task_id: taskId,
          title: text(60),
          status: status === 'done' ? 'done' : 'todo',
          notes: text(300),
          position: i,
          created_at: at,
          updated_at: at,
        });
      for (let i = rnd(7); i > 0; i--)
        insert('task_criteria', {
          id: id('crit', c++),
          task_id: taskId,
          text: text(100),
          done: status === 'done' ? '1' : '0',
          position: i,
          created_at: at,
          updated_at: at,
        });
      return taskId;
    });
    for (let i = Math.round((MESSAGES * p.tasks) / total); i > 0; i--)
      insert('messages', {
        id: id('msg', m++),
        project_id: projectId,
        from_agent_id: pickOf(agents),
        from_name: 'agent',
        to_agent_id: Math.random() < 0.5 ? pickOf(agents) : null,
        text: text(250),
        created_at: ago(90),
      });
    const rows = Math.round((ACTIVITY * p.tasks) / total);
    // Oldest first, as the real log is appended.
    for (let i = 0; i < rows; i++)
      insert('activity', {
        id: id('act', e++),
        project_id: projectId,
        task_id: pickOf(tasks),
        agent_id: pickOf(agents),
        agent_name: 'agent',
        type: pickOf(TYPE_POOL),
        payload: JSON.stringify({ title: text(60), from: 'todo', to: 'done', text: text(550) }),
        created_at: new Date(now - (1 - i / rows) * 90 * 864e5).toISOString(),
      });
  });
};

const target = await startTarget(); // migrates the empty database
await target.stop();
psql(target.database, 'drop schema parity cascade'); // the insert-order triggers of the scenarios
generate();
psql(target.database, `begin;\n${statements.join('\n')}\ncommit;`);
writeFileSync(file, pgTool('pg_dump', target.database, ['-Fc']));
await target.dispose();
console.log(`${statements.length} rows written to ${file}`);
