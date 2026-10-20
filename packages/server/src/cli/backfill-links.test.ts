import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { runBackfillLinks } from './backfill-links.js';

let dir: string;
let dbPath: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'awm-backfill-'));
  dbPath = path.join(dir, 'awm.db');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function seed() {
  const { sqlite } = openDb(dbPath);
  const now = new Date().toISOString();
  sqlite
    .prepare('INSERT INTO projects (id, name, root_path, created_at, updated_at) VALUES (?,?,?,?,?)')
    .run('p', 'P', '/repo', now, now);
  sqlite
    .prepare('INSERT INTO tasks (id, project_id, title, files, summary, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(
      't',
      'p',
      'T',
      JSON.stringify(['/repo/a.ts', '/repo/.claude/worktrees/w/b.ts', 'c.ts', '/repo/a.ts']),
      JSON.stringify({ changed: 'x', files: ['/repo/.claude/worktrees/w/d.ts', '/other/e.ts'], remaining: '' }),
      now,
      now,
    );
  sqlite
    .prepare('INSERT INTO subtasks (id, task_id, title, files, created_at, updated_at) VALUES (?,?,?,?,?,?)')
    .run('s', 't', 'S', JSON.stringify(['/repo/x.ts']), now, now);
  sqlite.close();
}
function read() {
  const { sqlite } = openDb(dbPath);
  const t = sqlite.prepare("SELECT files, summary FROM tasks WHERE id='t'").get() as { files: string; summary: string };
  const s = sqlite.prepare("SELECT files FROM subtasks WHERE id='s'").get() as { files: string };
  sqlite.close();
  return { tf: JSON.parse(t.files), sum: JSON.parse(t.summary), sf: JSON.parse(s.files) };
}

describe('runBackfillLinks', () => {
  it('dry run changes nothing', () => {
    seed();
    const r = runBackfillLinks({ dbPath, dryRun: true });
    expect(r).toMatchObject({ tasks: 1, subtasks: 1, summaries: 1 });
    expect(read().tf[0]).toBe('/repo/a.ts');
  });
  it('relativises and is idempotent', () => {
    seed();
    runBackfillLinks({ dbPath, dryRun: false });
    expect(read()).toEqual({
      tf: ['a.ts', 'b.ts', 'c.ts'],
      sum: { changed: 'x', files: ['d.ts', '/other/e.ts'], remaining: '' },
      sf: ['x.ts'],
    });
    expect(runBackfillLinks({ dbPath, dryRun: false })).toMatchObject({ tasks: 0, subtasks: 0, summaries: 0 });
  });
});
