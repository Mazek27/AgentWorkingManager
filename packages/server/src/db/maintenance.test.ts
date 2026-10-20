import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventBus } from '../events.js';
import { createServices } from '../services/index.js';
import { openDb } from './index.js';
import {
  backupCompress,
  backupDb,
  defaultBackupPath,
  gunzipFile,
  inspectBackup,
  isGzipFile,
  isServerRunning,
  restoreDb,
  runMaintenance,
  shouldVacuum,
  uniquePath,
  VACUUM_MIN_FREE_BYTES,
} from './maintenance.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migrations.js';

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'awm-maint-'));
  dbPath = join(dir, 'awm.db');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const noServer = async () => false;

/** Opens `path` (migrated), creates `project` with `tasks` tasks via the services and returns the open DB. */
function seedOpen(path: string, project: string, tasks: number) {
  const opened = openDb(path);
  const s = createServices(opened.db, new EventBus());
  const p = s.projects.create({ name: project });
  for (let i = 0; i < tasks; i++) s.tasks.create({ projectId: p.id, title: `${project} ${i}` });
  return opened;
}

function seed(path: string, project: string, tasks: number): void {
  seedOpen(path, project, tasks).sqlite.close();
}

/** Project names of a backup; a `.gz` is gunzipped to a temp file first. */
async function gzProjectNames(path: string): Promise<string[]> {
  const plain = join(dir, `peek-${basename(path)}.db`);
  await gunzipFile(path, plain);
  try {
    return projectNames(plain);
  } finally {
    rmSync(plain, { force: true });
  }
}

function projectNames(path: string): string[] {
  const sqlite = new Database(path, { readonly: true, fileMustExist: true });
  try {
    return sqlite.prepare('SELECT name FROM projects ORDER BY name').pluck().all() as string[];
  } finally {
    sqlite.close();
  }
}

