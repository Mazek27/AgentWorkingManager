import { existsSync } from 'node:fs';
import { projectRoots } from '@awm/shared';
import { openDb } from '../db/index.js';
import { normalizeFile } from '../services/links.js';

export class BackfillError extends Error {}

export interface BackfillResult {
  dryRun: boolean;
  /** Rows changed (or that would change) per kind. */
  tasks: number;
  subtasks: number;
  summaries: number;
}

/** Relativises a list; returns null when nothing changes. De-duplicates and drops entries that normalise to nothing. */
function rewrite(files: unknown, roots: string[]): string[] | null {
  if (!Array.isArray(files)) return null;
  const out: string[] = [];
  for (const f of files) {
    if (typeof f !== 'string') return null;
    const n = normalizeFile(f, roots);
    if (n && !out.includes(n)) out.push(n);
  }
  return out.length === files.length && out.every((f, i) => f === files[i]) ? null : out;
}

const parseJson = (s: unknown): unknown => {
  if (typeof s !== 'string') return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

/**
 * `awm backfill-links`: one-off, idempotent. Rewrites file links stored before `normalizeFile` relativised
 * rootPath / `.claude/worktrees/<name>/` prefixes (tasks, subtasks, handoff summaries) with the same logic,
 * per project roots. Data-only; reads and writes the database file directly. A second run changes nothing.
 */
export function runBackfillLinks(opts: { dbPath: string; dryRun: boolean }): BackfillResult {
  if (opts.dbPath !== ':memory:' && !existsSync(opts.dbPath)) {
    throw new BackfillError(`Database not found: ${opts.dbPath} (use --db or AWM_DB_PATH)`);
  }
  const { sqlite } = openDb(opts.dbPath);
  const res: BackfillResult = { dryRun: opts.dryRun, tasks: 0, subtasks: 0, summaries: 0 };
  try {
    const projects = sqlite
      .prepare('SELECT id, root_path AS rootPath, root_paths AS rootPaths FROM projects')
      .all() as {
      id: string;
      rootPath: string | null;
      rootPaths: string | null;
    }[];
    const run = sqlite.transaction(() => {
      for (const p of projects) {
        const extra = parseJson(p.rootPaths);
        const roots = projectRoots({
          rootPath: p.rootPath,
          rootPaths: Array.isArray(extra) ? (extra as string[]) : [],
        });
        if (roots.length === 0) continue;
        const tasks = sqlite.prepare('SELECT id, files, summary FROM tasks WHERE project_id = ?').all(p.id) as {
          id: string;
          files: string | null;
          summary: string | null;
        }[];
        for (const t of tasks) {
          const files = rewrite(parseJson(t.files), roots);
          if (files) {
            res.tasks++;
            if (!opts.dryRun)
              sqlite.prepare('UPDATE tasks SET files = ? WHERE id = ?').run(JSON.stringify(files), t.id);
          }
          const sum = parseJson(t.summary) as { files?: unknown } | null;
          if (sum && typeof sum === 'object') {
            const sf = rewrite(sum.files, roots);
            if (sf) {
              res.summaries++;
              if (!opts.dryRun) {
                sqlite
                  .prepare('UPDATE tasks SET summary = ? WHERE id = ?')
                  .run(JSON.stringify({ ...sum, files: sf }), t.id);
              }
            }
          }
          const subs = sqlite.prepare('SELECT id, files FROM subtasks WHERE task_id = ?').all(t.id) as {
            id: string;
            files: string | null;
          }[];
          for (const s of subs) {
            const nf = rewrite(parseJson(s.files), roots);
            if (!nf) continue;
            res.subtasks++;
            if (!opts.dryRun)
              sqlite.prepare('UPDATE subtasks SET files = ? WHERE id = ?').run(JSON.stringify(nf), s.id);
          }
        }
      }
    });
    run();
    return res;
  } finally {
    sqlite.close();
  }
}

export function backfillSummary(r: BackfillResult): string[] {
  const verb = r.dryRun ? 'Would rewrite' : 'Rewrote';
  return [
    `${verb} file links on ${r.tasks} task(s), ${r.subtasks} subtask(s) and ${r.summaries} handoff summary(ies)${r.dryRun ? ' (dry run: nothing was changed).' : '.'}`,
  ];
}
