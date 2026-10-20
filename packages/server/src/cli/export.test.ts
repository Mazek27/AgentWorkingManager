import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ExportEnvelopeSchema, ProjectChangelogSchema } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { parseCsv } from '../services/csv.js';
import { createServices } from '../services/index.js';
import { EXPORT_CSV_COLUMNS } from '../services/project-export.js';
import { ExportError, runExport, runFullExport } from './export.js';

let dir: string;
let dbPath: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'awm-export-'));
  dbPath = path.join(dir, 'awm.db');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Seeds projects (each with one done task named after it) and closes the database. */
function seed(...names: string[]): Record<string, string> {
  const { sqlite, db } = openDb(dbPath);
  try {
    const s = createServices(db, new EventBus());
    const ids: Record<string, string> = {};
    for (const name of names) {
      const p = s.projects.create({ name });
      ids[name] = p.id;
      s.tasks.create({ projectId: p.id, title: `${name} task`, status: 'done' });
    }
    return ids;
  } finally {
    sqlite.close();
  }
}

describe('runExport', () => {
  it('resolves the project by name (case-insensitive) and by id', async () => {
    const ids = seed('Alpha', 'Beta');
    const byName = await runExport({ project: 'alpha', dbPath });
    expect(byName.output).toContain('# Changelog: Alpha');
    expect(byName.output).toContain('- **Alpha task**');
    expect(byName.format).toBe('md');
    const byId = await runExport({ project: ids.Beta, dbPath });
    expect(byId.output).toContain('# Changelog: Beta');
  });

  it('works without a project when there is exactly one', async () => {
    seed('Solo');
    const r = await runExport({ dbPath });
    expect(r).toMatchObject({ projectName: 'Solo', total: 1 });
  });

  it('without a project and several of them, lists the names', async () => {
    seed('Alpha', 'Beta');
    await expect(runExport({ dbPath })).rejects.toThrow('Several projects; pass one of: Alpha, Beta');
    await expect(runExport({ project: 'gamma', dbPath })).rejects.toThrow(ExportError);
  });

  it('a missing database is an error and is not created', async () => {
    const missing = path.join(dir, 'nope.db');
    await expect(runExport({ dbPath: missing })).rejects.toThrow(/Database not found/);
    expect(existsSync(missing)).toBe(false);
  });

  it('--format json output parses; bad options are rejected', async () => {
    seed('Solo');
    const r = await runExport({ dbPath, format: 'json', since: '2000-01-01', subtasks: true });
    const body = ProjectChangelogSchema.parse(JSON.parse(r.output));
    expect(body.since).toBe('2000-01-01T00:00:00.000Z');
    expect(body.entries[0]!.subtasks).toEqual([]);
    await expect(runExport({ dbPath, format: 'html' })).rejects.toThrow(ExportError);
    await expect(runExport({ dbPath, since: '2026-03-02', until: '2026-03-01' })).rejects.toThrow(
      /since must not be after until/,
    );
  });

  describe('runFullExport (--all)', () => {
    it('defaults to the JSON envelope of every task', async () => {
      seed('Solo');
      const r = await runFullExport({ dbPath });
      const env = ExportEnvelopeSchema.parse(JSON.parse(r.output));
      expect(r).toMatchObject({ format: 'json', projectName: 'Solo', tasks: 1, subtasks: 0 });
      expect(env.tasks.map((t) => t.title)).toEqual(['Solo task']);
      expect(r.output.endsWith('}\n')).toBe(true);
    });

    it('writes CSV with the base columns, honours scope and --out', async () => {
      seed('Solo');
      const out = path.join(dir, 'tasks.csv');
      const r = await runFullExport({ dbPath, format: 'csv', scope: 'open', out });
      expect(r).toMatchObject({ format: 'csv', tasks: 0, outPath: out });
      const rows = parseCsv(await readFile(out, 'utf8'));
      expect(rows).toEqual([[...EXPORT_CSV_COLUMNS]]);
      const done = await runFullExport({ dbPath, format: 'csv', scope: 'done', archived: false });
      expect(parseCsv(done.output)).toHaveLength(2);
    });

    it('resolves the project like the changelog export and rejects bad options', async () => {
      seed('Alpha', 'Beta');
      const r = await runFullExport({ dbPath, project: 'beta' });
      expect(r.projectName).toBe('Beta');
      await expect(runFullExport({ dbPath })).rejects.toThrow('Several projects; pass one of: Alpha, Beta');
      await expect(runFullExport({ dbPath, project: 'Alpha', format: 'md' })).rejects.toThrow(ExportError);
      await expect(runFullExport({ dbPath, project: 'Alpha', scope: 'nope' })).rejects.toThrow(ExportError);
      await expect(runFullExport({ dbPath: path.join(dir, 'nope.db') })).rejects.toThrow(/Database not found/);
    });
  });

  it('--out writes the file', async () => {
    seed('Solo');
    const out = path.join(dir, 'CHANGELOG.md');
    const r = await runExport({ dbPath, out });
    expect(r.outPath).toBe(out);
    expect(await readFile(out, 'utf8')).toBe(r.output);
  });
});