/** A backup-like DB at the given migration subset (no services: the schema may be old). */
function oldDb(path: string, maxIdExclusive: string, projectName = 'Old'): void {
  const sqlite = new Database(path);
  runMigrations(
    sqlite,
    MIGRATIONS.filter((m) => m.id < maxIdExclusive),
  );
  const ts = '2026-01-01T00:00:00.000Z';
  sqlite
    .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('p1', projectName, ts, ts);
  sqlite
    .prepare('INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('t1', 'p1', 'T', ts, ts);
  sqlite.close();
}

describe('backupDb', () => {
  it('snapshot includes data still in the WAL and is a valid DELETE-mode DB', async () => {
    const { sqlite, db } = seedOpen(dbPath, 'Live', 0);
    sqlite.pragma('wal_autocheckpoint = 0'); // keep the next writes in the WAL
    const s = createServices(db, new EventBus());
    const p = s.projects.list()[0]!;
    for (let i = 0; i < 5; i++) s.tasks.create({ projectId: p.id, title: `t${i}` });
    expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);

    const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
    const out = join(dir, 'backups', 'b.db');
    const r = await backupDb(reader, out);
    reader.close();
    sqlite.close();

    expect(r).toMatchObject({ path: out, projects: 1, tasks: 5 });
    expect(r.bytes).toBe(statSync(out).size);
    const copy = new Database(out, { readonly: true });
    expect(copy.pragma('journal_mode', { simple: true })).toBe('delete');
    expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(copy.prepare('SELECT COUNT(*) FROM tasks').pluck().get()).toBe(5);
    copy.close();
    expect(existsSync(`${out}-wal`)).toBe(false);
    expect(readdirSync(join(dir, 'backups')).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });

  it('refuses an existing out without force and overwrites it with force', async () => {
    seed(dbPath, 'A', 1);
    const out = join(dir, 'b.db');
    writeFileSync(out, 'old');
    const src = new Database(dbPath, { readonly: true });
    await expect(backupDb(src, out)).rejects.toThrow(/already exists.*--force/);
    const r = await backupDb(src, out, { force: true });
    src.close();
    expect(r.tasks).toBe(1);
    expect(projectNames(out)).toEqual(['A']);
  });

  it('a failure leaves no tmp or partial out', async () => {
    seed(dbPath, 'A', 1);
    const out = join(dir, 'isadir');
    mkdirSync(out); // rename onto a directory fails after the tmp file was written and verified
    const src = new Database(dbPath, { readonly: true });
    await expect(backupDb(src, out, { force: true })).rejects.toThrow();
    src.close();
    expect(readdirSync(dir).filter((f) => f.includes('.tmp-'))).toEqual([]);
    expect(statSync(out).isDirectory()).toBe(true);
  });

  it('rejects an in-memory source', async () => {
    const { sqlite } = openDb(':memory:');
    await expect(backupDb(sqlite, join(dir, 'm.db'))).rejects.toThrow(/in-memory/);
    sqlite.close();
    expect(existsSync(join(dir, 'm.db'))).toBe(false);
  });

  it('copy is consistent while another connection writes', async () => {
    const { sqlite } = seedOpen(dbPath, 'Big', 0);
    const projectId = sqlite.prepare('SELECT id FROM projects').pluck().get() as string;
    const ts = '2026-01-01T00:00:00.000Z';
    const insert = sqlite.prepare(
      'INSERT INTO tasks (id, project_id, title, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const big = 'x'.repeat(2000);
    sqlite.transaction(() => {
      for (let i = 0; i < 3000; i++) insert.run(`b${i}`, projectId, `t${i}`, big, ts, ts); // > 1000 pages: several steps
    })();
    const reader = new Database(dbPath, { readonly: true });
    const pending = backupDb(reader, join(dir, 'c.db'));
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setImmediate(r));
      insert.run(`w${i}`, projectId, `w${i}`, null, ts, ts);
    }
    const r = await pending;
    reader.close();
    sqlite.close();
    expect(r.tasks).toBeGreaterThanOrEqual(3000);
    expect(r.tasks).toBeLessThanOrEqual(3003);
    const copy = new Database(r.path, { readonly: true });
    expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
    copy.close();
  });
});

describe('defaultBackupPath', () => {
  it('uses <dbdir>/backups/awm-YYYYMMDD-HHmmss.db.gz and honours AWM_BACKUP_DIR', () => {
    const now = new Date(2026, 9, 8, 7, 5, 3);
    const p = defaultBackupPath(join(dir, 'awm.db'), now, {});
    expect(p).toBe(join(dir, 'backups', 'awm-20261008-070503.db.gz'));
    expect(p.slice(2)).not.toContain(':'); // skip a Windows drive letter
    expect(defaultBackupPath(join(dir, 'awm.db'), now, { AWM_BACKUP_DIR: join(dir, 'elsewhere') })).toBe(
      join(dir, 'elsewhere', 'awm-20261008-070503.db.gz'),
    );
  });

  it('AWM_BACKUP_COMPRESS=off writes a raw .db', () => {
    const now = new Date(2026, 9, 8, 7, 5, 3);
    expect(defaultBackupPath(join(dir, 'awm.db'), now, { AWM_BACKUP_COMPRESS: 'off' })).toBe(
      join(dir, 'backups', 'awm-20261008-070503.db'),
    );
    expect(backupCompress({})).toBe(true);
    expect(backupCompress({ AWM_BACKUP_COMPRESS: 'on' })).toBe(true);
    for (const v of ['off', 'OFF', 'false', '0', 'none', 'no'])
      expect(backupCompress({ AWM_BACKUP_COMPRESS: v })).toBe(false);
  });
});

