import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { openDb } from './index.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migrations.js';
import { healTaskKeys } from './task-keys.js';

const TASK_KEYS = MIGRATIONS.find((m) => m.id.endsWith('_task_keys'))!.id;
const before = MIGRATIONS.filter((m) => m.id < TASK_KEYS);
const upTo = MIGRATIONS.filter((m) => m.id <= TASK_KEYS);

function seed(sqlite: Database.Database) {
  const addProject = sqlite.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)');
  const addTask = sqlite.prepare(
    'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at, deleted_at, archived_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)',
  );
  addProject.run('p1', 'AgentWorkingManager', '2026-01-01T00:00:00.000Z', 'x');
  addProject.run('p2', 'Agent Web Monitor', '2026-01-02T00:00:00.000Z', 'x');
  addProject.run('p3', 'board', '2026-01-03T00:00:00.000Z', 'x');
  // Inserted out of creation order: numbering follows created_at, then rowid.
  addTask.run('t3', 'p1', 'Third', 'todo', '2026-01-03T00:00:00.000Z', 'x', null, null);
  addTask.run('t1', 'p1', 'First (deleted)', 'todo', '2026-01-01T00:00:00.000Z', 'x', '2026-02-01T00:00:00.000Z', null);
  addTask.run(
    't2',
    'p1',
    'Second (archived)',
    'done',
    '2026-01-02T00:00:00.000Z',
    'x',
    null,
    '2026-02-01T00:00:00.000Z',
  );
  addTask.run('t2b', 'p1', 'Same time, later rowid', 'todo', '2026-01-02T00:00:00.000Z', 'x', null, null);
  addTask.run('u1', 'p2', 'Other project', 'todo', '2026-01-05T00:00:00.000Z', 'x', null, null);
}

const keys = (sqlite: Database.Database) =>
  sqlite.prepare('SELECT id, key, next_task_number AS next FROM projects ORDER BY id').all();
const numbers = (sqlite: Database.Database) =>
  Object.fromEntries(
    (sqlite.prepare('SELECT id, number FROM tasks').all() as { id: string; number: number }[]).map((r) => [
      r.id,
      r.number,
    ]),
  );

describe(`migration ${TASK_KEYS}`, () => {
  it('adds the columns and indexes on a fresh DB', () => {
    const { sqlite } = openDb(':memory:');
    const cols = (t: string) =>
      sqlite.pragma(`table_info(${t})`) as { name: string; notnull: number; dflt_value: unknown }[];
    expect(cols('projects').find((c) => c.name === 'key')).toMatchObject({ notnull: 0 });
    expect(cols('projects').find((c) => c.name === 'next_task_number')).toMatchObject({ notnull: 1, dflt_value: '1' });
    expect(cols('tasks').find((c) => c.name === 'number')).toMatchObject({ notnull: 0 });
    const indexes = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").pluck().all();
    expect(indexes).toEqual(expect.arrayContaining(['projects_key_uq', 'tasks_project_number_uq']));
  });

  it('backfills keys and numbers in creation order (deleted and archived included); idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(sqlite, before);
    seed(sqlite);
    expect(runMigrations(sqlite, upTo)).toEqual([TASK_KEYS]);
    expect(keys(sqlite)).toEqual([
      { id: 'p1', key: 'AWM', next: 5 },
      { id: 'p2', key: 'AWM2', next: 2 },
      { id: 'p3', key: 'BOA', next: 1 },
    ]);
    expect(numbers(sqlite)).toEqual({ t1: 1, t2: 2, t2b: 3, t3: 4, u1: 1 });
    expect(runMigrations(sqlite, upTo)).toEqual([]);
    expect(healTaskKeys(sqlite)).toEqual({ projects: 0, tasks: 0 });
    expect(numbers(sqlite)).toEqual({ t1: 1, t2: 2, t2b: 3, t3: 4, u1: 1 });
    sqlite.close();
  });

  it('heal fills only NULL rows (an older server wrote them) and never reuses numbers', () => {
    const { sqlite } = openDb(':memory:');
    seed(sqlite);
    healTaskKeys(sqlite);
    // A purge left a gap: the counter stays ahead of the highest number in use.
    sqlite.prepare("DELETE FROM tasks WHERE id = 't3'").run();
    sqlite
      .prepare(
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p4', 'AWM', '2026-03-01T00:00:00.000Z', 'x')",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES ('t5', 'p1', 'New', 'todo', 0, '2026-03-01T00:00:00.000Z', 'x')",
      )
      .run();
    expect(healTaskKeys(sqlite)).toEqual({ projects: 1, tasks: 1 });
    expect(numbers(sqlite)).toMatchObject({ t1: 1, t2: 2, t2b: 3, t5: 5 });
    expect(keys(sqlite)).toEqual(
      expect.arrayContaining([
        { id: 'p1', key: 'AWM', next: 6 },
        { id: 'p4', key: 'AWM3', next: 1 },
      ]),
    );
  });

  it('heal lifts a counter that is behind the numbers in use', () => {
    const { sqlite } = openDb(':memory:');
    seed(sqlite);
    healTaskKeys(sqlite);
    sqlite.prepare("UPDATE projects SET next_task_number = 2 WHERE id = 'p1'").run();
    healTaskKeys(sqlite);
    expect(sqlite.prepare("SELECT next_task_number FROM projects WHERE id = 'p1'").pluck().get()).toBe(5);
  });

  it('unique indexes reject a duplicate key (any case) and a duplicate number per project', () => {
    const { sqlite } = openDb(':memory:');
    seed(sqlite);
    healTaskKeys(sqlite);
    expect(() => sqlite.prepare("UPDATE projects SET key = 'awm' WHERE id = 'p3'").run()).toThrow(/UNIQUE/);
    expect(() => sqlite.prepare("UPDATE tasks SET number = 1 WHERE id = 't3'").run()).toThrow(/UNIQUE/);
    // The same number in another project is fine.
    sqlite.prepare("UPDATE tasks SET number = 4 WHERE id = 'u1'").run();
  });
});
