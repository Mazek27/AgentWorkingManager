import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetLogger } from '../log.js';
import { captureLogs } from '../testing/log-capture.js';

afterEach(() => resetLogger());

import { DEFAULT_AGENT_CLEANUP, DEFAULT_PROJECT_GATES } from '@awm/shared';
import { EventBus } from '../events.js';
import { createServices } from '../services/index.js';
import { type Db, openDb, schema } from './index.js';
import { runMigrations, unknownMigrations } from './migrate.js';
import { MIGRATIONS } from './migrations.js';

describe('openDb / migrations', () => {
  it('0041_subtask_model adds a nullable subtasks.model column', () => {
    const { sqlite } = openDb(':memory:');
    const col = (sqlite.pragma('table_info(subtasks)') as { name: string; notnull: number }[]).find(
      (c) => c.name === 'model',
    );
    expect(col).toMatchObject({ name: 'model', notnull: 0 });
    expect(sqlite.prepare('SELECT 1 FROM _migrations WHERE id = ?').get('0041_subtask_model')).toBeTruthy();
  });

  it('0059_task_criteria creates task_criteria with a cascading FK and projects.require_criteria (default 0)', () => {
    const { sqlite } = openDb(':memory:');
    expect(sqlite.prepare('SELECT 1 FROM _migrations WHERE id = ?').get('0059_task_criteria')).toBeTruthy();
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p1', 'demo', ts, ts);
    expect(sqlite.prepare('SELECT require_criteria FROM projects WHERE id = ?').pluck().get('p1')).toBe(0);
    sqlite
      .prepare('INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('t1', 'p1', 'task', ts, ts);
    sqlite
      .prepare('INSERT INTO task_criteria (id, task_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('c1', 't1', 'export works offline', ts, ts);
    expect(sqlite.prepare('SELECT done, position FROM task_criteria WHERE id = ?').get('c1')).toEqual({
      done: 0,
      position: 0,
    });
    const idx = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'task_criteria'")
      .pluck()
      .all();
    expect(idx).toContain('task_criteria_task_idx');
    sqlite.prepare('DELETE FROM tasks WHERE id = ?').run('t1');
    expect(sqlite.prepare('SELECT COUNT(*) FROM task_criteria').pluck().get()).toBe(0);
  });

  it('0062_template_task_fields adds task_templates.task_description / criteria / priority / estimate to a DB with data; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0062'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare(
        'INSERT INTO task_templates (id, project_id, name, subtasks, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('old', 'p', 'Bug', '["Fix"]', ts, ts);

    const upTo0062 = MIGRATIONS.filter((m) => m.id < '0063');
    expect(runMigrations(sqlite, upTo0062)).toEqual(['0062_template_task_fields']);
    expect(runMigrations(sqlite, upTo0062)).toEqual([]);

    const cols = sqlite.pragma('table_info(task_templates)') as { name: string; notnull: number }[];
    for (const name of ['task_description', 'criteria', 'priority', 'estimate']) {
      expect(cols.find((c) => c.name === name)).toBeTruthy();
    }
    const blank = { task_description: null, criteria: '[]', priority: null, estimate: null };
    const read = sqlite.prepare(
      'SELECT task_description, criteria, priority, estimate FROM task_templates WHERE id = ?',
    );
    expect(read.get('old')).toEqual(blank);
    // An insert that leaves the new columns out (an old server) reads as not set.
    sqlite
      .prepare(
        'INSERT INTO task_templates (id, project_id, name, subtasks, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('new', 'p', 'Feature', '["Build"]', ts, ts);
    expect(read.get('new')).toEqual(blank);
  });

  it('0063_template_steps adds a nullable task_templates.steps to a DB with data; old-server inserts leave it NULL; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0063'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    const insertOld = sqlite.prepare(
      'INSERT INTO task_templates (id, project_id, name, subtasks, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insertOld.run('old', 'p', 'Bug', '["Fix"]', ts, ts);

    const upTo0063 = MIGRATIONS.filter((m) => m.id < '0064');
    expect(runMigrations(sqlite, upTo0063)).toEqual(['0063_template_steps']);
    expect(runMigrations(sqlite, upTo0063)).toEqual([]);

    const col = (sqlite.pragma('table_info(task_templates)') as { name: string; notnull: number }[]).find(
      (c) => c.name === 'steps',
    );
    expect(col).toMatchObject({ name: 'steps', notnull: 0 });
    const read = sqlite.prepare('SELECT subtasks, steps FROM task_templates WHERE id = ?');
    expect(read.get('old')).toEqual({ subtasks: '["Fix"]', steps: null });
    // An old server's insert (no `steps`) still works and reads as not written.
    insertOld.run('new', 'p', 'Feature', '["Build"]', ts, ts);
    expect(read.get('new')).toEqual({ subtasks: '["Build"]', steps: null });
  });

  it('0067_decision_votes adds decision_votes (one vote per voter, CHECKs, cascade with the decision) to a DB with data; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0067'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare(
        'INSERT INTO decisions (id, project_id, number, title, decision, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('d1', 'p', 1, 'One', 'do one', 'proposed', ts, ts);

    const upTo0067 = MIGRATIONS.filter((m) => m.id < '0068');
    expect(runMigrations(sqlite, upTo0067)).toEqual(['0067_decision_votes']);
    expect(runMigrations(sqlite, upTo0067)).toEqual([]);

    const vote = sqlite.prepare(
      'INSERT INTO decision_votes (id, decision_id, project_id, voter_kind, voter_id, voter_name, vote, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    vote.run('v1', 'd1', 'p', 'agent', 'a1', 'claude', 'for', ts, ts);
    vote.run('v2', 'd1', 'p', 'user', 'ui', null, 'against', ts, ts);
    vote.run('v3', 'd1', 'p', 'user', 'a1', 'Ann', 'for', ts, ts); // same id, other kind = another voter
    expect(() => vote.run('v4', 'd1', 'p', 'agent', 'a1', 'claude', 'against', ts, ts)).toThrow(/UNIQUE/);
    expect(() => vote.run('v5', 'd1', 'p', 'bot', 'b1', null, 'for', ts, ts)).toThrow(/CHECK/);
    expect(() => vote.run('v6', 'd1', 'p', 'agent', 'a2', null, 'maybe', ts, ts)).toThrow(/CHECK/);
    expect(() => vote.run('v7', 'nope', 'p', 'agent', 'a3', null, 'for', ts, ts)).toThrow(/FOREIGN KEY/);
    expect(sqlite.prepare('SELECT count(*) FROM decision_votes').pluck().get()).toBe(3);

    sqlite.prepare("DELETE FROM decisions WHERE id = 'd1'").run();
    expect(sqlite.prepare('SELECT count(*) FROM decision_votes').pluck().get()).toBe(0);
  });

  it('0064_template_steps_backfill derives steps from subtasks where NULL / invalid / diverging; leaves consistent rows; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0064'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    const insert = sqlite.prepare(
      'INSERT INTO task_templates (id, project_id, name, subtasks, steps, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    // (a) an old server's insert: steps NULL.
    insert.run('null', 'p', 'Null', '["Fix","Test"]', null, ts, ts);
    // (b) an old server's update: subtasks changed, steps kept. "Plan" stays at index 0 (keeps its estimate / model),
    // "Build" moved from index 1 to 2 (nulls), "Ship" is new (nulls).
    insert.run(
      'diverged',
      'p',
      'Diverged',
      '["Plan","Review","Build","Ship"]',
      JSON.stringify([
        { title: 'Plan', estimate: 'S', model: 'opus' },
        { title: 'Build', estimate: 30, model: 'sonnet' },
      ]),
      ts,
      ts,
    );
    // (c) consistent: titles equal subtasks (the text, key order and spacing included, stays as it is).
    const consistent = '[{"model":"haiku","title":"A","estimate":null},{"title":"B","estimate":"M","model":null}]';
    insert.run('same', 'p', 'Same', '["A","B"]', consistent, ts, ts);
    // (d) not valid JSON: treated as not written.
    insert.run('invalid', 'p', 'Invalid', '["X"]', '{not json', ts, ts);

    const upTo0064 = MIGRATIONS.filter((m) => m.id < '0065');
    expect(runMigrations(sqlite, upTo0064)).toEqual(['0064_template_steps_backfill']);

    const read = sqlite.prepare('SELECT subtasks, steps FROM task_templates WHERE id = ?');
    const steps = (id: string) => JSON.parse((read.get(id) as { steps: string }).steps);
    expect(steps('null')).toEqual([
      { title: 'Fix', estimate: null, model: null },
      { title: 'Test', estimate: null, model: null },
    ]);
    expect(steps('diverged')).toEqual([
      { title: 'Plan', estimate: 'S', model: 'opus' },
      { title: 'Review', estimate: null, model: null },
      { title: 'Build', estimate: null, model: null },
      { title: 'Ship', estimate: null, model: null },
    ]);
    expect(read.get('same')).toEqual({ subtasks: '["A","B"]', steps: consistent });
    expect(steps('invalid')).toEqual([{ title: 'X', estimate: null, model: null }]);
    // `subtasks` is untouched everywhere.
    expect((read.get('diverged') as { subtasks: string }).subtasks).toBe('["Plan","Review","Build","Ship"]');

    const before = sqlite.prepare('SELECT id, subtasks, steps FROM task_templates ORDER BY id').all();
    // Rerunning the backfill itself changes nothing either.
    const backfill = MIGRATIONS.find((m) => m.id === '0064_template_steps_backfill')!;
    backfill.run!(sqlite);
    expect(runMigrations(sqlite, upTo0064)).toEqual([]);
    expect(sqlite.prepare('SELECT id, subtasks, steps FROM task_templates ORDER BY id').all()).toEqual(before);
  });

  describe('0070_template_drop_subtasks', () => {
    const ts = '2026-01-01T00:00:00.000Z';
    const KEPT =
      'id, project_id, name, description, created_at, updated_at, label_ids, task_description, criteria, priority, estimate';
    const upTo0070 = MIGRATIONS.filter((m) => m.id < '0071');
    const drop = MIGRATIONS.find((m) => m.id === '0070_template_drop_subtasks')!;

    /** A DB at 0063 with a project, template rows of every shape (steps NULL for the ones an old server wrote) and a schedule. */
    function seedAt0063() {
      const sqlite = new Database(':memory:');
      sqlite.pragma('foreign_keys = ON');
      runMigrations(
        sqlite,
        MIGRATIONS.filter((m) => m.id < '0064'),
      );
      sqlite
        .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .run('p', 'demo', ts, ts);
      const insert = sqlite.prepare(
        `INSERT INTO task_templates (id, project_id, name, description, subtasks, steps, created_at, updated_at, label_ids,
           task_description, criteria, priority, estimate) VALUES (?, 'p', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // An old server's insert: steps NULL.
      insert.run('null', 'Bug', null, '["Fix","Test"]', null, ts, ts, '[]', null, '[]', null, null);
      // Every column set, steps consistent with subtasks (kept byte for byte).
      const rich = '[{"model":"haiku","title":"A","estimate":null},{"title":"B","estimate":"M","model":null}]';
      insert.run(
        'rich',
        'Feature',
        'desc',
        '["A","B"]',
        rich,
        ts,
        '2026-02-02T00:00:00.000Z',
        '["l1"]',
        '## Do',
        '["c1"]',
        'p1',
        '"M"',
      );
      // subtasks unusable and steps NULL: nothing to derive from.
      insert.run('broken', 'Broken', null, '{not json', null, ts, ts, '[]', null, '[]', null, null);
      // A template a schedule points at (ON DELETE SET NULL must not fire on the rebuild).
      insert.run(
        'sched',
        'Weekly',
        null,
        '["Run"]',
        '[{"title":"Run","estimate":5,"model":"sonnet"}]',
        ts,
        ts,
        '[]',
        null,
        '[]',
        null,
        null,
      );
      sqlite
        .prepare(
          "INSERT INTO schedules (id, project_id, name, cron, title, template_id, created_at, updated_at) VALUES ('s', 'p', 'weekly', '0 9 * * 1', 'Weekly', 'sched', ?, ?)",
        )
        .run(ts, ts);
      return sqlite;
    }

    const steps = (sqlite: Database.Database, id: string) =>
      JSON.parse(sqlite.prepare('SELECT steps FROM task_templates WHERE id = ?').pluck().get(id) as string);

    it('rebuilds task_templates without subtasks and with steps NOT NULL; keeps rows, the unique index and schedule FKs; idempotent', () => {
      const sqlite = seedAt0063();
      expect(
        runMigrations(
          sqlite,
          MIGRATIONS.filter((m) => m.id < '0065'),
        ),
      ).toEqual(['0064_template_steps_backfill']);
      // An old colour's insert after 0064 (steps NULL again): 0070 derives it too.
      sqlite
        .prepare(
          "INSERT INTO task_templates (id, project_id, name, subtasks, created_at, updated_at) VALUES ('late', 'p', 'Late', '[\"Ship\"]', ?, ?)",
        )
        .run(ts, ts);
      const before = sqlite.prepare(`SELECT ${KEPT} FROM task_templates ORDER BY id`).all();
      const richSteps = sqlite.prepare("SELECT steps FROM task_templates WHERE id = 'rich'").pluck().get();
      const schedSteps = sqlite.prepare("SELECT steps FROM task_templates WHERE id = 'sched'").pluck().get();

      expect(runMigrations(sqlite, upTo0070)).toEqual([
        '0065_sprint_capacity',
        '0066_worker_run_exit_code',
        '0067_decision_votes',
        '0068_question_kind',
        '0069_commit_meta',
        '0070_template_drop_subtasks',
      ]);

      const cols = sqlite.pragma('table_info(task_templates)') as {
        name: string;
        notnull: number;
        dflt_value: unknown;
      }[];
      expect(cols.map((c) => c.name)).toEqual([...KEPT.split(', '), 'steps']);
      expect(cols.find((c) => c.name === 'steps')).toMatchObject({ notnull: 1, dflt_value: "'[]'" });
      expect(sqlite.pragma('foreign_key_list(task_templates)')).toMatchObject([
        { table: 'projects', from: 'project_id', to: 'id', on_delete: 'CASCADE' },
      ]);
      // Every other column byte for byte; consistent steps untouched; missing ones derived; unusable ones '[]'.
      expect(sqlite.prepare(`SELECT ${KEPT} FROM task_templates ORDER BY id`).all()).toEqual(before);
      expect(sqlite.prepare("SELECT steps FROM task_templates WHERE id = 'rich'").pluck().get()).toBe(richSteps);
      expect(sqlite.prepare("SELECT steps FROM task_templates WHERE id = 'sched'").pluck().get()).toBe(schedSteps);
      expect(steps(sqlite, 'null')).toEqual([
        { title: 'Fix', estimate: null, model: null },
        { title: 'Test', estimate: null, model: null },
      ]);
      expect(steps(sqlite, 'late')).toEqual([{ title: 'Ship', estimate: null, model: null }]);
      expect(steps(sqlite, 'broken')).toEqual([]);

      // The schedule still points at its template, and no FK is broken.
      expect(sqlite.prepare("SELECT template_id FROM schedules WHERE id = 's'").pluck().get()).toBe('sched');
      expect(sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);

      // The unique index is back and still case-insensitive (column collation).
      const idx = sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'task_templates' AND sql IS NOT NULL",
        )
        .pluck()
        .all();
      expect(idx).toEqual(['task_templates_project_name_uq']);
      const insertNew = sqlite.prepare(
        "INSERT INTO task_templates (id, project_id, name, created_at, updated_at) VALUES (?, 'p', ?, ?, ?)",
      );
      expect(() => insertNew.run('dup', 'bug', ts, ts)).toThrow(/UNIQUE/);
      // An insert that leaves steps out reads as no steps.
      insertNew.run('fresh', 'Fresh', ts, ts);
      expect(steps(sqlite, 'fresh')).toEqual([]);
      // The FKs are live: deleting the template clears the schedule's link, deleting the project cascades.
      sqlite.prepare("DELETE FROM task_templates WHERE id = 'sched'").run();
      expect(sqlite.prepare("SELECT template_id FROM schedules WHERE id = 's'").pluck().get()).toBeNull();

      // Rerun: the runner skips it, and the step itself leaves the schema and rows as they are.
      const schemaSql = sqlite
        .prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'task_templates' ORDER BY name")
        .pluck()
        .all();
      const rows = sqlite.prepare('SELECT * FROM task_templates ORDER BY id').all();
      expect(runMigrations(sqlite, upTo0070)).toEqual([]);
      drop.run!(sqlite);
      expect(
        sqlite.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'task_templates' ORDER BY name").pluck().all(),
      ).toEqual(schemaSql);
      expect(sqlite.prepare('SELECT * FROM task_templates ORDER BY id').all()).toEqual(rows);
      sqlite.prepare("DELETE FROM projects WHERE id = 'p'").run();
      expect(sqlite.prepare('SELECT COUNT(*) FROM task_templates').pluck().get()).toBe(0);
    });

    it('is safe on a DB that never ran 0064: derives the missing steps itself', () => {
      const sqlite = seedAt0063();
      const without0064 = upTo0070.filter((m) => m.id !== '0064_template_steps_backfill');
      expect(runMigrations(sqlite, without0064)).toEqual([
        '0065_sprint_capacity',
        '0066_worker_run_exit_code',
        '0067_decision_votes',
        '0068_question_kind',
        '0069_commit_meta',
        '0070_template_drop_subtasks',
      ]);
      expect(
        (sqlite.pragma('table_info(task_templates)') as { name: string }[]).some((c) => c.name === 'subtasks'),
      ).toBe(false);
      expect(steps(sqlite, 'null')).toEqual([
        { title: 'Fix', estimate: null, model: null },
        { title: 'Test', estimate: null, model: null },
      ]);
      expect(steps(sqlite, 'broken')).toEqual([]);
      expect(steps(sqlite, 'sched')).toEqual([{ title: 'Run', estimate: 5, model: 'sonnet' }]);
      expect(sqlite.prepare("SELECT template_id FROM schedules WHERE id = 's'").pluck().get()).toBe('sched');
      expect(sqlite.pragma('foreign_key_check')).toEqual([]);
    });
  });

  it('task_templates rich fields round-trip through drizzle', () => {
    const { db } = openDb(':memory:');
    const ts = '2026-01-01T00:00:00.000Z';
    db.insert(schema.projects).values({ id: 'p', name: 'demo', createdAt: ts, updatedAt: ts }).run();
    db.insert(schema.taskTemplates)
      .values({
        id: 'a',
        projectId: 'p',
        name: 'Bare',
        steps: [{ title: 'x', estimate: null, model: null }],
        createdAt: ts,
        updatedAt: ts,
      })
      .run();
    db.insert(schema.taskTemplates)
      .values({
        id: 'b',
        projectId: 'p',
        name: 'Rich',
        steps: [{ title: 'x', estimate: null, model: null }],
        taskDescription: '## Steps',
        criteria: ['works offline'],
        priority: 'p1',
        estimate: 'M',
        createdAt: ts,
        updatedAt: ts,
      })
      .run();
    const rows = db.select().from(schema.taskTemplates).all();
    expect(rows.find((r) => r.id === 'a')).toMatchObject({
      taskDescription: null,
      criteria: [],
      priority: null,
      estimate: null,
    });
    expect(rows.find((r) => r.id === 'b')).toMatchObject({
      taskDescription: '## Steps',
      criteria: ['works offline'],
      priority: 'p1',
      estimate: 'M',
    });
  });

  it('the agent_pause_stop migration adds nullable pause/stop columns to agents; existing agents read as not paused; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const mine = MIGRATIONS.find((m) => m.id.endsWith('_agent_pause_stop'))!;
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m !== mine),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
      .run('a', 'alice', 'p', ts, ts);

    expect(runMigrations(sqlite, [mine])).toEqual([mine.id]);
    expect(runMigrations(sqlite, [mine])).toEqual([]);
    const cols = sqlite.pragma('table_info(agents)') as { name: string; type: string; notnull: number }[];
    for (const name of ['paused_at', 'pause_reason', 'paused_by', 'stop_requested_at', 'stop_reason']) {
      expect(cols.find((c) => c.name === name)).toMatchObject({ name, type: 'TEXT', notnull: 0 });
    }

    runMigrations(sqlite);
    const services = createServices(drizzle(sqlite, { schema }) as Db, new EventBus());
    expect(services.agents.mustGet('a')).toMatchObject({
      pausedAt: null,
      pauseReason: null,
      pausedBy: null,
      stopRequestedAt: null,
      stopReason: null,
    });
    sqlite.close();
  });

  it('0044_task_due_date adds a nullable tasks.due_date column and a partial index to a DB with data; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0044'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare(
        'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('t0', 'p', 'Existing', 'todo', 1, ts, ts);

    const upTo0044 = MIGRATIONS.filter((m) => m.id < '0045');
    expect(runMigrations(sqlite, upTo0044)).toEqual(['0044_task_due_date']);
    expect(runMigrations(sqlite, upTo0044)).toEqual([]);
    const col = (sqlite.pragma('table_info(tasks)') as { name: string; notnull: number }[]).find(
      (c) => c.name === 'due_date',
    );
    expect(col).toMatchObject({ name: 'due_date', notnull: 0 });
    expect(sqlite.prepare('SELECT due_date FROM tasks WHERE id = ?').get('t0')).toEqual({ due_date: null });
    const idx = sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'tasks_project_due_idx'")
      .pluck()
      .get();
    expect(idx).toMatch(/WHERE due_date IS NOT NULL/);
    sqlite.close();
  });

  it('0075_server_events creates the event outbox table with its created_at index', () => {
    const { sqlite } = openDb(':memory:');
    expect(sqlite.prepare("SELECT id FROM _migrations WHERE id = '0075_server_events'").pluck().get()).toBe(
      '0075_server_events',
    );
    const cols = sqlite.prepare("SELECT name FROM pragma_table_info('server_events')").pluck().all();
    expect(cols).toEqual(['seq', 'project_id', 'origin', 'payload', 'created_at']);
    const idx = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'server_events'");
    expect(idx.pluck().all()).toContain('idx_server_events_created');
  });

  it('creates all tables, enables foreign keys and is idempotent', () => {
    const { sqlite } = openDb(':memory:');
    const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all();
    expect(tables).toEqual(
      expect.arrayContaining([
        '_migrations',
        'activity',
        'agents',
        'invites',
        'labels',
        'message_cursors',
        'messages',
        'milestones',
        'decisions',
        'decision_votes',
        'document_versions',
        'note_entries',
        'note_versions',
        'project_digest_notices',
        'project_digests',
        'project_notes',
        'project_reviews',
        'projects',
        'pr_statuses',
        'questions',
        'schedules',
        'sprints',
        'subtasks',
        'comment_mentions',
        'task_comments',
        'task_criteria',
        'task_dependencies',
        'task_documents',
        'task_labels',
        'task_relations',
        'views',
        'task_templates',
        'tasks',
        'leases',
        'webhook_deliveries',
        'webhooks',
        'worker_runs',
        'workers',
      ]),
    );
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(sqlite.pragma('synchronous', { simple: true })).toBe(1); // NORMAL
    expect(runMigrations(sqlite)).toEqual([]);
  });

  it('skips a migration another process applied after this one read _migrations', () => {
    const { sqlite } = openDb(':memory:');
    const latest = MIGRATIONS.at(-1)!;
    sqlite.prepare('DELETE FROM _migrations WHERE id = ?').run(latest.id);
    // A stale "applied" snapshot: the runner re-checks under the write lock, so the migration is not run twice.
    const prepare = sqlite.prepare.bind(sqlite);
    let snapshotTaken = false;
    vi.spyOn(sqlite, 'prepare').mockImplementation((source: string) => {
      const stmt = prepare(source);
      if (source === 'SELECT id FROM _migrations' && !snapshotTaken) {
        snapshotTaken = true;
        const ids = stmt.pluck().all();
        prepare('INSERT INTO _migrations (id, applied_at) VALUES (?, ?)').run(latest.id, 'elsewhere');
        return { pluck: () => ({ all: () => ids }) } as unknown as typeof stmt;
      }
      return stmt;
    });
    expect(runMigrations(sqlite)).toEqual([]);
    vi.restoreAllMocks();
    expect(sqlite.prepare('SELECT applied_at FROM _migrations WHERE id = ?').pluck().get(latest.id)).toBe('elsewhere');
  });

  it('unknownMigrations lists ids applied by a newer release', () => {
    const { sqlite } = openDb(':memory:');
    expect(unknownMigrations(sqlite)).toEqual([]);
    sqlite.prepare('INSERT INTO _migrations (id, applied_at) VALUES (?, ?)').run('9999_future', 'x');
    expect(unknownMigrations(sqlite)).toEqual(['9999_future']);
    expect(runMigrations(sqlite)).toEqual([]);
  });
});

describe('migration 0046_task_relations', () => {
  it('adds task_relations to a DB at 0045 with its checks, and cascades on task delete; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0046'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    const addTask = sqlite.prepare(
      'INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    addTask.run('a', 'p', 'A', ts, ts);
    addTask.run('b', 'p', 'B', ts, ts);
    addTask.run('c', 'p', 'C', ts, ts);

    const upTo0046 = MIGRATIONS.filter((m) => m.id < '0047');
    expect(runMigrations(sqlite, upTo0046)).toEqual(['0046_task_relations']);
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'task_relations'")
      .pluck()
      .all();
    expect(indexes).toContain('task_relations_related_idx');

    const addRelation = sqlite.prepare(
      'INSERT INTO task_relations (task_id, related_task_id, kind, created_at) VALUES (?, ?, ?, ?)',
    );
    addRelation.run('a', 'b', 'relates', ts);
    addRelation.run('c', 'a', 'duplicates', ts);
    expect(() => addRelation.run('a', 'b', 'duplicates', ts)).toThrow(/UNIQUE|PRIMARY/);
    expect(() => addRelation.run('a', 'a', 'relates', ts)).toThrow(/CHECK/);
    expect(() => addRelation.run('b', 'c', 'blocks', ts)).toThrow(/CHECK/);
    expect(() => addRelation.run('b', 'missing', 'relates', ts)).toThrow(/FOREIGN KEY/);

    sqlite.prepare('DELETE FROM tasks WHERE id = ?').run('a');
    expect(sqlite.prepare('SELECT COUNT(*) FROM task_relations').pluck().get()).toBe(0);
    expect(runMigrations(sqlite, upTo0046)).toEqual([]);
    sqlite.close();
  });
});

describe('migration <n>_sprints', () => {
  it('adds sprints and tasks.sprint_id to a DB just before it, with data; one active sprint per project; delete detaches; idempotent', () => {
    // The number is taken at merge time, so the test finds it by name.
    const sprintsId = MIGRATIONS.find((m) => m.id.endsWith('_sprints'))!.id;
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < sprintsId),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    const addProject = sqlite.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)');
    addProject.run('p', 'demo', ts, ts);
    addProject.run('q', 'other', ts, ts);
    sqlite
      .prepare(
        'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('t0', 'p', 'Existing', 'todo', 1, ts, ts);

    const upToSprints = MIGRATIONS.filter((m) => m.id <= sprintsId);
    expect(runMigrations(sqlite, upToSprints)).toEqual([sprintsId]);
    expect(runMigrations(sqlite, upToSprints)).toEqual([]);
    expect(sqlite.prepare('SELECT title, sprint_id FROM tasks').get()).toEqual({ title: 'Existing', sprint_id: null });
    const cols = (sqlite.pragma('table_info(sprints)') as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual([
      'id',
      'project_id',
      'name',
      'goal',
      'start_date',
      'end_date',
      'state',
      'started_at',
      'completed_at',
      'completed_stats',
      'created_at',
      'updated_at',
    ]);

    const add = sqlite.prepare(
      'INSERT INTO sprints (id, project_id, name, start_date, end_date, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    add.run('s1', 'p', 'Sprint 1', '2026-01-01', '2026-01-14', 'active', ts, ts);
    expect(sqlite.prepare('SELECT state FROM sprints WHERE id = ?').pluck().get('s1')).toBe('active');
    // Name unique per project, case-insensitively.
    expect(() => add.run('s2', 'p', 'SPRINT 1', '2026-01-15', '2026-01-28', 'planned', ts, ts)).toThrow(/UNIQUE/);
    // A second active sprint in the same project is rejected; one per project is fine; planned ones are unlimited.
    expect(() => add.run('s3', 'p', 'Sprint 2', '2026-01-15', '2026-01-28', 'active', ts, ts)).toThrow(/UNIQUE/);
    add.run('s4', 'p', 'Sprint 2', '2026-01-15', '2026-01-28', 'planned', ts, ts);
    add.run('s5', 'p', 'Sprint 3', '2026-01-29', '2026-02-11', 'planned', ts, ts);
    add.run('s6', 'q', 'Sprint 1', '2026-01-01', '2026-01-14', 'active', ts, ts);
    expect(() => sqlite.prepare("UPDATE sprints SET state = 'active' WHERE id = ?").run('s4')).toThrow(/UNIQUE/);
    sqlite.prepare("UPDATE sprints SET state = 'completed' WHERE id = ?").run('s1');
    sqlite.prepare("UPDATE sprints SET state = 'active' WHERE id = ?").run('s4');
    expect(() => add.run('s7', 'nope', 'x', '2026-01-01', '2026-01-14', 'planned', ts, ts)).toThrow(/FOREIGN KEY/);

    sqlite.prepare('UPDATE tasks SET sprint_id = ? WHERE id = ?').run('s5', 't0');
    expect(() => sqlite.prepare('UPDATE tasks SET sprint_id = ? WHERE id = ?').run('nope', 't0')).toThrow(
      /FOREIGN KEY/,
    );
    sqlite.prepare('DELETE FROM sprints WHERE id = ?').run('s5');
    expect(sqlite.prepare('SELECT sprint_id FROM tasks WHERE id = ?').pluck().get('t0')).toBeNull();
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks'")
      .pluck()
      .all();
    expect(indexes).toContain('tasks_project_sprint_idx');
    sqlite.prepare('DELETE FROM projects WHERE id = ?').run('q');
    expect(sqlite.prepare('SELECT id FROM sprints WHERE project_id = ?').pluck().all('q')).toEqual([]);
    sqlite.close();
  });

  it('round-trips a sprint through the drizzle schema (completed_stats as JSON, task sprintId)', () => {
    const { db } = openDb(':memory:');
    const ts = '2026-01-01T00:00:00.000Z';
    db.insert(schema.projects).values({ id: 'p', name: 'demo', createdAt: ts, updatedAt: ts }).run();
    const completedStats = {
      total: 3,
      done: 2,
      open: 1,
      estimatedMinutes: 150,
      doneMinutes: 90,
      unestimated: 0,
      carriedOver: 1,
      openTasks: 'backlog' as const,
      toSprintId: null,
    };
    db.insert(schema.sprints)
      .values({
        id: 's',
        projectId: 'p',
        name: 'S1',
        startDate: '2026-01-01',
        endDate: '2026-01-14',
        state: 'completed',
        completedStats,
        createdAt: ts,
        updatedAt: ts,
      })
      .run();
    db.insert(schema.tasks)
      .values({ id: 't', projectId: 'p', title: 'T', createdAt: ts, updatedAt: ts, sprintId: 's' })
      .run();
    expect(db.select().from(schema.sprints).get()).toMatchObject({ state: 'completed', goal: null, completedStats });
    expect(db.select({ sprintId: schema.tasks.sprintId }).from(schema.tasks).get()).toEqual({ sprintId: 's' });
  });
});

describe('migration <n>_user_email_mail', () => {
  it('adds users.email (existing users null) and mail_deliveries with its checks and indexes to a DB just before it; idempotent', () => {
    // The number is taken at merge time, so the test finds it by name.
    const mine = MIGRATIONS.find((m) => m.id.endsWith('_user_email_mail'))!;
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < mine.id),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare("INSERT INTO users (id, name, token_hash, role, created_at) VALUES ('u', 'karol', 'h', 'member', ?)")
      .run(ts);

    const upTo = MIGRATIONS.filter((m) => m.id <= mine.id);
    expect(runMigrations(sqlite, upTo)).toEqual([mine.id]);
    expect(runMigrations(sqlite, upTo)).toEqual([]);
    // A rerun of the migration itself (e.g. `_migrations` lost) does not fail on the existing column.
    expect(() => sqlite.transaction(() => (sqlite.exec(mine.sql), mine.run?.(sqlite)))()).not.toThrow();

    expect(sqlite.prepare('SELECT name, email FROM users').get()).toEqual({ name: 'karol', email: null });
    const cols = (sqlite.pragma('table_info(mail_deliveries)') as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual([
      'id',
      'user_id',
      'to_email',
      'kind',
      'project_id',
      'payload',
      'status',
      'send_after',
      'attempts',
      'next_attempt_at',
      'lease_until',
      'last_attempt_at',
      'error',
      'message_id',
      'batch_id',
      'created_at',
      'sent_at',
    ]);
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'mail_deliveries'")
      .pluck()
      .all();
    expect(indexes).toEqual(expect.arrayContaining(['mail_deliveries_due_idx', 'mail_deliveries_user_idx']));

    const add = sqlite.prepare(
      'INSERT INTO mail_deliveries (id, user_id, to_email, kind, payload, status, send_after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    add.run('m1', 'u', 'k@example.com', 'notification', '{}', 'pending', ts, ts);
    expect(sqlite.prepare('SELECT attempts, project_id, sent_at FROM mail_deliveries WHERE id = ?').get('m1')).toEqual({
      attempts: 0,
      project_id: null,
      sent_at: null,
    });
    // `kind` has no CHECK (the app validates MAIL_KINDS) and `user_id` is nullable (a `message` to a non-user).
    expect(() => add.run('m2', null, 'guest@example.com', 'message', '{}', 'pending', ts, ts)).not.toThrow();
    expect(() => add.run('m3', 'u', 'k@example.com', 'test', '{}', 'sending', ts, ts)).toThrow(/CHECK/);
    expect(() => add.run('m4', 'nope', 'k@example.com', 'test', '{}', 'pending', ts, ts)).toThrow(/FOREIGN KEY/);
    sqlite.close();
  });

  it('round-trips users.email and a mail delivery through the drizzle schema (payload as JSON)', () => {
    const { db } = openDb(':memory:');
    const ts = '2026-01-01T00:00:00.000Z';
    db.insert(schema.users)
      .values({ id: 'u', name: 'karol', tokenHash: 'h', role: 'member', createdAt: ts, email: 'k@example.com' })
      .run();
    db.insert(schema.users).values({ id: 'v', name: 'other', tokenHash: 'h2', role: 'member', createdAt: ts }).run();
    expect(
      db.select({ id: schema.users.id, email: schema.users.email }).from(schema.users).orderBy(schema.users.id).all(),
    ).toEqual([
      { id: 'u', email: 'k@example.com' },
      { id: 'v', email: null },
    ]);
    const payload = {
      title: 'Task done',
      body: 'T',
      url: '/projects/p',
      kind: 'done',
      reason: 'watching',
      projectName: null,
      actorName: null,
    };
    db.insert(schema.mailDeliveries)
      .values({
        id: 'm',
        userId: 'u',
        toEmail: 'k@example.com',
        kind: 'notification',
        payload,
        status: 'pending',
        sendAfter: ts,
        createdAt: ts,
      })
      .run();
    expect(db.select().from(schema.mailDeliveries).get()).toMatchObject({
      kind: 'notification',
      status: 'pending',
      attempts: 0,
      payload,
      batchId: null,
    });
  });
});

describe('migration _workers', () => {
  it('adds workers + worker_runs (no CHECKs) and their indexes to a DB with data; drizzle round-trips; cascades; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const mine = MIGRATIONS.find((m) => m.id.endsWith('_workers'))!;
    // 0066 / 0071 alter worker_runs, so they are held back with the table's own migration.
    const later = MIGRATIONS.filter(
      (m) => m.id === '0066_worker_run_exit_code' || m.id.endsWith('_worker_runs_finished_idx'),
    );
    expect(later).toHaveLength(2);
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m !== mine && !later.includes(m)),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
      .run('a', 'worker-host-1', 'p', ts, ts);
    sqlite
      .prepare('INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('t', 'p', 'T', ts, ts);

    expect(runMigrations(sqlite, [mine])).toEqual([mine.id]);
    expect(runMigrations(sqlite, later)).toEqual(later.map((m) => m.id));
    expect(runMigrations(sqlite, [mine, ...later])).toEqual([]);
    expect(runMigrations(sqlite)).toEqual([]);

    const tableSql = sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name IN ('workers', 'worker_runs')")
      .pluck()
      .all() as string[];
    expect(tableSql).toHaveLength(2);
    for (const s of tableSql) expect(s).not.toMatch(/CHECK/);
    const idx = (name: string) =>
      sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").pluck().get(name);
    expect(idx('idx_worker_runs_task')).toMatch(/worker_runs\s*\(\s*task_id\s*,\s*started_at\s*\)/);
    expect(idx('idx_worker_runs_open')).toMatch(/\(\s*agent_id\s*\)\s*WHERE outcome IS NULL/);
    expect(idx('idx_worker_runs_finished')).toMatch(
      /\(\s*agent_id\s*,\s*finished_at\s*,\s*started_at\s*\)\s*WHERE outcome IS NOT NULL/,
    );

    const db = drizzle(sqlite, { schema }) as Db;
    db.insert(schema.workers)
      .values({ agentId: 'a', projectId: 'p', host: 'host', slot: 1, version: '1.0.0', startedAt: ts })
      .run();
    db.insert(schema.workerRuns)
      .values({
        id: 'r1',
        agentId: 'a',
        projectId: 'p',
        taskId: 't',
        attempt: 1,
        phase: 'claim',
        phaseAt: ts,
        startedAt: ts,
      })
      .run();
    expect(db.select().from(schema.workers).all()).toEqual([
      {
        agentId: 'a',
        projectId: 'p',
        host: 'host',
        slot: 1,
        pid: null,
        version: '1.0.0',
        labelId: null,
        config: {},
        startedAt: ts,
        stoppedAt: null,
      },
    ]);
    expect(db.select().from(schema.workerRuns).all()[0]).toMatchObject({
      outcome: null,
      escalated: false,
      lastOutputAt: null,
      prUrl: null,
    });
    // Any phase string is accepted by the DB (zod validates).
    sqlite.prepare("UPDATE worker_runs SET phase = 'future_phase' WHERE id = 'r1'").run();

    sqlite.prepare('DELETE FROM tasks WHERE id = ?').run('t');
    expect(sqlite.prepare('SELECT COUNT(*) FROM worker_runs').pluck().get()).toBe(0);
    sqlite.prepare('DELETE FROM agents WHERE id = ?').run('a');
    expect(sqlite.prepare('SELECT COUNT(*) FROM workers').pluck().get()).toBe(0);
    sqlite.close();
  });
});

describe('migration 0024_leases', () => {
  it('adds the leases table to a DB at 0023; idempotent', () => {
    const sqlite = new Database(':memory:');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0024'),
    );
    sqlite.prepare("INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'kept', 'x', 'x')").run();
    const upTo0024 = MIGRATIONS.filter((m) => m.id < '0025');
    expect(runMigrations(sqlite, upTo0024)).toEqual(['0024_leases']);
    sqlite.prepare("INSERT INTO leases (name, holder, expires_at) VALUES ('leader', 'h', 'x')").run();
    expect(() =>
      sqlite.prepare("INSERT INTO leases (name, holder, expires_at) VALUES ('leader', 'h2', 'x')").run(),
    ).toThrow(/UNIQUE/);
    expect(sqlite.prepare('SELECT name FROM projects').pluck().all()).toEqual(['kept']);
    expect(runMigrations(sqlite, upTo0024)).toEqual([]);
  });
});

describe('migration 0001_task_dependencies', () => {
  it('adds task_dependencies to a DB at 0000 and cascades on task delete', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    expect(
      runMigrations(
        sqlite,
        MIGRATIONS.filter((m) => m.id === '0000_init'),
      ),
    ).toEqual(['0000_init']);
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    const addTask = sqlite.prepare(
      'INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    addTask.run('a', 'p', 'A', ts, ts);
    addTask.run('b', 'p', 'B', ts, ts);

    expect(
      runMigrations(
        sqlite,
        MIGRATIONS.filter((m) => m.id < '0002'),
      ),
    ).toEqual(['0001_task_dependencies']);
    const addEdge = sqlite.prepare(
      'INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, ?)',
    );
    addEdge.run('b', 'a', ts);
    expect(() => addEdge.run('a', 'a', ts)).toThrow(/CHECK/);
    expect(() => addEdge.run('b', 'a', ts)).toThrow(/UNIQUE|PRIMARY/);
    sqlite.prepare('DELETE FROM tasks WHERE id = ?').run('a');
    expect(sqlite.prepare('SELECT COUNT(*) FROM task_dependencies').pluck().get()).toBe(0);
    sqlite.close();
  });
});

describe('migration 0002_agent_stale_at', () => {
  it('adds agents.stale_at and silently backfills long-idle agents', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0002'),
    );
    const ts = new Date().toISOString();
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    const addAgent = sqlite.prepare(
      'INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES (?, ?, ?, ?, ?)',
    );
    addAgent.run('old', 'old', 'p', ts, new Date(Date.now() - 60 * 60_000).toISOString());
    addAgent.run('fresh', 'fresh', 'p', ts, new Date(Date.now() - 60_000).toISOString());

    expect(
      runMigrations(
        sqlite,
        MIGRATIONS.filter((m) => m.id < '0003'),
      ),
    ).toEqual(['0002_agent_stale_at']);
    const rows = sqlite.prepare('SELECT id, stale_at FROM agents ORDER BY id').all() as {
      id: string;
      stale_at: string | null;
    }[];
    expect(rows.find((r) => r.id === 'fresh')?.stale_at).toBeNull();
    const staleAt = rows.find((r) => r.id === 'old')?.stale_at;
    expect(staleAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Math.abs(Date.parse(staleAt!) - Date.now())).toBeLessThan(60_000);
    expect(sqlite.prepare('SELECT COUNT(*) FROM activity').pluck().get()).toBe(0);
    sqlite.close();
  });
});

describe('migration 0003_questions', () => {
  it('adds questions to a DB at 0002; cascades on task delete, sets subtask null, checks status', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0003'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('t', 'p', 'T', ts, ts);
    sqlite
      .prepare('INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('s', 't', 'S', ts, ts);

    expect(
      runMigrations(
        sqlite,
        MIGRATIONS.filter((m) => m.id < '0004'),
      ),
    ).toEqual(['0003_questions']);
    const addQ = sqlite.prepare(
      'INSERT INTO questions (id, project_id, task_id, subtask_id, question, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    addQ.run('q1', 'p', 't', 's', 'Which?', 'open', ts, ts);
    expect(() => addQ.run('q2', 'p', 't', null, 'Bad', 'waiting', ts, ts)).toThrow(/CHECK/);
    sqlite.prepare('DELETE FROM subtasks WHERE id = ?').run('s');
    expect(sqlite.prepare('SELECT subtask_id FROM questions WHERE id = ?').pluck().get('q1')).toBeNull();
    sqlite.prepare('DELETE FROM tasks WHERE id = ?').run('t');
    expect(sqlite.prepare('SELECT COUNT(*) FROM questions').pluck().get()).toBe(0);
    sqlite.close();
  });
});

describe('migration 0004_messages', () => {
  it('adds messages + message_cursors to a DB at 0003 with existing agents; seq is never reused; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0004'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    const addAgent = sqlite.prepare(
      'INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES (?, ?, ?, ?, ?)',
    );
    addAgent.run('a', 'alice', 'p', ts, ts);
    addAgent.run('b', 'bob', 'p', ts, ts);

    const upTo0004 = MIGRATIONS.filter((m) => m.id < '0005');
    expect(runMigrations(sqlite, upTo0004)).toEqual(['0004_messages']);
    expect(runMigrations(sqlite, upTo0004)).toEqual([]);
    expect(sqlite.prepare('SELECT COUNT(*) FROM message_cursors').pluck().get()).toBe(0);
    const addMsg = sqlite.prepare(
      'INSERT INTO messages (id, project_id, from_agent_id, to_agent_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const first = addMsg.run('m1', 'p', 'a', 'b', 'hi', ts).lastInsertRowid;
    sqlite.prepare('DELETE FROM messages').run();
    const second = addMsg.run('m2', 'p', null, null, 'all', ts).lastInsertRowid;
    expect(Number(second)).toBeGreaterThan(Number(first));
    expect(() => addMsg.run('m2', 'p', null, null, 'dup', ts)).toThrow(/UNIQUE/);
    sqlite.close();
  });
});

describe('migration 0005_task_summary', () => {
  it('adds tasks.summary to a DB at 0004: existing rows NULL, JSON round-trips, idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0005'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('t', 'p', 'T', ts, ts);

    const upTo0005 = MIGRATIONS.filter((m) => m.id < '0006');
    expect(runMigrations(sqlite, upTo0005)).toEqual(['0005_task_summary']);
    expect(runMigrations(sqlite, upTo0005)).toEqual([]);
    expect(sqlite.prepare('SELECT summary FROM tasks WHERE id = ?').pluck().get('t')).toBeNull();
    sqlite.prepare('UPDATE tasks SET summary = ? WHERE id = ?').run(JSON.stringify({ changed: 'x' }), 't');
    expect(sqlite.prepare("SELECT json_extract(summary, '$.changed') FROM tasks").pluck().get()).toBe('x');
    sqlite.close();
  });
});

describe('migration 0006_links', () => {
  it('adds files/commits to tasks and subtasks and projects.repo_url: existing rows get [] and NULL; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0006'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('t', 'p', 'T', ts, ts);
    sqlite
      .prepare('INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('s', 't', 'S', ts, ts);

    const upTo0006 = MIGRATIONS.filter((m) => m.id < '0007');
    expect(runMigrations(sqlite, upTo0006)).toEqual(['0006_links']);
    expect(runMigrations(sqlite, upTo0006)).toEqual([]);
    expect(sqlite.prepare('SELECT repo_url FROM projects').pluck().get()).toBeNull();
    expect(sqlite.prepare('SELECT files || commits FROM tasks').pluck().get()).toBe('[][]');
    expect(sqlite.prepare('SELECT files || commits FROM subtasks').pluck().get()).toBe('[][]');
    sqlite.close();
  });
});

describe('migration 0007_project_notes', () => {
  it('adds project_notes to a DB at 0006 without backfill; cascades on project delete; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0007'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);

    const upTo0007 = MIGRATIONS.filter((m) => m.id < '0008');
    expect(runMigrations(sqlite, upTo0007)).toEqual(['0007_project_notes']);
    expect(runMigrations(sqlite, upTo0007)).toEqual([]);
    expect(sqlite.prepare('SELECT COUNT(*) FROM project_notes').pluck().get()).toBe(0);
    const addNotes = sqlite.prepare(
      'INSERT INTO project_notes (project_id, text, version, updated_at) VALUES (?, ?, ?, ?)',
    );
    addNotes.run('p', 'Use pnpm.', 1, ts);
    expect(() => addNotes.run('p', 'again', 2, ts)).toThrow(/UNIQUE|PRIMARY/);
    expect(() => addNotes.run('nope', 'x', 1, ts)).toThrow(/FOREIGN KEY/);
    sqlite.prepare('DELETE FROM projects WHERE id = ?').run('p');
    expect(sqlite.prepare('SELECT COUNT(*) FROM project_notes').pluck().get()).toBe(0);
    sqlite.close();
  });
});

describe('migration 0008_task_templates', () => {
  it('adds task_templates to a DB at 0007, keeps existing rows; NOCASE unique per project; cascades; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0008'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    const addProject = sqlite.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)');
    addProject.run('p', 'demo', ts, ts);
    addProject.run('q', 'other', ts, ts);
    sqlite
      .prepare(
        'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('t', 'p', 'Existing', 'todo', 1, ts, ts);

    const upTo0008 = MIGRATIONS.filter((m) => m.id < '0009');
    expect(runMigrations(sqlite, upTo0008)).toEqual(['0008_task_templates']);
    expect(runMigrations(sqlite, upTo0008)).toEqual([]);
    expect(sqlite.prepare('SELECT title FROM tasks').pluck().all()).toEqual(['Existing']);
    const add = sqlite.prepare(
      'INSERT INTO task_templates (id, project_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    add.run('a', 'p', 'Feature', ts, ts);
    expect(sqlite.prepare('SELECT subtasks FROM task_templates WHERE id = ?').pluck().get('a')).toBe('[]');
    expect(() => add.run('b', 'p', 'feature', ts, ts)).toThrow(/UNIQUE/);
    add.run('c', 'q', 'feature', ts, ts);
    expect(() => add.run('d', 'nope', 'x', ts, ts)).toThrow(/FOREIGN KEY/);
    sqlite.prepare('DELETE FROM tasks').run();
    sqlite.prepare('DELETE FROM projects WHERE id = ?').run('p');
    expect(sqlite.prepare('SELECT id FROM task_templates').pluck().all()).toEqual(['c']);
    sqlite.close();
  });
});

describe('migration 0009_definition_of_done', () => {
  it('adds projects.definition_of_done ([]) and tasks.dod_check (NULL) to a DB at 0008, keeps rows; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0009'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare(
        'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('t', 'p', 'Finished earlier', 'done', 1, ts, ts);

    const upTo0009 = MIGRATIONS.filter((m) => m.id < '0010');
    expect(runMigrations(sqlite, upTo0009)).toEqual(['0009_definition_of_done']);
    expect(runMigrations(sqlite, upTo0009)).toEqual([]);
    expect(sqlite.prepare('SELECT definition_of_done FROM projects WHERE id = ?').pluck().get('p')).toBe('[]');
    expect(sqlite.prepare('SELECT dod_check FROM tasks WHERE id = ?').pluck().get('t')).toBeNull();
    expect(sqlite.prepare('SELECT title, status FROM tasks').all()).toEqual([
      { title: 'Finished earlier', status: 'done' },
    ]);
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('q', 'new', ts, ts);
    expect(sqlite.prepare('SELECT definition_of_done FROM projects WHERE id = ?').pluck().get('q')).toBe('[]');
    sqlite.close();
  });
});

describe('migration 0010_task_archived_at', () => {
  it('adds tasks.archived_at (NULL) and its index to a DB at 0009 without data loss; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0010'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare(
        'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('t', 'p', 'Finished long ago', 'done', 1, ts, ts);

    const upTo0010 = MIGRATIONS.filter((m) => m.id < '0011');
    expect(runMigrations(sqlite, upTo0010)).toEqual(['0010_task_archived_at']);
    expect(runMigrations(sqlite, upTo0010)).toEqual([]);
    expect(sqlite.prepare('SELECT archived_at FROM tasks WHERE id = ?').pluck().get('t')).toBeNull();
    expect(sqlite.prepare('SELECT title, status FROM tasks').all()).toEqual([
      { title: 'Finished long ago', status: 'done' },
    ]);
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks'")
      .pluck()
      .all();
    expect(indexes).toContain('tasks_project_archived_idx');
    sqlite.close();
  });
});

describe('migration 0011_note_versions', () => {
  it('adds note_versions to a DB at 0010, keeps existing rows; cascades on task and subtask delete; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0011'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    const addTask = sqlite.prepare(
      'INSERT INTO tasks (id, project_id, title, status, notes, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    addTask.run('t', 'p', 'Existing', 'in_progress', 'old notes', 1, ts, ts);
    addTask.run('u', 'p', 'Other', 'todo', null, 2, ts, ts);
    sqlite
      .prepare(
        'INSERT INTO subtasks (id, task_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('s', 'u', 'Step', 'todo', 1, ts, ts);

    const upTo0011 = MIGRATIONS.filter((m) => m.id < '0012');
    expect(runMigrations(sqlite, upTo0011)).toEqual(['0011_note_versions']);
    expect(runMigrations(sqlite, upTo0011)).toEqual([]);
    expect(sqlite.prepare('SELECT notes FROM tasks WHERE id = ?').pluck().get('t')).toBe('old notes');
    expect(sqlite.prepare('SELECT COUNT(*) FROM note_versions').pluck().get()).toBe(0);
    const add = sqlite.prepare(
      'INSERT INTO note_versions (id, task_id, subtask_id, body, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    add.run('v1', 't', null, 'a', ts);
    add.run('v2', 'u', 's', 'b', ts);
    add.run('v3', 'u', null, 'c', ts);
    expect(() => add.run('v4', 'nope', null, 'x', ts)).toThrow(/FOREIGN KEY/);
    sqlite.prepare('DELETE FROM subtasks WHERE id = ?').run('s');
    expect(sqlite.prepare('SELECT id FROM note_versions ORDER BY id').pluck().all()).toEqual(['v1', 'v3']);
    sqlite.prepare('DELETE FROM tasks WHERE id = ?').run('t');
    expect(sqlite.prepare('SELECT id FROM note_versions').pluck().all()).toEqual(['v3']);
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'note_versions'")
      .pluck()
      .all();
    expect(indexes).toContain('note_versions_target_idx');
    sqlite.close();
  });
});

describe('migration 0012_activity_project_created_idx', () => {
  it('adds the (project_id, created_at) index to a DB at 0011 with activity rows; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0012'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO activity (id, project_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('a1', 'p', 'project.created', '{}', ts);

    const upTo0012 = MIGRATIONS.filter((m) => m.id < '0013');
    expect(runMigrations(sqlite, upTo0012)).toEqual(['0012_activity_project_created_idx']);
    expect(runMigrations(sqlite, upTo0012)).toEqual([]);
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'activity'")
      .pluck()
      .all();
    expect(indexes).toEqual(expect.arrayContaining(['activity_project_idx', 'activity_project_created_idx']));
    expect(sqlite.prepare('SELECT id FROM activity').pluck().all()).toEqual(['a1']);
    const plan = sqlite
      .prepare(
        "EXPLAIN QUERY PLAN SELECT * FROM activity WHERE project_id = 'p' AND created_at >= ? ORDER BY created_at DESC",
      )
      .all(ts) as Array<{ detail: string }>;
    expect(plan.map((r) => r.detail).join(' ')).toContain('activity_project_created_idx');
    sqlite.close();
  });
});

describe('migration 0013_webhooks', () => {
  it('adds webhooks + webhook_deliveries to a DB at 0012 with data; FK cascades project -> webhook -> deliveries; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0013'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare(
        'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('t', 'p', 'Existing', 'todo', 1, ts, ts);

    const upTo0013 = MIGRATIONS.filter((m) => m.id < '0014');
    expect(runMigrations(sqlite, upTo0013)).toEqual(['0013_webhooks']);
    expect(runMigrations(sqlite, upTo0013)).toEqual([]);
    expect(sqlite.prepare('SELECT title FROM tasks').pluck().all()).toEqual(['Existing']);

    sqlite
      .prepare(
        'INSERT INTO webhooks (id, project_id, name, url, events, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('w', 'p', 'hook', 'https://example.com/h', '["note.added"]', ts, ts);
    expect(sqlite.prepare('SELECT format, enabled, consecutive_failures FROM webhooks').get()).toEqual({
      format: 'json',
      enabled: 1,
      consecutive_failures: 0,
    });
    expect(() =>
      sqlite
        .prepare(
          "INSERT INTO webhooks (id, project_id, name, url, format, events, created_at, updated_at) VALUES ('x', 'p', 'n', 'u', 'xml', '[]', ?, ?)",
        )
        .run(ts, ts),
    ).toThrow(/CHECK/);
    const addDelivery = sqlite.prepare(
      'INSERT INTO webhook_deliveries (id, webhook_id, project_id, event, envelope, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    addDelivery.run('d1', 'w', 'p', 'note.added', '{}', 'pending', ts, ts);
    expect(() => addDelivery.run('d2', 'w', 'p', 'note.added', '{}', 'bogus', ts, ts)).toThrow(/CHECK/);
    expect(() => addDelivery.run('d3', 'nope', 'p', 'note.added', '{}', 'pending', ts, ts)).toThrow(/FOREIGN KEY/);
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name LIKE 'webhook%'")
      .pluck()
      .all();
    expect(indexes).toEqual(
      expect.arrayContaining(['webhooks_project_idx', 'webhook_deliveries_due_idx', 'webhook_deliveries_hook_idx']),
    );

    sqlite.prepare('DELETE FROM webhooks WHERE id = ?').run('w');
    expect(sqlite.prepare('SELECT COUNT(*) FROM webhook_deliveries').pluck().get()).toBe(0);
    sqlite
      .prepare(
        'INSERT INTO webhooks (id, project_id, name, url, events, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('w2', 'p', 'hook', 'https://example.com/h', '[]', ts, ts);
    addDelivery.run('d4', 'w2', 'p', 'ping', '{}', 'success', ts, ts);
    sqlite.prepare('DELETE FROM tasks').run();
    sqlite.prepare('DELETE FROM projects WHERE id = ?').run('p');
    expect(sqlite.prepare('SELECT COUNT(*) FROM webhooks').pluck().get()).toBe(0);
    expect(sqlite.prepare('SELECT COUNT(*) FROM webhook_deliveries').pluck().get()).toBe(0);
    sqlite.close();
  });
});

describe('migration 0014_github_issues', () => {
  it('adds projects.github_repo + tasks.external_ref to a DB at 0013 with data; unique per project, NULLs allowed; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0014'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    const addProject = sqlite.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)');
    addProject.run('p', 'demo', ts, ts);
    addProject.run('q', 'other', ts, ts);
    const addTask = sqlite.prepare(
      'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    addTask.run('t0', 'p', 'Existing', 'todo', 1, ts, ts);

    const upTo0014 = MIGRATIONS.filter((m) => m.id < '0015');
    expect(runMigrations(sqlite, upTo0014)).toEqual(['0014_github_issues']);
    expect(runMigrations(sqlite, upTo0014)).toEqual([]);
    expect(sqlite.prepare('SELECT title, external_ref FROM tasks').get()).toEqual({
      title: 'Existing',
      external_ref: null,
    });
    expect(sqlite.prepare('SELECT github_repo FROM projects WHERE id = ?').get('p')).toEqual({ github_repo: null });

    addTask.run('t1', 'p', 'Second', 'todo', 2, ts, ts);
    const link = sqlite.prepare('UPDATE tasks SET external_ref = ? WHERE id = ?');
    link.run('github:o/r#1', 't0');
    expect(() => link.run('github:o/r#1', 't1')).toThrow(/UNIQUE/);
    link.run('github:o/r#2', 't1');
    addTask.run('t2', 'p', 'Unlinked', 'todo', 3, ts, ts);
    addTask.run('t3', 'p', 'Unlinked too', 'todo', 4, ts, ts);
    addTask.run('t4', 'q', 'Other project', 'todo', 1, ts, ts);
    link.run('github:o/r#1', 't4');
    expect(sqlite.prepare('SELECT COUNT(*) FROM tasks WHERE external_ref IS NULL').pluck().get()).toBe(2);
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks'")
      .pluck()
      .all();
    expect(indexes).toContain('tasks_project_external_ref_uq');
    sqlite.close();
  });
});

describe('migration 0017_tasks_project_position_idx', () => {
  it('adds the (project_id, position) index to a DB at 0016 with data; max(position) uses it; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0017'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare(
        'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('t0', 'p', 'Existing', 'todo', 7, ts, ts);

    const upTo0017 = MIGRATIONS.filter((m) => m.id < '0018');
    expect(runMigrations(sqlite, upTo0017)).toEqual(['0017_tasks_project_position_idx']);
    expect(runMigrations(sqlite, upTo0017)).toEqual([]);
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks'")
      .pluck()
      .all();
    expect(indexes).toContain('tasks_project_position_idx');
    const plan = sqlite
      .prepare('EXPLAIN QUERY PLAN SELECT max(position) FROM tasks WHERE project_id = ?')
      .all('p')
      .map((r) => (r as { detail: string }).detail)
      .join('\n');
    expect(plan).toContain('tasks_project_position_idx');
    expect(sqlite.prepare('SELECT max(position) FROM tasks WHERE project_id = ?').pluck().get('p')).toBe(7);
    sqlite.close();
  });
});

describe('migration 0016_milestones', () => {
  it('adds milestones and tasks.milestone_id to a DB at 0015 with data; NOCASE unique per project; delete detaches; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0016'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    const addProject = sqlite.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)');
    addProject.run('p', 'demo', ts, ts);
    addProject.run('q', 'other', ts, ts);
    sqlite
      .prepare(
        'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('t0', 'p', 'Existing', 'todo', 1, ts, ts);

    const upTo0016 = MIGRATIONS.filter((m) => m.id < '0017');
    expect(runMigrations(sqlite, upTo0016)).toEqual(['0016_milestones']);
    expect(runMigrations(sqlite, upTo0016)).toEqual([]);
    expect(sqlite.prepare('SELECT title, milestone_id FROM tasks').get()).toEqual({
      title: 'Existing',
      milestone_id: null,
    });
    const add = sqlite.prepare(
      'INSERT INTO milestones (id, project_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    add.run('m1', 'p', 'v1.0', ts, ts);
    expect(() => add.run('m2', 'p', 'V1.0', ts, ts)).toThrow(/UNIQUE/);
    add.run('m3', 'q', 'v1.0', ts, ts);
    expect(() => add.run('m4', 'nope', 'x', ts, ts)).toThrow(/FOREIGN KEY/);
    sqlite.prepare('UPDATE tasks SET milestone_id = ? WHERE id = ?').run('m1', 't0');
    expect(() => sqlite.prepare('UPDATE tasks SET milestone_id = ? WHERE id = ?').run('nope', 't0')).toThrow(
      /FOREIGN KEY/,
    );
    sqlite.prepare('DELETE FROM milestones WHERE id = ?').run('m1');
    expect(sqlite.prepare('SELECT milestone_id FROM tasks WHERE id = ?').pluck().get('t0')).toBeNull();
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks'")
      .pluck()
      .all();
    expect(indexes).toContain('tasks_project_milestone_idx');
    sqlite.prepare('DELETE FROM projects WHERE id = ?').run('q');
    expect(sqlite.prepare('SELECT id FROM milestones').pluck().all()).toEqual([]);
    sqlite.close();
  });
});

describe('migration 0015_soft_delete', () => {
  it('adds deleted_at to tasks and subtasks of a DB at 0014 with data; existing rows stay live; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0015'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare(
        'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('t0', 'p', 'Existing', 'todo', 1, ts, ts);
    sqlite
      .prepare(
        'INSERT INTO subtasks (id, task_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('s0', 't0', 'Step', 'todo', 1, ts, ts);

    const upTo0015 = MIGRATIONS.filter((m) => m.id < '0016');
    expect(runMigrations(sqlite, upTo0015)).toEqual(['0015_soft_delete']);
    expect(runMigrations(sqlite, upTo0015)).toEqual([]);
    expect(sqlite.prepare('SELECT title, deleted_at FROM tasks').get()).toEqual({
      title: 'Existing',
      deleted_at: null,
    });
    expect(sqlite.prepare('SELECT title, deleted_at FROM subtasks').get()).toEqual({ title: 'Step', deleted_at: null });
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks'")
      .pluck()
      .all();
    expect(indexes).toContain('tasks_project_deleted_idx');
    sqlite.close();
  });
});

describe('migration 0018_note_entries_documents', () => {
  it('adds note_entries, task_documents and document_versions to a DB at 0017 with notes intact; unique name per target; cascades; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0018'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    const addTask = sqlite.prepare(
      'INSERT INTO tasks (id, project_id, title, status, notes, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    addTask.run('t', 'p', 'Existing', 'in_progress', '[2026-01-01T00:00:00Z] old note', 1, ts, ts);
    addTask.run('u', 'p', 'Other', 'todo', null, 2, ts, ts);
    sqlite
      .prepare(
        'INSERT INTO subtasks (id, task_id, title, status, notes, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('s', 'u', 'Step', 'todo', 'sub notes', 1, ts, ts);

    const upTo0018 = MIGRATIONS.filter((m) => m.id < '0019');
    expect(runMigrations(sqlite, upTo0018)).toEqual(['0018_note_entries_documents']);
    expect(runMigrations(sqlite, upTo0018)).toEqual([]);
    // No backfill: the old notes text stays where it was.
    expect(sqlite.prepare('SELECT notes FROM tasks WHERE id = ?').pluck().get('t')).toBe(
      '[2026-01-01T00:00:00Z] old note',
    );
    expect(sqlite.prepare('SELECT notes FROM subtasks WHERE id = ?').pluck().get('s')).toBe('sub notes');
    expect(sqlite.prepare('SELECT COUNT(*) FROM note_entries').pluck().get()).toBe(0);

    const entry = sqlite.prepare(
      'INSERT INTO note_entries (id, task_id, subtask_id, body, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    entry.run('e1', 't', null, 'a', ts);
    entry.run('e2', 'u', 's', 'b', ts);
    expect(() => entry.run('e3', 'nope', null, 'x', ts)).toThrow(/FOREIGN KEY/);

    const doc = sqlite.prepare(
      'INSERT INTO task_documents (id, project_id, task_id, subtask_id, name, content, size, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    doc.run('d1', 'p', 't', null, 'spec.md', '# Spec', 6, ts, ts);
    doc.run('d2', 'p', 'u', 's', 'spec.md', '# Sub', 5, ts, ts);
    doc.run('d3', 'p', 'u', null, 'spec.md', '# Task', 6, ts, ts); // same name on the task and on its subtask
    expect(() => doc.run('d4', 'p', 't', null, 'spec.md', 'dup', 3, ts, ts)).toThrow(/UNIQUE/);
    expect(() => doc.run('d5', 'p', 'u', 's', 'spec.md', 'dup', 3, ts, ts)).toThrow(/UNIQUE/);
    expect(sqlite.prepare('SELECT version FROM task_documents WHERE id = ?').pluck().get('d1')).toBe(1);
    sqlite
      .prepare(
        'INSERT INTO document_versions (id, document_id, version, content, size, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('v1', 'd2', 1, 'old', 3, ts);
    expect(() =>
      sqlite
        .prepare(
          'INSERT INTO document_versions (id, document_id, version, content, size, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run('v2', 'd2', 1, 'again', 5, ts),
    ).toThrow(/UNIQUE/);

    sqlite.prepare('DELETE FROM subtasks WHERE id = ?').run('s');
    expect(sqlite.prepare('SELECT id FROM note_entries ORDER BY id').pluck().all()).toEqual(['e1']);
    expect(sqlite.prepare('SELECT id FROM task_documents ORDER BY id').pluck().all()).toEqual(['d1', 'd3']);
    expect(sqlite.prepare('SELECT COUNT(*) FROM document_versions').pluck().get()).toBe(0);
    sqlite.prepare('DELETE FROM tasks WHERE id = ?').run('t');
    expect(sqlite.prepare('SELECT id FROM note_entries').pluck().all()).toEqual([]);
    expect(sqlite.prepare('SELECT id FROM task_documents').pluck().all()).toEqual(['d3']);
    sqlite.close();
  });
});

describe('migration 0019_schedules', () => {
  it('adds schedules to a DB at 0018; unique name per project (any case); references are cleared on delete; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0019'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare(
        'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('t', 'p', 'Deps 2026-01-01', 'todo', 1, ts, ts);
    sqlite
      .prepare(
        'INSERT INTO task_templates (id, project_id, name, subtasks, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('tpl', 'p', 'chore', '["Update"]', ts, ts);
    sqlite
      .prepare('INSERT INTO milestones (id, project_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('m', 'p', 'Q4', ts, ts);

    const upTo0019 = MIGRATIONS.filter((m) => m.id < '0020');
    expect(runMigrations(sqlite, upTo0019)).toEqual(['0019_schedules']);
    expect(runMigrations(sqlite, upTo0019)).toEqual([]);

    const add = sqlite.prepare(
      `INSERT INTO schedules (id, project_id, name, cron, title, template_id, milestone_id, last_task_id, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    add.run('s1', 'p', 'Deps', '0 9 * * 1', 'Deps', 'tpl', 'm', 't', ts, ts, ts);
    expect(() => add.run('s2', 'p', 'DEPS', '0 9 * * 1', 'Deps', null, null, null, null, ts, ts)).toThrow(/UNIQUE/);
    expect(sqlite.prepare('SELECT timezone, enabled FROM schedules').get()).toEqual({ timezone: 'UTC', enabled: 1 });

    sqlite.prepare('DELETE FROM task_templates WHERE id = ?').run('tpl');
    sqlite.prepare('DELETE FROM milestones WHERE id = ?').run('m');
    sqlite.prepare('DELETE FROM tasks WHERE id = ?').run('t');
    expect(sqlite.prepare('SELECT template_id, milestone_id, last_task_id FROM schedules').get()).toEqual({
      template_id: null,
      milestone_id: null,
      last_task_id: null,
    });
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'schedules'")
      .pluck()
      .all();
    expect(indexes).toContain('schedules_due_idx');
    sqlite.prepare('DELETE FROM projects WHERE id = ?').run('p');
    expect(sqlite.prepare('SELECT COUNT(*) FROM schedules').pluck().get()).toBe(0);
    sqlite.close();
  });
});

describe('migration 0020_decisions', () => {
  it('adds the decisions table to a DB at 0018; unique number per project, status CHECK, cascades and SET NULL; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0020'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    const addProject = sqlite.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)');
    addProject.run('p', 'demo', ts, ts);
    addProject.run('q', 'other', ts, ts);
    sqlite
      .prepare(
        'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('t', 'p', 'Task', 'todo', 1, ts, ts);

    const upTo0020 = MIGRATIONS.filter((m) => m.id < '0021');
    expect(runMigrations(sqlite, upTo0020)).toEqual(['0020_decisions']);
    expect(runMigrations(sqlite, upTo0020)).toEqual([]);
    expect(
      sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'decisions'").pluck().get(),
    ).toBe('decisions');

    const add = sqlite.prepare(
      'INSERT INTO decisions (id, project_id, number, title, decision, status, supersedes_id, task_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    add.run('d1', 'p', 1, 'One', 'do one', 'accepted', null, 't', ts, ts);
    add.run('d2', 'p', 2, 'Two', 'do two', 'proposed', 'd1', null, ts, ts);
    add.run('d3', 'q', 1, 'Other project', 'ok', 'proposed', null, null, ts, ts); // numbers are per project
    expect(sqlite.prepare("SELECT status FROM decisions WHERE id = 'd3'").pluck().get()).toBe('proposed');
    expect(() => add.run('d4', 'p', 1, 'Dup', 'x', 'proposed', null, null, ts, ts)).toThrow(/UNIQUE/);
    expect(() => add.run('d5', 'p', 3, 'Bad', 'x', 'maybe', null, null, ts, ts)).toThrow(/CHECK/);
    ['proposed', 'accepted', 'rejected', 'superseded'].forEach((status, i) => {
      add.run(`s-${status}`, 'q', 10 + i, status, 'x', status, null, null, ts, ts);
    });
    expect(() => add.run('d6', 'p', 4, 'Orphan', 'x', 'proposed', null, 'nope', ts, ts)).toThrow(/FOREIGN KEY/);

    // Deleting the task or the superseded decision only unlinks; deleting the project removes its decisions.
    sqlite.prepare("DELETE FROM tasks WHERE id = 't'").run();
    expect(sqlite.prepare("SELECT task_id FROM decisions WHERE id = 'd1'").pluck().get()).toBeNull();
    sqlite.prepare("DELETE FROM decisions WHERE id = 'd1'").run();
    expect(sqlite.prepare("SELECT supersedes_id FROM decisions WHERE id = 'd2'").pluck().get()).toBeNull();
    sqlite.prepare("DELETE FROM projects WHERE id = 'p'").run();
    expect(sqlite.prepare("SELECT COUNT(*) FROM decisions WHERE project_id = 'p'").pluck().get()).toBe(0);
    expect(sqlite.prepare("SELECT COUNT(*) FROM decisions WHERE project_id = 'q'").pluck().get()).toBeGreaterThan(0);
    sqlite.close();
  });
});

describe('migration 0022_project_digest', () => {
  it('adds project_digests to a DB at 0021; one row per project; removed with the webhook or the project; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0022'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare(
        "INSERT INTO webhooks (id, project_id, name, url, format, events, created_at, updated_at) VALUES (?, ?, ?, ?, 'json', '[]', ?, ?)",
      )
      .run('w', 'p', 'hook', 'https://example.com/h', ts, ts);

    const upTo0022 = MIGRATIONS.filter((m) => m.id < '0023');
    expect(runMigrations(sqlite, upTo0022)).toEqual(['0022_project_digest']);
    expect(runMigrations(sqlite, upTo0022)).toEqual([]);

    const add = sqlite.prepare(
      'INSERT INTO project_digests (project_id, cron, webhook_id, last_run_at, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    add.run('p', '0 9 * * 1', 'w', ts, ts, ts, ts);
    expect(() => add.run('p', '0 9 * * 2', 'w', ts, ts, ts, ts)).toThrow(/UNIQUE|PRIMARY/);
    expect(sqlite.prepare('SELECT timezone FROM project_digests').pluck().get()).toBe('UTC');
    sqlite.prepare('DELETE FROM webhooks WHERE id = ?').run('w');
    expect(sqlite.prepare('SELECT COUNT(*) FROM project_digests').pluck().get()).toBe(0);
    sqlite.close();
  });
});

describe('migration 0023_review_gate', () => {
  const upTo0023 = MIGRATIONS.filter((m) => m.id < '0024');
  const tableInfo = (sqlite: Database.Database) => sqlite.pragma('table_info(tasks)');
  const indexSql = (sqlite: Database.Database) =>
    sqlite
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks' ORDER BY name")
      .all();
  const fkList = (sqlite: Database.Database) => sqlite.pragma('foreign_key_list(tasks)');

  it('adds projects.review_required and lets tasks (not subtasks) hold in_review, keeping rows, columns, indexes and FKs', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0023'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare(
        "INSERT INTO tasks (id, project_id, title, status, files, created_at, updated_at) VALUES ('t', 'p', 'T', 'done', '[\"a.ts\"]', ?, ?)",
      )
      .run(ts, ts);
    sqlite
      .prepare("INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('u', 'p', 'U', ?, ?)")
      .run(ts, ts);
    sqlite
      .prepare("INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('v', 'p', 'V', ?, ?)")
      .run(ts, ts);
    sqlite
      .prepare("INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES ('s', 't', 'S', ?, ?)")
      .run(ts, ts);
    sqlite
      .prepare("INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES ('u', 't', ?)")
      .run(ts);
    sqlite
      .prepare(
        "INSERT INTO schedules (id, project_id, name, cron, title, last_task_id, created_at, updated_at) VALUES ('sc', 'p', 'Weekly', '0 9 * * 1', 'W', 'v', ?, ?)",
      )
      .run(ts, ts);
    // The full shape of the table before the rebuild: every column (order, type, NOT NULL, default, pk), every index
    // (name + SQL: uniqueness, partial WHERE) and every outbound FK.
    const columnsBefore = tableInfo(sqlite);
    const indexesBefore = indexSql(sqlite);
    const fksBefore = fkList(sqlite);
    expect(columnsBefore.length).toBeGreaterThan(10);
    expect(indexesBefore.length).toBeGreaterThan(0);
    const rowsBefore = sqlite.prepare('SELECT * FROM tasks ORDER BY id').all();
    expect(() => sqlite.prepare("UPDATE tasks SET status = 'in_review' WHERE id = 'u'").run()).toThrow(/CHECK/);

    expect(runMigrations(sqlite, upTo0023)).toEqual(['0023_review_gate']);

    expect(tableInfo(sqlite)).toEqual(columnsBefore);
    expect(indexSql(sqlite)).toEqual(indexesBefore);
    expect(fkList(sqlite)).toEqual(fksBefore);
    expect(sqlite.prepare('SELECT * FROM tasks ORDER BY id').all()).toEqual(rowsBefore);
    expect(sqlite.prepare("SELECT review_required FROM projects WHERE id = 'p'").pluck().get()).toBe(0);
    sqlite.prepare("UPDATE tasks SET status = 'in_review' WHERE id = 'u'").run();
    expect(() => sqlite.prepare("UPDATE tasks SET status = 'bogus' WHERE id = 'u'").run()).toThrow(/CHECK/);
    expect(() => sqlite.prepare("UPDATE subtasks SET status = 'in_review' WHERE id = 's'").run()).toThrow(/CHECK/);
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
    // The FKs into the rebuilt table still cascade / set null.
    sqlite.prepare("DELETE FROM tasks WHERE id = 't'").run();
    expect(sqlite.prepare('SELECT COUNT(*) FROM subtasks').pluck().get()).toBe(0);
    expect(sqlite.prepare('SELECT COUNT(*) FROM task_dependencies').pluck().get()).toBe(0);
    sqlite.prepare("DELETE FROM tasks WHERE id = 'v'").run();
    expect(sqlite.prepare("SELECT last_task_id FROM schedules WHERE id = 'sc'").pluck().get()).toBeNull();
    // So do the FKs of tables added by earlier migrations (decisions.task_id ON DELETE SET NULL).
    sqlite
      .prepare(
        "INSERT INTO decisions (id, project_id, number, title, decision, status, task_id, created_at, updated_at) VALUES ('d', 'p', 1, 'D', 'x', 'proposed', 'u', ?, ?)",
      )
      .run(ts, ts);
    sqlite.prepare("DELETE FROM tasks WHERE id = 'u'").run();
    expect(sqlite.prepare("SELECT task_id FROM decisions WHERE id = 'd'").pluck().get()).toBeNull();
    expect(runMigrations(sqlite, upTo0023)).toEqual([]);
    sqlite.close();
  });

  it('matches the schema of a fresh DB (the rebuilt table equals what the migrations would have created)', () => {
    const migrated = new Database(':memory:');
    runMigrations(migrated);
    const tasksSql = (db: Database.Database) =>
      db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").pluck().get() as string;
    expect(tasksSql(migrated)).toMatch(/^CREATE TABLE "?tasks"? \(/);
    expect(tasksSql(migrated)).toContain("'in_review'");
    expect(tasksSql(migrated)).not.toContain('tasks_rebuild');
    migrated.close();
  });

  it('does not fail on a foreign-key violation that was already there before the rebuild', () => {
    const sqlite = new Database(':memory:');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0023'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite.pragma('foreign_keys = OFF');
    sqlite.prepare("INSERT INTO messages (id, project_id, text, created_at) VALUES ('m', 'gone', 'x', ?)").run(ts);
    expect((sqlite.pragma('foreign_key_check') as unknown[]).length).toBeGreaterThan(0);
    sqlite.pragma('foreign_keys = ON');
    expect(runMigrations(sqlite, upTo0023)).toEqual(['0023_review_gate']);
    sqlite.close();
  });
});

describe('migration 0025_task_priority_wip', () => {
  it('adds tasks.priority (default p2, CHECKed) and projects.wip_limit (default 0) to a DB at 0024 (after the review-gate rebuild) with data; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0025'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    const addTask = sqlite.prepare(
      'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    addTask.run('t0', 'p', 'Existing', 'todo', 1, ts, ts);

    const upTo0025 = MIGRATIONS.filter((m) => m.id < '0026');
    expect(runMigrations(sqlite, upTo0025)).toEqual(['0025_task_priority_wip']);
    expect(runMigrations(sqlite, upTo0025)).toEqual([]);
    expect(sqlite.prepare('SELECT title, priority FROM tasks').get()).toEqual({ title: 'Existing', priority: 'p2' });
    expect(sqlite.prepare('SELECT wip_limit FROM projects').pluck().get()).toBe(0);
    addTask.run('t1', 'p', 'New', 'todo', 2, ts, ts);
    expect(sqlite.prepare('SELECT priority FROM tasks WHERE id = ?').pluck().get('t1')).toBe('p2');
    sqlite.prepare('UPDATE tasks SET priority = ? WHERE id = ?').run('p0', 't1');
    expect(() => sqlite.prepare('UPDATE tasks SET priority = ? WHERE id = ?').run('p9', 't1')).toThrow(/CHECK/);
    expect(sqlite.prepare('SELECT priority FROM tasks WHERE id = ?').pluck().get('t1')).toBe('p0');
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks'")
      .pluck()
      .all();
    expect(indexes).toContain('tasks_project_priority_idx');
    // Added after 0023_review_gate's rebuild: the stored DDL keeps the widened status CHECK and gains the priority column.
    const tasksDdl = sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
      .pluck()
      .get() as string;
    expect(tasksDdl).toContain("'in_review'");
    expect(tasksDdl).toMatch(/priority TEXT NOT NULL DEFAULT 'p2' CHECK \(priority IN \('p0', 'p1', 'p2', 'p3'\)\)/);
    sqlite.prepare("UPDATE tasks SET status = 'in_review', priority = 'p1' WHERE id = 't0'").run();
    expect(sqlite.prepare("SELECT status || ':' || priority FROM tasks WHERE id = 't0'").pluck().get()).toBe(
      'in_review:p1',
    );
    sqlite.close();
  });
});

describe('migration 0026_labels', () => {
  it('adds labels, task_labels and task_templates.label_ids to a DB at 0025 with data; NOCASE unique; cascades; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0026'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('q', 'other', ts, ts);
    const addTask = sqlite.prepare(
      'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    addTask.run('t0', 'p', 'Existing', 'todo', 1, ts, ts);
    addTask.run('t1', 'p', 'Second', 'todo', 2, ts, ts);
    sqlite
      .prepare(
        'INSERT INTO task_templates (id, project_id, name, subtasks, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('tpl', 'p', 'Bug', '["Fix"]', ts, ts);

    const upTo0026 = MIGRATIONS.filter((m) => m.id < '0027');
    expect(runMigrations(sqlite, upTo0026)).toEqual(['0026_labels']);
    expect(runMigrations(sqlite, upTo0026)).toEqual([]);
    expect(sqlite.prepare('SELECT label_ids FROM task_templates').pluck().get()).toBe('[]');

    const addLabel = sqlite.prepare(
      'INSERT INTO labels (id, project_id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    addLabel.run('l1', 'p', 'Bug', 'red', ts, ts);
    addLabel.run('l2', 'p', 'Docs', 'blue', ts, ts);
    expect(() => addLabel.run('l3', 'p', 'BUG', 'red', ts, ts)).toThrow(/UNIQUE/);
    addLabel.run('l4', 'q', 'bug', 'red', ts, ts); // another project: fine
    expect(sqlite.prepare("SELECT id FROM labels WHERE project_id = 'p' AND name = 'bUg'").pluck().get()).toBe('l1');

    const tag = sqlite.prepare('INSERT INTO task_labels (task_id, label_id, created_at) VALUES (?, ?, ?)');
    tag.run('t0', 'l1', ts);
    tag.run('t0', 'l2', ts);
    tag.run('t1', 'l1', ts);
    expect(() => tag.run('t0', 'l1', ts)).toThrow(/UNIQUE|PRIMARY/);
    const count = sqlite.prepare('SELECT count(*) FROM task_labels').pluck();
    sqlite.prepare("DELETE FROM labels WHERE id = 'l2'").run(); // label delete detaches
    expect(count.get()).toBe(2);
    sqlite.prepare("DELETE FROM tasks WHERE id = 't1'").run(); // purge cascades
    expect(sqlite.prepare('SELECT task_id || label_id FROM task_labels').pluck().all()).toEqual(['t0l1']);
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'task_labels'")
      .pluck()
      .all();
    expect(indexes).toContain('task_labels_label_idx');
    sqlite.close();
  });
});

describe('migration 0027_views', () => {
  it('adds views to a DB at 0026; NOCASE name unique per project; one default per project; tab CHECK; cascades; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0027'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('q', 'other', ts, ts);

    const upTo0027 = MIGRATIONS.filter((m) => m.id < '0028');
    expect(runMigrations(sqlite, upTo0027)).toEqual(['0027_views']);
    expect(runMigrations(sqlite, upTo0027)).toEqual([]);

    const add = sqlite.prepare(
      'INSERT INTO views (id, project_id, name, tab, query, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    add.run('v1', 'p', 'Bugs', 'list', '{"priority":"p0"}', 1, ts, ts);
    expect(() => add.run('v2', 'p', 'BUGS', 'list', '{}', 0, ts, ts)).toThrow(/UNIQUE/);
    add.run('v3', 'q', 'bugs', 'board', '{}', 1, ts, ts); // another project: name and default are fine
    add.run('v4', 'p', 'Other', 'board', '{}', 0, ts, ts); // several non-defaults are fine
    expect(() => add.run('v5', 'p', 'Second default', 'board', '{}', 1, ts, ts)).toThrow(/UNIQUE/);
    expect(() => add.run('v6', 'p', 'Bad tab', 'graph', '{}', 0, ts, ts)).toThrow(/CHECK/);
    expect(sqlite.prepare("SELECT id FROM views WHERE project_id = 'p' AND name = 'bUgS'").pluck().get()).toBe('v1');
    sqlite.prepare("DELETE FROM projects WHERE id = 'p'").run();
    expect(sqlite.prepare('SELECT id FROM views').pluck().all()).toEqual(['v3']);
    sqlite.close();
  });
});

describe('EventBus', () => {
  it('fans out synchronously, isolates listener errors and unsubscribes', () => {
    const bus = new EventBus();
    const logs = captureLogs();
    const seen: string[] = [];
    bus.subscribe(() => {
      throw new Error('boom');
    });
    const off = bus.subscribe((e) => seen.push(e.type));
    bus.emit({ type: 'project.changed', projectId: 'p1' });
    off();
    bus.emit({ type: 'project.changed', projectId: 'p1' });
    expect(seen).toEqual(['project.changed']);
    expect(logs.records.filter((r) => r.level === 'error' && r.msg === 'event listener failed')).toHaveLength(2);
  });
});

describe('migration 0021_agent_cleanup', () => {
  it('adds projects.agent_cleanup (existing projects read as the 0021 DDL default, off / 30 min) and agents.removed_at; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0021'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
      .run('a', 'alice', 'p', ts, ts);

    const upTo0021 = MIGRATIONS.filter((m) => m.id < '0022');
    expect(runMigrations(sqlite, upTo0021)).toEqual(['0021_agent_cleanup']);
    expect(runMigrations(sqlite, upTo0021)).toEqual([]);
    const raw = sqlite.prepare('SELECT agent_cleanup FROM projects WHERE id = ?').pluck().get('p') as string;
    // The DDL default is the setting as it was when the column was added (off / 30 min); it stays even though
    // DEFAULT_AGENT_CLEANUP (new projects, via the drizzle $defaultFn) is on / 10 min since AWM-541.
    const ddlDefault = { enabled: false, idleMinutes: 30, onTaskDone: true };
    expect(JSON.parse(raw)).toEqual(ddlDefault);
    expect(sqlite.prepare('SELECT removed_at FROM agents WHERE id = ?').pluck().get('a')).toBeNull();

    // Read through the services (on the full schema: later migrations add columns the services select): the stored
    // default is the Project field, and a project created now gets DEFAULT_AGENT_CLEANUP.
    runMigrations(sqlite);
    const services = createServices(drizzle(sqlite, { schema }) as Db, new EventBus());
    expect(services.projects.mustGet('p').agentCleanup).toEqual(ddlDefault);
    expect(services.projects.create({ name: 'fresh' }).agentCleanup).toEqual(DEFAULT_AGENT_CLEANUP);
    expect(DEFAULT_AGENT_CLEANUP).toEqual({ enabled: true, idleMinutes: 10, onTaskDone: true });
    expect(services.agents.mustGet('a').removedAt).toBeNull();
    sqlite.close();
  });
});

describe('migration 0058_gates', () => {
  it('adds projects.gates (existing projects read as DEFAULT_PROJECT_GATES) and tasks.gate_check (NULL); idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0058'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('t', 'p', 'Task', ts, ts);

    const upToGates = MIGRATIONS.filter((m) => m.id < '0059');
    expect(runMigrations(sqlite, upToGates)).toEqual(['0058_gates']);
    expect(runMigrations(sqlite, upToGates)).toEqual([]);
    const raw = sqlite.prepare('SELECT gates FROM projects WHERE id = ?').pluck().get('p') as string;
    expect(JSON.parse(raw)).toEqual(DEFAULT_PROJECT_GATES);
    expect(sqlite.prepare('SELECT gate_check FROM tasks WHERE id = ?').pluck().get('t')).toBeNull();
    // An old server's INSERT (without the column) gets the default too.
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p2', 'old', ts, ts);
    expect(JSON.parse(sqlite.prepare('SELECT gates FROM projects WHERE id = ?').pluck().get('p2') as string)).toEqual(
      DEFAULT_PROJECT_GATES,
    );

    runMigrations(sqlite);
    const services = createServices(drizzle(sqlite, { schema }) as Db, new EventBus());
    expect(services.projects.mustGet('p').gates).toEqual(DEFAULT_PROJECT_GATES);
    expect(services.tasks.mustGet('t').gateCheck).toBeNull();
    sqlite.close();
  });
});

describe('migration 0078_project_auto_resume', () => {
  it('adds projects.auto_resume (existing projects read as DEFAULT_AUTO_RESUME); idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0078'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    expect(runMigrations(sqlite)).toContain('0078_project_auto_resume');
    expect(runMigrations(sqlite)).toEqual([]);
    const services = createServices(drizzle(sqlite, { schema }) as Db, new EventBus());
    expect(services.projects.mustGet('p').autoResume).toEqual({ enabled: false, delayMin: 30, maxAttempts: 2 });
    const patched = services.projects.update('p', { autoResume: { enabled: true } });
    expect(patched.autoResume).toEqual({ enabled: true, delayMin: 30, maxAttempts: 2 });
    expect(services.projects.update('p', { autoResume: { delayMin: 5 } }).autoResume).toEqual({
      enabled: true,
      delayMin: 5,
      maxAttempts: 2,
    });
    sqlite.close();
  });
});

describe('migration 0028_task_prs', () => {
  it('adds tasks.prs after the 0023_review_gate rebuild (existing tasks read as [] and prCount 0); idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0023'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('t', 'p', 'T', ts, ts);

    // The review gate rebuilds `tasks` first; prs comes after it.
    expect(
      runMigrations(
        sqlite,
        MIGRATIONS.filter((m) => m.id < '0028'),
      ),
    ).toEqual(['0023_review_gate', '0024_leases', '0025_task_priority_wip', '0026_labels', '0027_views']);
    const upTo0028 = MIGRATIONS.filter((m) => m.id < '0029');
    expect(runMigrations(sqlite, upTo0028)).toEqual(['0028_task_prs']);
    expect(runMigrations(sqlite, upTo0028)).toEqual([]);
    expect(sqlite.prepare('SELECT prs FROM tasks WHERE id = ?').pluck().get('t')).toBe('[]');

    // The services read the current schema (later migrations too).
    runMigrations(sqlite, MIGRATIONS);
    const services = createServices(drizzle(sqlite, { schema }) as Db, new EventBus());
    expect(services.tasks.get('t')).toMatchObject({ prs: [], prCount: 0 });
    expect(services.tasks.list('p')[0]).toMatchObject({ prCount: 0 });
    // A corrupt value never breaks the lists: prCount reads 0.
    sqlite.prepare('UPDATE tasks SET prs = ? WHERE id = ?').run('not json', 't');
    expect(services.tasks.list('p')[0]).toMatchObject({ prCount: 0 });
    sqlite.close();
  });

  it('the full chain keeps tasks.prs and the in_review status (the rebuild ran before the column was added)', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(sqlite, MIGRATIONS);
    const ids = MIGRATIONS.map((m) => m.id);
    expect(ids.indexOf('0028_task_prs')).toBeGreaterThan(ids.indexOf('0023_review_gate'));
    expect(ids.indexOf('0029_subtask_effort')).toBe(ids.indexOf('0030_schedule_labels_failures') - 1);
    const cols = (table: string) =>
      (sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    expect(cols('tasks')).toContain('prs');
    expect(cols('subtasks')).toContain('effort');
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare(
        "INSERT INTO tasks (id, project_id, title, status, prs, created_at, updated_at) VALUES (?, ?, ?, 'in_review', ?, ?, ?)",
      )
      .run('t', 'p', 'T', '["https://github.com/o/r/pull/1"]', ts, ts);
    const services = createServices(drizzle(sqlite, { schema }) as Db, new EventBus());
    expect(services.tasks.get('t')).toMatchObject({
      status: 'in_review',
      prs: ['https://github.com/o/r/pull/1'],
      prCount: 1,
    });
    sqlite.close();
  });
});

describe('migration 0029_subtask_effort', () => {
  it('adds subtasks.effort (existing subtasks read as null, the detail has no effort); idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0029'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('t', 'p', 'T', ts, ts);
    sqlite
      .prepare('INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('s', 't', 'S', ts, ts);

    const upTo0029 = MIGRATIONS.filter((m) => m.id < '0030');
    expect(runMigrations(sqlite, upTo0029)).toEqual(['0029_subtask_effort']);
    expect(runMigrations(sqlite, upTo0029)).toEqual([]);
    expect(sqlite.prepare('SELECT effort FROM subtasks WHERE id = ?').pluck().get('s')).toBeNull();
    runMigrations(sqlite, MIGRATIONS); // the current code reads later columns too

    const services = createServices(drizzle(sqlite, { schema }) as Db, new EventBus());
    const detail = services.tasks.get('t')!;
    expect(detail.subtasks[0]).toMatchObject({ id: 's', effort: null });
    expect(detail.effort).toBeNull();
    sqlite.close();
  });
});

describe('migration 0030_schedule_labels_failures', () => {
  it('adds the schedule label / failure columns (existing rows: no labels, healthy) and canonicalises time zones; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0030'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    const insert = sqlite.prepare(
      'INSERT INTO schedules (id, project_id, name, cron, timezone, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insert.run('s1', 'p', 'a', '@daily', 'europe/warsaw', 'A', ts, ts);
    insert.run('s2', 'p', 'b', '@daily', 'UTC', 'B', ts, ts);
    sqlite
      .prepare(
        "INSERT INTO webhooks (id, project_id, name, url, events, created_at, updated_at) VALUES ('w', 'p', 'w', 'https://x.test', '[]', ?, ?)",
      )
      .run(ts, ts);
    sqlite
      .prepare(
        "INSERT INTO project_digests (project_id, cron, timezone, webhook_id, last_run_at, created_at, updated_at) VALUES ('p', '@daily', 'america/new_york', 'w', ?, ?, ?)",
      )
      .run(ts, ts, ts);

    const upTo0030 = MIGRATIONS.filter((m) => m.id < '0031');
    expect(runMigrations(sqlite, upTo0030)).toEqual(['0030_schedule_labels_failures']);
    expect(runMigrations(sqlite, upTo0030)).toEqual([]);
    expect(
      sqlite
        .prepare(
          'SELECT id, timezone, label_ids, consecutive_failures, last_error, last_failed_at FROM schedules ORDER BY id',
        )
        .all(),
    ).toEqual([
      {
        id: 's1',
        timezone: 'Europe/Warsaw',
        label_ids: '[]',
        consecutive_failures: 0,
        last_error: null,
        last_failed_at: null,
      },
      { id: 's2', timezone: 'UTC', label_ids: '[]', consecutive_failures: 0, last_error: null, last_failed_at: null },
    ]);
    expect(sqlite.prepare('SELECT timezone FROM project_digests').pluck().get()).toBe('America/New_York');

    runMigrations(sqlite, MIGRATIONS); // the current code reads later columns too
    const services = createServices(drizzle(sqlite, { schema }) as Db, new EventBus());
    expect(services.schedules.get('s1')).toMatchObject({
      labels: [],
      consecutiveFailures: 0,
      lastError: null,
      lastFailedAt: null,
    });
    sqlite.close();
  });
});

describe('migration 0031_agent_role', () => {
  it('adds agents.role (existing agents read as null, CHECKed to the roles); additive and idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0031'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
      .run('a', 'old', 'p', ts, ts);

    const upTo0031 = MIGRATIONS.filter((m) => m.id < '0032');
    expect(runMigrations(sqlite, upTo0031)).toEqual(['0031_agent_role']);
    expect(runMigrations(sqlite, upTo0031)).toEqual([]);
    expect(sqlite.prepare('SELECT role FROM agents WHERE id = ?').pluck().get('a')).toBeNull();
    // The old server's INSERT (no role column) still works during a blue/green overlap.
    sqlite
      .prepare('INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
      .run('b', 'older-code', 'p', ts, ts);
    expect(() => sqlite.prepare("UPDATE agents SET role = 'boss' WHERE id = 'a'").run()).toThrow(/CHECK/);

    runMigrations(sqlite); // the current services need the later migrations too
    const services = createServices(drizzle(sqlite, { schema }) as Db, new EventBus());
    expect(services.agents.get('a')).toMatchObject({ role: null });
    const reg = services.agents.register({ name: 'old', project: 'demo', role: 'planner' });
    expect(reg.agent).toMatchObject({ id: 'a', role: 'planner' });
    sqlite.close();
  });
});

describe('migration 0032_project_root_paths', () => {
  it('adds projects.root_paths (existing projects read as []); additive and idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0032'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('p', 'demo', 'C:\\repo', ts, ts);

    const upTo0032 = MIGRATIONS.filter((m) => m.id < '0033');
    expect(runMigrations(sqlite, upTo0032)).toEqual(['0032_project_root_paths']);
    expect(runMigrations(sqlite, upTo0032)).toEqual([]);
    expect(sqlite.prepare('SELECT root_paths FROM projects WHERE id = ?').pluck().get('p')).toBe('[]');
    // The old server's INSERT (no root_paths column) still works during a blue/green overlap.
    sqlite
      .prepare('INSERT INTO projects (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('q', 'older-code', null, ts, ts);

    runMigrations(sqlite);
    const services = createServices(drizzle(sqlite, { schema }) as Db, new EventBus());
    expect(services.projects.get('q')).toMatchObject({ rootPaths: [] });
    const reg = services.agents.register({ name: 'linux', project: 'demo', rootPath: '/home/me/repo' });
    expect(reg.project).toMatchObject({ rootPath: 'C:\\repo', rootPaths: ['/home/me/repo'] });
    sqlite.close();
  });
});

describe('migration 0054_project_reviews', () => {
  // Looked up by name: the number is assigned at merge time.
  const migration = MIGRATIONS.find((m) => m.id.endsWith('_project_reviews'))!;

  it('adds project_reviews to an existing DB with data; defaults; one row per project; removed with the project; idempotent', () => {
    expect(migration).toBeDefined();
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < migration.id),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);

    const upTo = MIGRATIONS.filter((m) => m.id <= migration.id);
    expect(runMigrations(sqlite, upTo)).toEqual([migration.id]);
    expect(runMigrations(sqlite, upTo)).toEqual([]);

    const add = sqlite.prepare(
      'INSERT INTO project_reviews (project_id, cron, created_at, updated_at) VALUES (?, ?, ?, ?)',
    );
    add.run('p', '0 8 * * 1-5', ts, ts);
    expect(() => add.run('p', '0 9 * * 1', ts, ts)).toThrow(/UNIQUE|PRIMARY/);
    expect(sqlite.prepare('SELECT * FROM project_reviews').get()).toMatchObject({
      enabled: 0,
      timezone: 'UTC',
      stale_days: 3,
      question_days: 2,
      min_steps: 2,
      duplicate_threshold: 0.8,
      allow_proposals: 0,
      post_message: 1,
      last_run_at: null,
      next_run_at: null,
      last_result: null,
      consecutive_failures: 0,
      last_error: null,
      last_failed_at: null,
    });
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'project_reviews'")
      .pluck()
      .all();
    expect(indexes).toContain('project_reviews_due_idx');
    sqlite.prepare('DELETE FROM projects WHERE id = ?').run('p');
    expect(sqlite.prepare('SELECT COUNT(*) FROM project_reviews').pluck().get()).toBe(0);
    sqlite.close();
  });

  it('a fresh DB has the table and the drizzle mirror reads a row (booleans, real, JSON last_result)', () => {
    const { sqlite } = openDb(':memory:');
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    const db = drizzle(sqlite, { schema });
    db.insert(schema.projectReviews)
      .values({ projectId: 'p', cron: '0 8 * * 1-5', createdAt: ts, updatedAt: ts })
      .run();
    expect(db.select().from(schema.projectReviews).get()).toMatchObject({
      enabled: false,
      postMessage: true,
      allowProposals: false,
      duplicateThreshold: 0.8,
      lastResult: null,
    });
    sqlite.close();
  });
});

describe('migration 0042_task_parent', () => {
  it('adds tasks.parent_id (existing tasks top-level) + its index to a DB at 0041; FK to tasks ON DELETE SET NULL; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0042'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    const addTask = sqlite.prepare(
      'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    addTask.run('t0', 'p', 'Existing', 'todo', 1, ts, ts);

    const upTo0042 = MIGRATIONS.filter((m) => m.id < '0043');
    expect(runMigrations(sqlite, upTo0042)).toEqual(['0042_task_parent']);
    expect(runMigrations(sqlite, upTo0042)).toEqual([]);
    expect(sqlite.prepare('SELECT title, parent_id FROM tasks').get()).toEqual({ title: 'Existing', parent_id: null });

    const col = (sqlite.pragma('table_info(tasks)') as { name: string; notnull: number }[]).find(
      (c) => c.name === 'parent_id',
    );
    expect(col).toMatchObject({ name: 'parent_id', notnull: 0 });
    const fks = sqlite.pragma('foreign_key_list(tasks)') as {
      table: string;
      from: string;
      to: string;
      on_delete: string;
    }[];
    expect(fks.find((f) => f.from === 'parent_id')).toMatchObject({ table: 'tasks', to: 'id', on_delete: 'SET NULL' });
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks'")
      .pluck()
      .all();
    expect(indexes).toContain('tasks_parent_idx');

    // The old server's INSERT (no parent_id column) still works during a blue/green overlap.
    addTask.run('t1', 'p', 'Older code', 'todo', 2, ts, ts);
    sqlite.prepare('UPDATE tasks SET parent_id = ? WHERE id = ?').run('t0', 't1');
    expect(() => sqlite.prepare('UPDATE tasks SET parent_id = ? WHERE id = ?').run('nope', 't1')).toThrow(
      /FOREIGN KEY/,
    );
    // Purging the parent clears its children's parent_id.
    sqlite.prepare('DELETE FROM tasks WHERE id = ?').run('t0');
    expect(sqlite.prepare('SELECT parent_id FROM tasks WHERE id = ?').pluck().get('t1')).toBeNull();
    sqlite.close();
  });

  it('a fresh DB has tasks.parent_id and tasks_parent_idx', () => {
    const { sqlite } = openDb(':memory:');
    expect(sqlite.prepare('SELECT 1 FROM _migrations WHERE id = ?').get('0042_task_parent')).toBeTruthy();
    const fks = sqlite.pragma('foreign_key_list(tasks)') as { table: string; from: string; on_delete: string }[];
    expect(fks.find((f) => f.from === 'parent_id')).toMatchObject({ table: 'tasks', on_delete: 'SET NULL' });
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks'")
      .pluck()
      .all();
    expect(indexes).toContain('tasks_parent_idx');
  });
});

describe('migration 0045_project_access', () => {
  it('adds projects.visibility (default open, CHECKed) and project_members (PK, role CHECK, cascades); additive and idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0045'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO users (id, name, token_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('u', 'alice', 'hash-u', 'member', ts);

    const upTo0045 = MIGRATIONS.filter((m) => m.id < '0046');
    expect(runMigrations(sqlite, upTo0045)).toEqual(['0045_project_access']);
    expect(runMigrations(sqlite, upTo0045)).toEqual([]);
    expect(sqlite.prepare('SELECT visibility FROM projects WHERE id = ?').pluck().get('p')).toBe('open');
    // The old server's INSERT (no visibility column) still works during a blue/green overlap.
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('q', 'older-code', ts, ts);
    expect(sqlite.prepare('SELECT visibility FROM projects WHERE id = ?').pluck().get('q')).toBe('open');
    expect(() => sqlite.prepare("UPDATE projects SET visibility = 'secret' WHERE id = 'p'").run()).toThrow(/CHECK/);
    sqlite.prepare("UPDATE projects SET visibility = 'restricted' WHERE id = 'p'").run();

    const addMember = sqlite.prepare(
      'INSERT INTO project_members (project_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    addMember.run('p', 'u', 'owner', ts, ts);
    expect(() => addMember.run('p', 'u', 'member', ts, ts)).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(() => addMember.run('q', 'u', 'admin', ts, ts)).toThrow(/CHECK/);
    expect(() => addMember.run('q', 'nobody', 'member', ts, ts)).toThrow(/FOREIGN KEY/);
    addMember.run('q', 'u', 'member', ts, ts);
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'project_members'")
      .pluck()
      .all();
    expect(indexes).toContain('project_members_user_idx');

    sqlite.prepare("DELETE FROM projects WHERE id = 'p'").run();
    expect(sqlite.prepare('SELECT project_id FROM project_members').pluck().all()).toEqual(['q']);

    runMigrations(sqlite);
    const services = createServices(drizzle(sqlite, { schema }) as Db, new EventBus());
    expect(services.projects.get('q')).toMatchObject({ visibility: 'open' });
    const reg = services.agents.register({ name: 'a1', project: 'fresh' });
    expect(reg.project.visibility).toBe('open');
    sqlite.close();
  });
});

describe('migration 0049_invites', () => {
  it('adds the invites table (role CHECK, unique token_hash, project_ids default []) to a DB with data; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0049'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO users (id, name, token_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('u', 'alice', 'hash-u', 'admin', ts);

    const upTo0049 = MIGRATIONS.filter((m) => m.id < '0050');
    expect(runMigrations(sqlite, upTo0049)).toEqual(['0049_invites']);
    expect(runMigrations(sqlite, upTo0049)).toEqual([]);

    const insert = sqlite.prepare(
      'INSERT INTO invites (id, token_hash, role, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insert.run('i1', 'hash-1', 'member', 'u', ts, ts);
    expect(sqlite.prepare('SELECT * FROM invites WHERE id = ?').get('i1')).toEqual({
      id: 'i1',
      token_hash: 'hash-1',
      role: 'member',
      project_ids: '[]',
      email: null,
      created_by: 'u',
      created_at: ts,
      expires_at: ts,
      used_at: null,
      used_by_user_id: null,
      revoked_at: null,
    });
    expect(() => insert.run('i2', 'hash-2', 'owner', null, ts, ts)).toThrow(/CHECK/);
    expect(() => insert.run('i3', 'hash-1', 'viewer', null, ts, ts)).toThrow(/UNIQUE/);
    expect(() => insert.run('i4', 'hash-4', 'viewer', 'nobody', ts, ts)).toThrow(/FOREIGN KEY/);
    insert.run('i5', 'hash-5', 'admin', null, ts, ts);
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'invites'")
      .pluck()
      .all();
    expect(indexes).toContain('invites_token_hash_uq');
    sqlite.close();
  });

  it('exists on a fresh DB and maps through the drizzle schema', () => {
    const { db, sqlite } = openDb(':memory:');
    expect(sqlite.prepare('SELECT 1 FROM _migrations WHERE id = ?').get('0049_invites')).toBeTruthy();
    const ts = '2026-01-01T00:00:00.000Z';
    db.insert(schema.invites).values({ id: 'i', tokenHash: 'h', role: 'viewer', createdAt: ts, expiresAt: ts }).run();
    expect(db.select().from(schema.invites).get()).toMatchObject({
      id: 'i',
      projectIds: [],
      email: null,
      createdBy: null,
    });
    sqlite.close();
  });
});

describe('migration 0050_watch_notifications', () => {
  it('adds task_watchers, user_notification_settings, notifications and webhooks.user_id to a DB at 0049 with data; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0050'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('t', 'p', 'T', ts, ts);
    sqlite
      .prepare("INSERT INTO users (id, name, token_hash, role, created_at) VALUES ('u', 'karol', 'h', 'member', ?)")
      .run(ts);
    sqlite
      .prepare(
        'INSERT INTO webhooks (id, project_id, name, url, events, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('w', 'p', 'hook', 'https://example.com/h', '["note.added"]', ts, ts);

    const upTo0050 = MIGRATIONS.filter((m) => m.id < '0051');
    expect(runMigrations(sqlite, upTo0050)).toEqual(['0050_watch_notifications']);
    expect(runMigrations(sqlite, upTo0050)).toEqual([]);

    // Existing webhook kept, now a project webhook (user_id NULL); the column references users.
    expect(sqlite.prepare('SELECT id, user_id FROM webhooks').all()).toEqual([{ id: 'w', user_id: null }]);
    sqlite.prepare("UPDATE webhooks SET user_id = 'u'").run();
    expect(() => sqlite.prepare("UPDATE webhooks SET user_id = 'nobody'").run()).toThrow(/FOREIGN KEY/);

    // task_watchers: PK (task, user), source CHECK, cascade on task delete.
    const watch = sqlite.prepare(
      'INSERT INTO task_watchers (task_id, user_id, project_id, source, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    watch.run('t', 'u', 'p', 'creator', ts);
    expect(() => watch.run('t', 'u', 'p', 'manual', ts)).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(() =>
      sqlite
        .prepare(
          "INSERT INTO task_watchers (task_id, user_id, project_id, source, created_at) VALUES ('t', 'u2', 'p', 'x', ?)",
        )
        .run(ts),
    ).toThrow();
    expect(sqlite.prepare('SELECT unwatched_at FROM task_watchers').pluck().get()).toBeNull();

    // user_notification_settings: one row per (user, scope).
    const setting = sqlite.prepare(
      'INSERT INTO user_notification_settings (user_id, scope, settings, updated_at) VALUES (?, ?, ?, ?)',
    );
    setting.run('u', '*', '{"kinds":{}}', ts);
    setting.run('u', 'p', '{"kinds":{},"muted":true}', ts);
    expect(() => setting.run('u', '*', '{}', ts)).toThrow(/UNIQUE|PRIMARY KEY/);

    // notifications feed: unread partial index used for the unread count.
    sqlite
      .prepare(
        "INSERT INTO notifications (id, user_id, project_id, task_id, kind, reason, title, body, url, created_at) VALUES ('n', 'u', 'p', 't', 'blocked', 'watching', 'Task blocked', 'T', '/projects/p/tasks/t', ?)",
      )
      .run(ts);
    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'notifications'")
      .pluck()
      .all();
    expect(indexes).toEqual(expect.arrayContaining(['notifications_user_idx', 'notifications_unread_idx']));
    expect(
      sqlite.prepare('SELECT count(*) FROM notifications WHERE user_id = ? AND read_at IS NULL').pluck().get('u'),
    ).toBe(1);

    sqlite.prepare('DELETE FROM tasks').run();
    expect(sqlite.prepare('SELECT count(*) FROM task_watchers').pluck().get()).toBe(0);
  });

  it('a fresh DB has the new tables and the drizzle schema reads them', () => {
    const { sqlite, db } = openDb(':memory:');
    const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
    expect(tables).toEqual(expect.arrayContaining(['task_watchers', 'user_notification_settings', 'notifications']));
    expect(db.select().from(schema.taskWatchers).all()).toEqual([]);
    expect(db.select().from(schema.userNotificationSettings).all()).toEqual([]);
    expect(db.select().from(schema.notifications).all()).toEqual([]);
  });
});

describe('migration 0060_task_comments', () => {
  it('adds task_comments and comment_mentions to a DB at the previous migration; cascades; PK dedupe; search docs; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const mine = MIGRATIONS.find((m) => m.id.endsWith('_task_comments'))!;
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < mine.id),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('t', 'p', 'T', ts, ts);

    const upToMine = MIGRATIONS.filter((m) => m.id <= mine.id);
    expect(runMigrations(sqlite, upToMine)).toEqual([mine.id]);
    expect(runMigrations(sqlite, upToMine)).toEqual([]);
    const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
    expect(tables).toEqual(expect.arrayContaining(['task_comments', 'comment_mentions']));
    const indexes = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").pluck().all();
    expect(indexes).toEqual(expect.arrayContaining(['task_comments_task_idx', 'comment_mentions_target_idx']));

    // Insert: indexed as kind `comment` with the task's project.
    const comment = sqlite.prepare(
      'INSERT INTO task_comments (id, task_id, body, user_id, user_name, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    comment.run('c1', 't', 'hello @karol about the zebra', 'u', 'karol', ts);
    comment.run('c2', 't', 'second', null, null, ts);
    const doc = (id: string) =>
      sqlite
        .prepare("SELECT project_id, task_id, title, body FROM search_docs WHERE kind = 'comment' AND ref_id = ?")
        .get(id);
    expect(doc('c1')).toEqual({ project_id: 'p', task_id: 't', title: '', body: 'hello @karol about the zebra' });

    // Edit: the doc follows the body.
    sqlite.prepare("UPDATE task_comments SET body = 'edited zebra', edited_at = ? WHERE id = 'c1'").run(ts);
    expect(doc('c1')).toMatchObject({ body: 'edited zebra' });

    // Mentions: PK (comment, kind, target), kind CHECK, FK to the comment.
    const mention = sqlite.prepare(
      'INSERT INTO comment_mentions (comment_id, target_kind, target_id, target_name, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    mention.run('c1', 'user', 'u', 'karol', 't', ts);
    mention.run('c1', 'agent', 'u', 'karol', 't', ts);
    expect(() => mention.run('c1', 'user', 'u', 'karol', 't', ts)).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(() => mention.run('c1', 'team', 'x', 'x', 't', ts)).toThrow(/CHECK/);
    expect(() => mention.run('nope', 'user', 'u', 'karol', 't', ts)).toThrow(/FOREIGN KEY/);

    // Soft delete: the doc leaves the index; a later body change on a deleted comment does not bring it back.
    sqlite.prepare("UPDATE task_comments SET deleted_at = ?, body = '' WHERE id = 'c1'").run(ts);
    expect(doc('c1')).toBeUndefined();
    sqlite.prepare("UPDATE task_comments SET body = 'x' WHERE id = 'c1'").run();
    expect(doc('c1')).toBeUndefined();
    expect(doc('c2')).toBeTruthy();

    // Hard delete of a comment removes its mentions; deleting the task cascades to comments, mentions and docs.
    sqlite.prepare("DELETE FROM task_comments WHERE id = 'c1'").run();
    expect(sqlite.prepare('SELECT count(*) FROM comment_mentions').pluck().get()).toBe(0);
    mention.run('c2', 'user', 'u', 'karol', 't', ts);
    sqlite.prepare('DELETE FROM tasks').run();
    expect(sqlite.prepare('SELECT count(*) FROM task_comments').pluck().get()).toBe(0);
    expect(sqlite.prepare('SELECT count(*) FROM comment_mentions').pluck().get()).toBe(0);
    expect(sqlite.prepare("SELECT count(*) FROM search_docs WHERE kind = 'comment'").pluck().get()).toBe(0);
  });

  it('a fresh DB has the new tables and the drizzle schema reads them', () => {
    const { db } = openDb(':memory:');
    expect(db.select().from(schema.taskComments).all()).toEqual([]);
    expect(db.select().from(schema.commentMentions).all()).toEqual([]);
  });
});

describe('migration 0051_custom_fields', () => {
  const ID = '0051_custom_fields';
  const ts = '2026-01-01T00:00:00.000Z';
  type Doc = { ref: string; project: string; task: string; title: string; body: string };

  /** A DB at the migration before `ID` with two projects and two tasks, then migrated to `ID` (idempotent). */
  const setup = () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < ID),
    );
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('q', 'other', ts, ts);
    const addTask = sqlite.prepare(
      'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    addTask.run('t0', 'p', 'Existing', 'todo', 1, ts, ts);
    addTask.run('t1', 'p', 'Second', 'todo', 2, ts, ts);
    const upTo = MIGRATIONS.filter((m) => m.id <= ID);
    expect(runMigrations(sqlite, upTo)).toEqual([ID]);
    expect(runMigrations(sqlite, upTo)).toEqual([]);
    const addField = (id: string, project: string, name: string, type: string, position: number, options = '[]') =>
      sqlite
        .prepare(
          'INSERT INTO custom_fields (id, project_id, name, type, options, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(id, project, name, type, options, position, ts, ts);
    const setValue = (task: string, field: string, cols: { text?: string; num?: number; json?: string }) =>
      sqlite
        .prepare(
          `INSERT INTO task_field_values (task_id, field_id, value_text, value_num, value_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (task_id, field_id) DO UPDATE SET value_text = excluded.value_text, value_num = excluded.value_num,
             value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .run(task, field, cols.text ?? null, cols.num ?? null, cols.json ?? null, ts);
    const fieldDocs = () =>
      sqlite
        .prepare(
          "SELECT ref_id AS ref, project_id AS project, task_id AS task, title, body FROM search_docs WHERE kind = 'field' ORDER BY ref_id",
        )
        .all() as Doc[];
    const refs = () => fieldDocs().map((d) => d.ref);
    const hits = (q: string) =>
      sqlite
        .prepare(
          "SELECT d.ref_id FROM search_index JOIN search_docs d ON d.id = search_index.rowid WHERE search_index MATCH ? AND d.kind = 'field'",
        )
        .pluck()
        .all(q);
    return { sqlite, addField, setValue, fieldDocs, refs, hits };
  };

  it('creates the tables and indexes on a fresh DB', () => {
    const { sqlite } = openDb(':memory:');
    const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
    expect(tables).toEqual(expect.arrayContaining(['custom_fields', 'task_field_values']));
    const indexes = sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('custom_fields', 'task_field_values')",
      )
      .pluck()
      .all();
    expect(indexes).toEqual(
      expect.arrayContaining([
        'custom_fields_project_name_uq',
        'custom_fields_project_pos_idx',
        'task_field_values_text_idx',
        'task_field_values_num_idx',
      ]),
    );
    expect(sqlite.prepare('SELECT 1 FROM _migrations WHERE id = ?').get(ID)).toBeTruthy();
    sqlite.close();
  });

  it('adds the tables to a migrated DB with data; NOCASE unique per project; type CHECK; defaults; FKs', () => {
    const { sqlite, addField, setValue } = setup();
    addField('f1', 'p', 'Severity', 'choice', 1, '[{"id":"o1","name":"high","color":"red"}]');
    expect(() => addField('f2', 'p', 'SEVERITY', 'text', 2)).toThrow(/UNIQUE/);
    addField('f3', 'q', 'severity', 'text', 1); // another project: fine
    expect(() => addField('f4', 'p', 'Bad', 'json', 3)).toThrow(/CHECK/);
    expect(
      sqlite.prepare("SELECT id FROM custom_fields WHERE project_id = 'p' AND name = 'sEvErItY'").pluck().get(),
    ).toBe('f1');
    expect(
      sqlite
        .prepare("SELECT on_card, in_list, filterable, required, archived_at FROM custom_fields WHERE id = 'f1'")
        .get(),
    ).toEqual({ on_card: 0, in_list: 0, filterable: 0, required: 0, archived_at: null });
    setValue('t0', 'f1', { text: 'o1' });
    expect(() =>
      sqlite
        .prepare('INSERT INTO task_field_values (task_id, field_id, value_text, updated_at) VALUES (?, ?, ?, ?)')
        .run('t0', 'f1', 'o1', ts),
    ).toThrow(/UNIQUE|PRIMARY/);
    expect(() => setValue('nope', 'f1', { text: 'o1' })).toThrow(/FOREIGN KEY/);
    sqlite.close();
  });

  it('indexes values of live text fields only; insert / update / delete keep search_docs in step', () => {
    const { sqlite, addField, setValue, fieldDocs, refs, hits } = setup();
    addField('ft', 'p', 'Notes', 'text', 1);
    addField('fn', 'p', 'Points', 'number', 2);
    addField('fd', 'p', 'Due', 'date', 3);
    addField('fc', 'p', 'Area', 'choice', 4, '[{"id":"ox","name":"backend","color":"blue"}]');
    addField('fm', 'p', 'Tags', 'multi_choice', 5, '[{"id":"oy","name":"ui","color":"blue"}]');
    addField('fb', 'p', 'Flag', 'boolean', 6);

    setValue('t0', 'ft', { text: 'flaky checkout pipeline' });
    setValue('t0', 'fn', { num: 3 });
    setValue('t0', 'fd', { text: '2026-02-01' });
    setValue('t0', 'fc', { text: 'ox' });
    setValue('t0', 'fm', { json: '["oy"]' });
    setValue('t0', 'fb', { num: 1 });
    // Only the text field is indexed (never number / date / choice / multi-choice / boolean values).
    expect(fieldDocs()).toEqual([
      { ref: 'ft:t0', project: 'p', task: 't0', title: '', body: 'flaky checkout pipeline' },
    ]);
    expect(hits('flaky')).toEqual(['ft:t0']);

    setValue('t0', 'ft', { text: 'stable release train' });
    expect(fieldDocs()).toEqual([{ ref: 'ft:t0', project: 'p', task: 't0', title: '', body: 'stable release train' }]);
    expect(hits('flaky')).toEqual([]);
    expect(hits('release')).toEqual(['ft:t0']);

    setValue('t1', 'ft', { text: 'second value' });
    expect(refs()).toEqual(['ft:t0', 'ft:t1']);
    sqlite.prepare("DELETE FROM task_field_values WHERE task_id = 't1' AND field_id = 'ft'").run();
    expect(refs()).toEqual(['ft:t0']);
    expect(hits('second')).toEqual([]);
    sqlite.close();
  });

  it('archiving a text field removes its docs, unarchiving restores them; other fields keep theirs', () => {
    const { sqlite, addField, setValue, fieldDocs, refs, hits } = setup();
    addField('ft', 'p', 'Notes', 'text', 1);
    addField('fu', 'p', 'Other', 'text', 2);
    setValue('t0', 'ft', { text: 'alpha' });
    setValue('t1', 'ft', { text: 'beta' });
    setValue('t0', 'fu', { text: 'gamma' });
    expect(refs()).toEqual(['ft:t0', 'ft:t1', 'fu:t0']);

    const archive = sqlite.prepare('UPDATE custom_fields SET archived_at = ? WHERE id = ?');
    archive.run(ts, 'ft');
    expect(refs()).toEqual(['fu:t0']);
    expect(hits('alpha')).toEqual([]);
    // A value written while the field is archived is not indexed.
    setValue('t0', 'ft', { text: 'delta' });
    expect(refs()).toEqual(['fu:t0']);

    archive.run(null, 'ft');
    expect(fieldDocs()).toEqual([
      { ref: 'ft:t0', project: 'p', task: 't0', title: '', body: 'delta' },
      { ref: 'ft:t1', project: 'p', task: 't1', title: '', body: 'beta' },
      { ref: 'fu:t0', project: 'p', task: 't0', title: '', body: 'gamma' },
    ]);
    expect(hits('delta')).toEqual(['ft:t0']);
    // Other updates of the field (a rename) leave the docs alone.
    sqlite.prepare("UPDATE custom_fields SET name = 'Renamed' WHERE id = 'ft'").run();
    expect(refs()).toEqual(['ft:t0', 'ft:t1', 'fu:t0']);
    sqlite.close();
  });

  it('a task purge or a field / project delete cascades to the values and their docs; a task move updates the doc project', () => {
    const { sqlite, addField, setValue, fieldDocs, refs } = setup();
    addField('ft', 'p', 'Notes', 'text', 1);
    addField('fn', 'p', 'Points', 'number', 2);
    setValue('t0', 'ft', { text: 'one' });
    setValue('t1', 'ft', { text: 'two' });
    setValue('t1', 'fn', { num: 5 });
    const values = sqlite.prepare('SELECT task_id || field_id FROM task_field_values ORDER BY 1').pluck();
    expect(values.all()).toEqual(['t0ft', 't1fn', 't1ft']);

    sqlite.prepare("UPDATE tasks SET project_id = 'q' WHERE id = 't0'").run();
    expect(fieldDocs()[0]).toMatchObject({ ref: 'ft:t0', project: 'q' });

    sqlite.prepare("DELETE FROM tasks WHERE id = 't1'").run(); // purge
    expect(values.all()).toEqual(['t0ft']);
    expect(refs()).toEqual(['ft:t0']);

    sqlite.prepare("DELETE FROM custom_fields WHERE id = 'ft'").run();
    expect(values.all()).toEqual([]);
    expect(fieldDocs()).toEqual([]);

    addField('fz', 'p', 'Gone', 'text', 3);
    setValue('t0', 'fz', { text: 'x' });
    sqlite.prepare("DELETE FROM projects WHERE id = 'p'").run(); // the project's fields and their values go too
    expect(sqlite.prepare('SELECT count(*) FROM custom_fields').pluck().get()).toBe(0);
    expect(values.all()).toEqual([]);
    expect(fieldDocs()).toEqual([]);
    sqlite.close();
  });
});

describe('migration 0052_pr_statuses', () => {
  it('adds pr_statuses and projects.pr_merge_action (existing projects read as none) to a DB at 0051; additive and idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0052'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('p', 'demo', null, ts, ts);

    const upTo0052 = MIGRATIONS.filter((m) => m.id < '0053');
    expect(runMigrations(sqlite, upTo0052)).toEqual(['0052_pr_statuses']);
    expect(runMigrations(sqlite, upTo0052)).toEqual([]);
    // Re-running the SQL itself is harmless for the table (CREATE TABLE IF NOT EXISTS).
    expect(() => sqlite.exec('CREATE TABLE IF NOT EXISTS pr_statuses (url TEXT PRIMARY KEY)')).not.toThrow();

    expect(sqlite.prepare('SELECT pr_merge_action FROM projects WHERE id = ?').pluck().get('p')).toBe('none');
    const col = (sqlite.pragma('table_info(projects)') as { name: string; notnull: number; dflt_value: string }[]).find(
      (c) => c.name === 'pr_merge_action',
    );
    expect(col).toMatchObject({ notnull: 1, dflt_value: "'none'" });
    const cols = (sqlite.pragma('table_info(pr_statuses)') as { name: string; notnull: number; pk: number }[]).map(
      (c) => [c.name, c.notnull, c.pk],
    );
    expect(cols).toEqual([
      ['url', 0, 1],
      ['repo', 1, 0],
      ['number', 1, 0],
      ['title', 0, 0],
      ['state', 1, 0],
      ['checks', 1, 0],
      ['head_sha', 0, 0],
      ['merged_at', 0, 0],
      ['etag', 0, 0],
      ['error', 0, 0],
      ['fetched_at', 1, 0],
      ['checked_at', 0, 0],
    ]);
    // checks defaults to none; one row per URL.
    sqlite
      .prepare('INSERT INTO pr_statuses (url, repo, number, state, fetched_at) VALUES (?, ?, ?, ?, ?)')
      .run('https://github.com/o/r/pull/1', 'o/r', 1, 'open', ts);
    expect(sqlite.prepare('SELECT checks FROM pr_statuses').pluck().get()).toBe('none');
    expect(() =>
      sqlite
        .prepare('INSERT INTO pr_statuses (url, repo, number, state, fetched_at) VALUES (?, ?, ?, ?, ?)')
        .run('https://github.com/o/r/pull/1', 'o/r', 1, 'open', ts),
    ).toThrow(/UNIQUE|PRIMARY KEY/);
    // The old server's INSERT (no pr_merge_action column) still works during a blue/green overlap.
    sqlite
      .prepare('INSERT INTO projects (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('q', 'older-code', null, ts, ts);

    runMigrations(sqlite);
    const services = createServices(drizzle(sqlite, { schema }) as Db, new EventBus());
    expect(services.projects.get('q')).toMatchObject({ prMergeAction: 'none' });
    sqlite.close();
  });
});

describe('migration 0056_pr_link_sources', () => {
  const ts = '2026-01-01T00:00:00.000Z';
  const prUrl = 'https://github.com/o/r/pull/7';

  it('adds task_pr_sources and projects.pr_key_match / pr_sync_etag to a DB at 0055 with data; additive and idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0056'),
    );
    const addProject = sqlite.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)');
    addProject.run('p', 'demo', ts, ts);
    sqlite
      .prepare(
        'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('t', 'p', 'Existing', 'todo', 1, ts, ts);

    const upTo0056 = MIGRATIONS.filter((m) => m.id < '0057');
    expect(runMigrations(sqlite, upTo0056)).toEqual(['0056_pr_link_sources']);
    expect(runMigrations(sqlite, upTo0056)).toEqual([]);

    // Existing projects read as matching on, with no ETag yet.
    expect(sqlite.prepare('SELECT pr_key_match, pr_sync_etag FROM projects WHERE id = ?').get('p')).toEqual({
      pr_key_match: 1,
      pr_sync_etag: null,
    });
    const cols = (
      sqlite.pragma('table_info(projects)') as { name: string; notnull: number; dflt_value: string | null }[]
    ).filter((c) => c.name === 'pr_key_match' || c.name === 'pr_sync_etag');
    expect(cols).toEqual([
      expect.objectContaining({ name: 'pr_key_match', notnull: 1, dflt_value: '1' }),
      expect.objectContaining({ name: 'pr_sync_etag', notnull: 0 }),
    ]);
    // The old server's INSERT (no new columns) still works during a blue/green overlap and gets the default.
    addProject.run('p2', 'older', ts, ts);
    expect(sqlite.prepare('SELECT pr_key_match FROM projects WHERE id = ?').pluck().get('p2')).toBe(1);

    const srcCols = (
      sqlite.pragma('table_info(task_pr_sources)') as { name: string; notnull: number; pk: number }[]
    ).map((c) => [c.name, c.notnull, c.pk]);
    expect(srcCols).toEqual([
      ['task_id', 1, 1],
      ['url', 1, 2],
      ['source', 1, 0],
      ['matched_key', 0, 0],
      ['matched_in', 0, 0],
      ['linked_at', 1, 0],
      ['removed_at', 0, 0],
    ]);
    const fks = sqlite.pragma('foreign_key_list(task_pr_sources)') as {
      table: string;
      from: string;
      to: string;
      on_delete: string;
    }[];
    expect(fks).toEqual([expect.objectContaining({ table: 'tasks', from: 'task_id', to: 'id', on_delete: 'CASCADE' })]);

    const addSource = sqlite.prepare(
      'INSERT INTO task_pr_sources (task_id, url, source, matched_key, matched_in, linked_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    addSource.run('t', prUrl, 'key-match', 'AWM-1', 'branch', ts);
    expect(() => addSource.run('t', prUrl, 'manual', null, null, ts)).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(() => addSource.run('nope', prUrl, 'manual', null, null, ts)).toThrow(/FOREIGN KEY/);
    // Purging the task removes its source rows.
    sqlite.prepare('DELETE FROM tasks WHERE id = ?').run('t');
    expect(sqlite.prepare('SELECT count(*) FROM task_pr_sources').pluck().get()).toBe(0);
    sqlite.close();
  });

  it('a fresh DB has the table; projects read prKeyMatch true (never the ETag); the trash purge cascades to the source rows', () => {
    const { sqlite, db } = openDb(':memory:');
    expect(sqlite.prepare('SELECT 1 FROM _migrations WHERE id = ?').get('0056_pr_link_sources')).toBeTruthy();
    const services = createServices(db, new EventBus());
    const project = services.projects.create({ name: 'demo' });
    expect(project.prKeyMatch).toBe(true);
    expect(project).not.toHaveProperty('prSyncEtag');
    sqlite.prepare('UPDATE projects SET pr_sync_etag = ? WHERE id = ?').run('W/"abc"', project.id);
    expect(services.projects.get(project.id)).not.toHaveProperty('prSyncEtag');
    expect(services.projects.update(project.id, { prKeyMatch: false }).prKeyMatch).toBe(false);
    expect(sqlite.prepare('SELECT pr_key_match FROM projects WHERE id = ?').pluck().get(project.id)).toBe(0);

    const task = services.tasks.create({ projectId: project.id, title: 'T' });
    expect(services.tasks.get(task.id)?.prSources).toEqual([]);
    db.insert(schema.taskPrSources)
      .values({
        taskId: task.id,
        url: prUrl,
        source: 'key-match',
        matchedKey: 'DEMO-1',
        matchedIn: 'title',
        linkedAt: ts,
      })
      .run();
    services.tasks.delete(task.id);
    // The trash keeps the row (a restore brings the link source back); only the purge removes it.
    expect(sqlite.prepare('SELECT count(*) FROM task_pr_sources').pluck().get()).toBe(1);
    services.trash.purge();
    expect(sqlite.prepare('SELECT count(*) FROM task_pr_sources').pluck().get()).toBe(0);
    sqlite.close();
  });
});

describe('migration 0057_search_embeddings', () => {
  it('adds search_embeddings + a search_docs delete trigger to a DB at 0056 with data; additive and idempotent; no vec0', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(
      sqlite,
      MIGRATIONS.filter((m) => m.id < '0057'),
    );
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('p', 'demo', ts, ts);
    const insertTask = sqlite.prepare(
      'INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    insertTask.run('t0', 'p', 'Flaky checkout', 'todo', 1, ts, ts);
    insertTask.run('t1', 'p', 'Keep me', 'todo', 2, ts, ts);

    const upTo0057 = MIGRATIONS.filter((m) => m.id < '0058');
    expect(runMigrations(sqlite, upTo0057)).toEqual(['0057_search_embeddings']);
    expect(runMigrations(sqlite, upTo0057)).toEqual([]);
    const mine = MIGRATIONS.find((m) => m.id === '0057_search_embeddings')!;
    expect(() => sqlite.exec(mine.sql)).not.toThrow();
    // The vec0 table is created at runtime (db/vec.ts), never by a migration: a process without sqlite-vec migrates.
    expect(mine.sql).not.toMatch(/vec0|search_vec/);

    const cols = (
      sqlite.pragma('table_info(search_embeddings)') as { name: string; notnull: number; pk: number }[]
    ).map((c) => [c.name, c.notnull, c.pk]);
    expect(cols).toEqual([
      ['doc_id', 1, 1],
      ['model', 1, 0],
      ['content_hash', 1, 0],
      ['embedded_at', 1, 0],
    ]);

    const docIds = () =>
      sqlite.prepare("SELECT kind || ':' || ref_id FROM search_docs ORDER BY 1").pluck().all() as string[];
    expect(docIds()).toEqual(['task:t0', 'task:t1']);
    const embed = sqlite.prepare(
      'INSERT INTO search_embeddings (doc_id, model, content_hash, embedded_at) VALUES (?, ?, ?, ?)',
    );
    for (const id of docIds()) embed.run(id, 'bge-m3', 'h', ts);
    expect(() => embed.run('task:t0', 'bge-m3', 'h2', ts)).toThrow(/UNIQUE|PRIMARY KEY/);
    const embedded = () => sqlite.prepare('SELECT doc_id FROM search_embeddings ORDER BY doc_id').pluck().all();

    // An update of the doc keeps the state row (the worker sees the changed content_hash).
    sqlite.prepare('UPDATE tasks SET title = ? WHERE id = ?').run('Stable checkout', 't0');
    expect(embedded()).toEqual(['task:t0', 'task:t1']);
    // Deleting the source (and so its search_docs row) drops only its embedding state.
    sqlite.prepare('DELETE FROM tasks WHERE id = ?').run('t0');
    expect(docIds()).toEqual(['task:t1']);
    expect(embedded()).toEqual(['task:t1']);
    sqlite.close();
  });

  it('a fresh DB has search_embeddings and the trigger', () => {
    const { sqlite } = openDb(':memory:');
    expect(
      sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'search_embeddings'").get(),
    ).toBeTruthy();
    expect(
      sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'search_docs_embeddings_ad'").get(),
    ).toBeTruthy();
    sqlite.close();
  });
});

describe('migration 0083_tips_reports', () => {
  it('has one report per (project, day), the null project included', () => {
    const { sqlite } = openDb(':memory:');
    const ts = '2026-01-01T00:00:00.000Z';
    const ins = sqlite.prepare(
      "INSERT INTO tips_reports (id, project_id, day, json, markdown, created_at, updated_at) VALUES (?, ?, ?, '{}', '', ?, ?)",
    );
    ins.run('a', null, '2026-01-01', ts, ts);
    expect(() => ins.run('b', null, '2026-01-01', ts, ts)).toThrow(/UNIQUE/);
    ins.run('c', null, '2026-01-02', ts, ts);
    sqlite.close();
  });
});