describe('uniquePath', () => {
  it('numbers before .db.gz and .db', () => {
    writeFileSync(join(dir, 'awm-1.db.gz'), 'x');
    writeFileSync(join(dir, 'awm-1.db'), 'x');
    expect(uniquePath(join(dir, 'awm-1.db.gz'))).toBe(join(dir, 'awm-1-2.db.gz'));
    expect(uniquePath(join(dir, 'awm-1.db'))).toBe(join(dir, 'awm-1-2.db'));
    expect(uniquePath(join(dir, 'awm-2.db.gz'))).toBe(join(dir, 'awm-2.db.gz'));
  });
});

describe('compressed backups', () => {
  it('backupDb to .db.gz writes gzip (smaller than the DB), no temp files, and restoreDb brings the same rows back', async () => {
    seed(join(dir, 'src.db'), 'Gz', 200);
    const src = new Database(join(dir, 'src.db'), { readonly: true });
    const out = join(dir, 'out', 'awm-20260101-000000.db.gz');
    const r = await backupDb(src, out);
    src.close();
    expect(r).toMatchObject({ path: out, projects: 1, tasks: 200 });
    expect(r.bytes).toBe(statSync(out).size);
    expect(r.bytes).toBeLessThan(statSync(join(dir, 'src.db')).size / 3);
    const head = readFileSync(out).subarray(0, 2);
    expect([head[0], head[1]]).toEqual([0x1f, 0x8b]);
    expect(readdirSync(join(dir, 'out'))).toEqual(['awm-20260101-000000.db.gz']);
    expect(await gzProjectNames(out)).toEqual(['Gz']);

    seed(dbPath, 'Current', 1);
    const restored = await restoreDb(out, dbPath, { probe: noServer, env: {} });
    expect(restored).toMatchObject({ projects: 1, tasks: 200 });
    expect(basename(restored.safetyCopy!)).toMatch(/^awm-pre-import-\d{8}-\d{6}\.db\.gz$/);
    expect(await gzProjectNames(restored.safetyCopy!)).toEqual(['Current']);
    expect(projectNames(dbPath)).toEqual(['Gz']);
    const live = new Database(dbPath, { readonly: true });
    expect(live.prepare('SELECT COUNT(*) FROM tasks').pluck().get()).toBe(200);
    live.close();
    expect(readdirSync(dir).filter((f) => f.includes('.gunzip-') || f.includes('.import-'))).toEqual([]);
  });

  it('a raw SQLite file named .db.gz (written by an AWM before compression) is imported as it is', async () => {
    seed(join(dir, 'src.db'), 'RawNamedGz', 2);
    const src = new Database(join(dir, 'src.db'), { readonly: true });
    const raw = join(dir, 'awm-deploy-20261020-124839.db');
    await backupDb(src, raw);
    src.close();
    const misnamed = `${raw}.gz`;
    copyFileSync(raw, misnamed);
    expect(isGzipFile(misnamed)).toBe(false);
    seed(dbPath, 'Current', 1);
    const r = await restoreDb(misnamed, dbPath, { probe: noServer });
    expect(r).toMatchObject({ projects: 1, tasks: 2 });
    expect(projectNames(dbPath)).toEqual(['RawNamedGz']);
  });

  it('a corrupt gzip stream fails with a clear reason and leaves the DB untouched', async () => {
    seed(dbPath, 'Current', 1);
    const bad = join(dir, 'bad.db.gz');
    writeFileSync(bad, Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.from('not really gzip')]));
    expect(isGzipFile(bad)).toBe(true);
    await expect(restoreDb(bad, dbPath, { probe: noServer })).rejects.toThrow(/Cannot decompress/);
    expect(projectNames(dbPath)).toEqual(['Current']);
    expect(readdirSync(dir).filter((f) => f.includes('.gunzip-'))).toEqual([]);
  });
});

