import { existsSync } from 'node:fs';
import { openDb } from '../db/index.js';
import { cliBus } from '../event-relay.js';
import { createServices, type PurgeResult } from '../services/index.js';

/** `awm purge` options as given on the command line. */
export interface PurgeArgs {
  /** `--older-than <days>` (string from commander). */
  olderThan?: string;
  all?: boolean;
  /** Project name (case-insensitive) or id. */
  project?: string;
  dryRun?: boolean;
}

export interface PurgeCommandOptions {
  /** Days; undefined = `--all`. */
  olderThanDays?: number;
  project?: string;
  dryRun: boolean;
  dbPath: string;
}

/** User-facing CLI error (printed without a stack, exit code 1). */
export class PurgeError extends Error {}

export const PURGE_USAGE =
  'Pass --older-than <days> (e.g. --older-than 30) to remove trashed items deleted at least that long ago, or --all for every trashed item.';

/** Validates the flags: exactly one of `--older-than <days>` (an integer >= 0) and `--all`. */
export function parsePurgeArgs(args: PurgeArgs): Pick<PurgeCommandOptions, 'olderThanDays' | 'project' | 'dryRun'> {
  if (args.all && args.olderThan !== undefined) throw new PurgeError('Use either --older-than or --all, not both.');
  if (!args.all && args.olderThan === undefined) throw new PurgeError(PURGE_USAGE);
  let olderThanDays: number | undefined;
  if (args.olderThan !== undefined) {
    const raw = args.olderThan.trim();
    if (!/^\d+$/.test(raw) || Number(raw) > 36500) {
      throw new PurgeError(`--older-than must be a whole number of days (0-36500), got: ${args.olderThan}`);
    }
    olderThanDays = Number(raw);
  }
  return { olderThanDays, project: args.project, dryRun: args.dryRun === true };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Human-readable lines for a purge result (one per project plus a total). */
export function purgeSummary(result: PurgeResult, olderThanDays?: number): string[] {
  const age = olderThanDays === undefined ? '' : ` deleted at least ${plural(olderThanDays, 'day')} ago`;
  if (result.projects.length === 0)
    return [olderThanDays === undefined ? 'The trash is empty; nothing to purge.' : `Nothing${age}; nothing to purge.`];
  const scope = `from the trash${age}`;
  const verb = result.dryRun ? 'Would remove' : 'Removed';
  const lines = result.projects.map(
    (p) => `${p.projectName}: ${verb.toLowerCase()} ${plural(p.tasks, 'task')} and ${plural(p.subtasks, 'subtask')}`,
  );
  const tasks = result.projects.reduce((n, p) => n + p.tasks, 0);
  const subtasks = result.projects.reduce((n, p) => n + p.subtasks, 0);
  lines.push(
    `${verb} ${plural(tasks, 'task')} and ${plural(subtasks, 'subtask')} ${scope}` +
      (result.dryRun ? ' (dry run: nothing was changed).' : '; their activity entries are kept without links.'),
  );
  return lines;
}

/**
 * `awm purge`: hard-deletes trashed tasks / subtasks, reading the database directly (works with the server
 * stopped or running; open UIs catch up on their next refetch). Never creates a database.
 */
export function runPurge(opts: PurgeCommandOptions): PurgeResult {
  if (opts.dbPath !== ':memory:' && !existsSync(opts.dbPath)) {
    throw new PurgeError(`Database not found: ${opts.dbPath} (use --db or AWM_DB_PATH)`);
  }
  const { sqlite, db } = openDb(opts.dbPath);
  try {
    const s = createServices(db, cliBus(sqlite));
    let projectId: string | undefined;
    if (opts.project !== undefined) {
      const projects = s.projects.list();
      const wanted = opts.project.toLowerCase();
      const found =
        projects.find((p) => p.id === opts.project) ?? projects.find((p) => p.name.toLowerCase() === wanted);
      if (!found) {
        const names = projects.map((p) => p.name).join(', ') || '(none)';
        throw new PurgeError(`Project not found: ${opts.project} (available: ${names})`);
      }
      projectId = found.id;
    }
    return s.trash.purge({ olderThanDays: opts.olderThanDays, projectId, dryRun: opts.dryRun });
  } finally {
    sqlite.close();
  }
}
