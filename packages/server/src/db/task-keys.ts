import { deriveProjectKey } from '@awm/shared';
import type BetterSqlite3 from 'better-sqlite3';

/**
 * Gives every project without a key a derived one, and every task without a number the next numbers of its project
 * (CONTRACT "Task keys"), in creation order (deleted and archived tasks included). Also lifts
 * `projects.next_task_number` above the highest number in use. Only NULL rows are touched, so it is idempotent: the
 * migration that adds the columns runs it as its backfill, and the server runs it at boot for rows an older server
 * wrote during a blue/green overlap. Maintenance like a migration: no activity rows, no events. Returns how many
 * projects and tasks it filled.
 */
export function healTaskKeys(sqlite: BetterSqlite3.Database): { projects: number; tasks: number } {
  const pending = sqlite
    .prepare(
      `SELECT (SELECT count(*) FROM projects WHERE key IS NULL) AS projects,
              (SELECT count(*) FROM tasks WHERE number IS NULL) AS tasks,
              (SELECT count(*) FROM projects p WHERE p.next_task_number <=
                 (SELECT coalesce(max(t.number), 0) FROM tasks t WHERE t.project_id = p.id)) AS behind`,
    )
    .get() as { projects: number; tasks: number; behind: number };
  if (pending.projects === 0 && pending.tasks === 0 && pending.behind === 0) return { projects: 0, tasks: 0 };
  return sqlite.transaction(() => {
    let projects = 0;
    let tasks = 0;
    const taken = new Set(
      (sqlite.prepare('SELECT key FROM projects WHERE key IS NOT NULL').pluck().all() as string[]).map((k) =>
        k.toUpperCase(),
      ),
    );
    const setKey = sqlite.prepare('UPDATE projects SET key = ? WHERE id = ?');
    const unkeyed = sqlite
      .prepare('SELECT id, name FROM projects WHERE key IS NULL ORDER BY created_at, rowid')
      .all() as {
      id: string;
      name: string;
    }[];
    for (const p of unkeyed) {
      const key = deriveProjectKey(p.name, taken);
      taken.add(key);
      setKey.run(key, p.id);
      projects++;
    }

    const projectIds = sqlite.prepare('SELECT id FROM projects ORDER BY created_at, rowid').pluck().all() as string[];
    // The last number handed out: the counter, or the highest number in use when the counter is behind.
    const lastNumber = sqlite
      .prepare(
        `SELECT max(p.next_task_number - 1, coalesce((SELECT max(t.number) FROM tasks t WHERE t.project_id = p.id), 0))
           FROM projects p WHERE p.id = ?`,
      )
      .pluck();
    const unnumbered = sqlite
      .prepare('SELECT id FROM tasks WHERE project_id = ? AND number IS NULL ORDER BY created_at, rowid')
      .pluck();
    const setNumber = sqlite.prepare('UPDATE tasks SET number = ? WHERE id = ?');
    const setNext = sqlite.prepare('UPDATE projects SET next_task_number = ? WHERE id = ? AND next_task_number <> ?');
    for (const projectId of projectIds) {
      let last = lastNumber.get(projectId) as number;
      for (const taskId of unnumbered.all(projectId) as string[]) {
        setNumber.run(++last, taskId);
        tasks++;
      }
      setNext.run(last + 1, projectId, last + 1);
    }
    return { projects, tasks };
  })();
}