describe('inspectBackup', () => {
  it('rejects a non-SQLite file, an empty file, missing tables and an unknown migration id', async () => {
    const text = join(dir, 'text.db');
    writeFileSync(text, 'this is not a database, just some text that is long enough to have a header'.repeat(10));
    expect(() => inspectBackup(text)).toThrow(/Not a SQLite database/);

    const empty = join(dir, 'empty.db');
    writeFileSync(empty, '');
    expect(() => inspectBackup(empty)).toThrow(/empty file/);

    expect(() => inspectBackup(join(dir, 'nope.db'))).toThrow(/not found/);

    const other = join(dir, 'other.db');
    const o = new Database(other);
    o.exec('CREATE TABLE projects (id TEXT)');
    o.close();
    expect(() => inspectBackup(other)).toThrow(/missing tables: agents, tasks, subtasks, activity, _migrations/);

    seed(dbPath, 'A', 2);
    const newer = join(dir, 'newer.db');
    const src = new Database(dbPath, { readonly: true });
    await backupDb(src, newer);
    src.close();
    const n = new Database(newer);
    n.prepare('INSERT INTO _migrations (id, applied_at) VALUES (?, ?)').run('9999_future', '2030-01-01T00:00:00.000Z');
    n.close();
    expect(() => inspectBackup(newer)).toThrow(/newer AWM.*9999_future.*upgrade AWM/);
  });

  it('counts rows and lists the pending migrations of an older backup', () => {
    const file = join(dir, 'old.db');
    oldDb(file, '0010');
    const info = inspectBackup(file);
    expect(info.projects).toBe(1);
    expect(info.tasks).toBe(1);
    expect(info.pendingMigrations).toEqual(
      MIGRATIONS.map((m) => m.id)
        .filter((id) => id >= '0010')
        .sort(),
    );
  });
});

