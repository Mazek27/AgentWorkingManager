import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices } from '../services/index.js';
import { PURGE_USAGE, PurgeError, parsePurgeArgs, purgeSummary, runPurge } from './purge.js';

let dir: string;
let dbPath: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'awm-purge-'));
  dbPath = path.join(dir, 'awm.db');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Two projects, each with one trashed task (two subtasks) and one live task; `old` tasks are backdated 60 days. */
function seed(): { alpha: string; beta: string; trashed: string[] } {
  const { sqlite, db } = openDb(dbPath);
  try {
    const s = createServices(db, new EventBus());
    const trashed: string[] = [];
    const ids: Record<string, string> = {};
    for (const name of ['Alpha', 'Beta']) {
      const p = s.projects.create({ name });
      ids[name] = p.id;
      const t = s.tasks.create({ projectId: p.id, title: `${name} trashed`, subtasks: ['a', 'b'] });
      s.tasks.create({ projectId: p.id, title: `${name} live` });
      s.tasks.delete(t.id);
      trashed.push(t.id);
    }
    const old = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    sqlite.prepare('UPDATE tasks SET deleted_at = ? WHERE id = ?').run(old, trashed[0]);
    return { alpha: ids.Alpha!, beta: ids.Beta!, trashed };
  } finally {
    sqlite.close();
  }
}

function count(sql: string, ...params: unknown[]): number {
  const { sqlite } = openDb(dbPath);
  try {
    return sqlite
      .prepare(sql)
      .pluck()
      .get(...params) as number;
  } finally {
    sqlite.close();
  }
}

describe('parsePurgeArgs', () => {
  it('requires --older-than or --all, rejects both, negative and non-integer days', () => {
    expect(() => parsePurgeArgs({})).toThrow(PURGE_USAGE);
    expect(() => parsePurgeArgs({ all: true, olderThan: '3' })).toThrow('either --older-than or --all');
    expect(() => parsePurgeArgs({ olderThan: '-1' })).toThrow(PurgeError);
    expect(() => parsePurgeArgs({ olderThan: '1.5' })).toThrow(/whole number of days/);
    expect(() => parsePurgeArgs({ olderThan: 'x' })).toThrow(PurgeError);
    expect(parsePurgeArgs({ olderThan: '30', project: 'demo' })).toEqual({
      olderThanDays: 30,
      project: 'demo',
      dryRun: false,
    });
    expect(parsePurgeArgs({ all: true, dryRun: true })).toEqual({
      olderThanDays: undefined,
      project: undefined,
      dryRun: true,
    });
  });
});

describe('runPurge', () => {
  it('prints per-project counts and supports --dry-run', () => {
    const { trashed } = seed();
    const dry = runPurge({ dbPath, dryRun: true });
    expect(purgeSummary(dry)).toEqual([
      'Alpha: would remove 1 task and 2 subtasks',
      'Beta: would remove 1 task and 2 subtasks',
      'Would remove 2 tasks and 4 subtasks from the trash (dry run: nothing was changed).',
    ]);
    expect(count('SELECT COUNT(*) FROM tasks')).toBe(4);

    const aged = runPurge({ dbPath, olderThanDays: 30, dryRun: false });
    expect(purgeSummary(aged, 30)).toEqual([
      'Alpha: removed 1 task and 2 subtasks',
      'Removed 1 task and 2 subtasks from the trash deleted at least 30 days ago; their activity entries are kept without links.',
    ]);
    expect(count('SELECT COUNT(*) FROM tasks WHERE id = ?', trashed[0])).toBe(0);
    expect(count('SELECT COUNT(*) FROM tasks WHERE id = ?', trashed[1])).toBe(1);
    expect(count("SELECT COUNT(*) FROM activity WHERE type = 'trash.purged'")).toBe(1);
    expect(purgeSummary(runPurge({ dbPath, olderThanDays: 30, dryRun: false }), 30)).toEqual([
      'Nothing deleted at least 30 days ago; nothing to purge.',
    ]);
  });

  it('scopes to a project by name or id; unknown project and missing database are errors', () => {
    const { beta } = seed();
    expect(() => runPurge({ dbPath, project: 'gamma', dryRun: false })).toThrow(
      'Project not found: gamma (available: Alpha, Beta)',
    );
    expect(runPurge({ dbPath, project: 'beta', dryRun: true }).projects.map((p) => p.projectName)).toEqual(['Beta']);
    expect(runPurge({ dbPath, project: beta, dryRun: false }).projects).toEqual([
      { projectId: beta, projectName: 'Beta', tasks: 1, subtasks: 2 },
    ]);
    expect(count('SELECT COUNT(*) FROM tasks WHERE deleted_at IS NOT NULL')).toBe(1);
    expect(() => runPurge({ dbPath: path.join(dir, 'missing.db'), dryRun: true })).toThrow(/Database not found/);
  });
});