describe('restoreDb', () => {
  it('replaces the DB, folds a leftover WAL into the safety copy and leaves no -wal/-shm', async () => {
    // A "crashed" live DB: main file + a WAL holding a write that was never checkpointed.
    const live = seedOpen(join(dir, 'src.db'), 'OldLive', 1);
    live.sqlite.pragma('wal_autocheckpoint = 0');
    createServices(live.db, new EventBus()).projects.create({ name: 'OnlyInWal' });
    copyFileSync(join(dir, 'src.db'), dbPath);
    copyFileSync(join(dir, 'src.db-wal'), `${dbPath}-wal`);
    live.sqlite.close();

    const backup = join(dir, 'backup.db');
    seed(join(dir, 'b-src.db'), 'FromBackup', 3);
    const b = new Database(join(dir, 'b-src.db'), { readonly: true });
    await backupDb(b, backup);
    b.close();

    const r = await restoreDb(backup, dbPath, {
      probe: noServer,
      backupDir: join(dir, 'safety'),
      now: new Date(2026, 0, 2, 3, 4, 5),
      env: { AWM_BACKUP_COMPRESS: 'off' },
    });
    expect(r).toMatchObject({ projects: 1, tasks: 3, pendingMigrations: [] });
    expect(r.safetyCopy).toBe(join(dir, 'safety', 'awm-pre-import-20260102-030405.db'));
    expect(projectNames(r.safetyCopy!)).toEqual(['OldLive', 'OnlyInWal']);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
    expect(readdirSync(dir).filter((f) => f.includes('.import-'))).toEqual([]);

    const { sqlite } = openDb(dbPath);
    expect(sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(sqlite.prepare('SELECT name FROM projects').pluck().all()).toEqual(['FromBackup']);
    expect(runMigrations(sqlite)).toEqual([]); // migrate after import is a no-op
    sqlite.close();

    // A second import in the same second gets its own safety copy name.
    const r2 = await restoreDb(backup, dbPath, {
      probe: noServer,
      backupDir: join(dir, 'safety'),
      now: new Date(2026, 0, 2, 3, 4, 5),
      env: { AWM_BACKUP_COMPRESS: 'off' },
    });
    expect(r2.safetyCopy).toBe(join(dir, 'safety', 'awm-pre-import-20260102-030405-2.db'));
  });

  it('migrates an older backup before the swap', async () => {
    seed(dbPath, 'Current', 0);
    const backup = join(dir, 'old.db');
    oldDb(backup, '0005', 'Ancient');
    const r = await restoreDb(backup, dbPath, { probe: noServer, env: {} });
    expect(r.pendingMigrations.length).toBe(MIGRATIONS.filter((m) => m.id >= '0005').length);
    expect(dirname(r.safetyCopy!)).toBe(join(dir, 'backups'));
    expect(basename(r.safetyCopy!)).toMatch(/^awm-pre-import-\d{8}-\d{6}\.db\.gz$/);
    expect(await gzProjectNames(r.safetyCopy!)).toEqual(['Current']);
    const { sqlite, db } = openDb(dbPath);
    expect(runMigrations(sqlite)).toEqual([]);
    expect(
      createServices(db, new EventBus())
        .projects.list()
        .map((p) => p.name),
    ).toEqual(['Ancient']);
    sqlite.close();
  });

  it('a failing migration leaves the live DB untouched', async () => {
    seed(dbPath, 'Current', 2);
    const backup = join(dir, 'old.db');
    oldDb(backup, '0005');
    const migrations = [...MIGRATIONS, { id: '9999_broken', sql: 'ALTER TABLE nope ADD COLUMN x TEXT' }];
    await expect(restoreDb(backup, dbPath, { probe: noServer, migrations })).rejects.toThrow(
      /Migrating the backup failed/,
    );
    expect(projectNames(dbPath)).toEqual(['Current']);
    expect(readdirSync(dir).filter((f) => f.includes('.import-'))).toEqual([]);
    expect(existsSync(join(dir, 'backups'))).toBe(false); // failed before the safety copy
  });

  it('aborts when the safety copy cannot be written', async () => {
    seed(dbPath, 'Current', 1);
    const backup = join(dir, 'b.db');
    oldDb(backup, '9999', 'New');
    writeFileSync(join(dir, 'afile'), 'x');
    await expect(restoreDb(backup, dbPath, { probe: noServer, backupDir: join(dir, 'afile', 'sub') })).rejects.toThrow(
      /safety copy.*nothing was changed/,
    );
    expect(projectNames(dbPath)).toEqual(['Current']);
    expect(readdirSync(dir).filter((f) => f.includes('.import-'))).toEqual([]);
  });

  it('restores when there is no live DB yet (no safety copy)', async () => {
    const backup = join(dir, 'b.db');
    oldDb(backup, '9999', 'Fresh');
    const target = join(dir, 'new', 'awm.db');
    const r = await restoreDb(backup, target, { probe: noServer });
    expect(r.safetyCopy).toBeNull();
    expect(projectNames(target)).toEqual(['Fresh']);
  });

  describe('with a server answering on the port', () => {
    let server: Server;
    let port: number;
    beforeEach(async () => {
      server = createServer((_req, res) => {
        res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"Unauthorized"}');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
    });
    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('isServerRunning treats any answer (401 included) as running', async () => {
      expect(await isServerRunning(port)).toBe(true);
    });

    it('restoreDb refuses and changes nothing', async () => {
      seed(dbPath, 'Current', 1);
      const backup = join(dir, 'b.db');
      oldDb(backup, '9999', 'New');
      await expect(restoreDb(backup, dbPath, { port })).rejects.toThrow(
        new RegExp(`server is running on port ${port}`),
      );
      expect(projectNames(dbPath)).toEqual(['Current']);
    });
  });

  it('isServerRunning is false when nothing listens', async () => {
    const s = createServer();
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    const free = (s.address() as AddressInfo).port;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    expect(await isServerRunning(free)).toBe(false);
  });
});

describe('runMaintenance', () => {
  it('truncates the WAL file', () => {
    const { sqlite } = seedOpen(dbPath, 'A', 20);
    expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
    const r = runMaintenance(sqlite);
    expect(r).toMatchObject({ ok: true, checkpoint: 'TRUNCATE', vacuumed: false });
    expect(statSync(`${dbPath}-wal`).size).toBe(0);
    sqlite.close();
  });

  it('vacuums only above the free ratio / bytes threshold', () => {
    const { sqlite } = seedOpen(dbPath, 'A', 0);
    expect(runMaintenance(sqlite).vacuumed).toBe(false); // fresh DB

    const projectId = sqlite.prepare('SELECT id FROM projects').pluck().get() as string;
    const ts = '2026-01-01T00:00:00.000Z';
    const insert = sqlite.prepare(
      'INSERT INTO tasks (id, project_id, title, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    sqlite.transaction(() => {
      for (let i = 0; i < 1500; i++) insert.run(`b${i}`, projectId, `t${i}`, 'x'.repeat(2000), ts, ts);
    })();
    sqlite.prepare('DELETE FROM tasks').run();
    sqlite.pragma('wal_checkpoint(TRUNCATE)');
    const before = statSync(dbPath).size;

    // Thresholds are injectable: an impossible byte threshold skips VACUUM.
    const skipped = runMaintenance(sqlite, { thresholds: { minFreeBytes: Number.MAX_SAFE_INTEGER } });
    expect(skipped).toMatchObject({ ok: true, vacuumed: false });
    expect(skipped.freePages! * skipped.pageSize!).toBeGreaterThanOrEqual(VACUUM_MIN_FREE_BYTES);

    const r = runMaintenance(sqlite);
    expect(r).toMatchObject({ ok: true, vacuumed: true });
    expect(statSync(dbPath).size).toBeLessThan(before / 4);
    expect(r.bytesAfter).toBeLessThan(r.bytesBefore!);
    expect(sqlite.pragma('freelist_count', { simple: true })).toBe(0);
    sqlite.close();
  });

  it('falls back to PASSIVE when a reader blocks TRUNCATE', () => {
    const { sqlite, db } = seedOpen(dbPath, 'A', 1);
    sqlite.pragma('busy_timeout = 0');
    const reader = new Database(dbPath, { readonly: true });
    reader.exec('BEGIN');
    reader.prepare('SELECT COUNT(*) FROM tasks').get(); // holds a read snapshot
    createServices(db, new EventBus()).projects.create({ name: 'B' }); // a WAL frame the reader still needs
    const r = runMaintenance(sqlite);
    expect(r).toMatchObject({ ok: true, busy: true, checkpoint: 'PASSIVE' });
    reader.exec('COMMIT');
    reader.close();
    sqlite.close();
  });

  it('never throws on a closed DB', () => {
    const { sqlite } = openDb(dbPath);
    sqlite.close();
    const r = runMaintenance(sqlite);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not open/i);
  });
});

describe('shouldVacuum', () => {
  const page = 4096;
  it('needs both the free ratio and the free bytes', () => {
    // 1000 free of 2000 pages = 50 %, ~3.9 MiB
    expect(shouldVacuum({ freePages: 1000, pageCount: 2000, pageSize: page })).toBe(true);
    // 50 % free but only 40 KiB
    expect(shouldVacuum({ freePages: 10, pageCount: 20, pageSize: page })).toBe(false);
    // 4 MiB free but only 10 %
    expect(shouldVacuum({ freePages: 1000, pageCount: 10_000, pageSize: page })).toBe(false);
    // exactly at both thresholds
    expect(shouldVacuum({ freePages: 256, pageCount: 1280, pageSize: page })).toBe(true);
    expect(shouldVacuum({ freePages: 0, pageCount: 0, pageSize: page })).toBe(false);
    expect(shouldVacuum({ freePages: 10, pageCount: 20, pageSize: page }, { minFreeRatio: 0.1, minFreeBytes: 1 })).toBe(
      true,
    );
  });
});
