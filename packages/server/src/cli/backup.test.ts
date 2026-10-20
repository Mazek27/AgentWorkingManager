import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { EventBus } from '../events.js';
import { createServices } from '../services/index.js';
import { type BackupIo, formatBytes, runBackupCommand, runBackupPruneCommand, runImportCommand } from './backup.js';

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'awm-backup-cli-'));
  dbPath = join(dir, 'awm.db');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function seed(path: string, name: string, tasks: number): void {
  const { sqlite, db } = openDb(path);
  const s = createServices(db, new EventBus());
  const p = s.projects.create({ name });
  for (let i = 0; i < tasks; i++) s.tasks.create({ projectId: p.id, title: `${name} ${i}` });
  sqlite.close();
}

function names(path: string): string[] {
  const sqlite = new Database(path, { readonly: true });
  try {
    return sqlite.prepare('SELECT name FROM projects').pluck().all() as string[];
  } finally {
    sqlite.close();
  }
}

function io(opts: { isTTY?: boolean; answer?: string } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const prompt = vi.fn(async () => opts.answer ?? '');
  const value: BackupIo = { out: (l) => out.push(l), err: (l) => err.push(l), isTTY: opts.isTTY ?? false, prompt };
  return { io: value, out, err, prompt };
}

const noServer = { probe: async () => false };

describe('awm backup', () => {
  it('writes the default backup path and prints a summary', async () => {
    seed(dbPath, 'A', 2);
    const t = io();
    const code = await runBackupCommand({ dbPath, now: new Date(2026, 9, 8, 13, 14, 15) }, t.io);
    expect(code).toBe(0);
    const out = join(dir, 'backups', 'awm-20261008-131415.db.gz');
    expect(t.out).toEqual([
      expect.stringMatching(/^Backup written: .*awm-20261008-131415\.db\.gz \(\d+(\.\d)? KB; 1 project, 2 tasks\)$/),
    ]);
    expect(readFileSync(out).subarray(0, 2).toString('hex')).toBe('1f8b');

    // ... and `awm import` restores that .db.gz.
    const target = join(dir, 'restored.db');
    const imp = io();
    expect(await runImportCommand({ file: out, dbPath: target, yes: true, restore: noServer }, imp.io)).toBe(0);
    expect(imp.out[0]).toMatch(/^Restored .*restored\.db from .*awm-20261008-131415\.db\.gz \(1 project, 2 tasks;/);
    expect(names(target)).toEqual(['A']);
    expect(readdirSync(dir).filter((f) => f.includes('.gunzip-'))).toEqual([]);
  });

  it('--out ending in .db writes a raw database, .gz a compressed one', async () => {
    seed(dbPath, 'A', 1);
    const raw = join(dir, 'raw.db');
    expect(await runBackupCommand({ dbPath, out: raw }, io().io)).toBe(0);
    expect(names(raw)).toEqual(['A']);
    const gz = join(dir, 'packed.db.gz');
    expect(await runBackupCommand({ dbPath, out: gz }, io().io)).toBe(0);
    expect(readFileSync(gz).subarray(0, 2).toString('hex')).toBe('1f8b');
  });

  it('exits 1 for a missing DB, :memory: and an existing --out without --force', async () => {
    const t = io();
    expect(await runBackupCommand({ dbPath }, t.io)).toBe(1);
    expect(t.err[0]).toMatch(/Database not found/);
    expect(existsSync(dbPath)).toBe(false); // never creates the source

    expect(await runBackupCommand({ dbPath: ':memory:' }, t.io)).toBe(1);
    expect(t.err[1]).toMatch(/in-memory/);

    seed(dbPath, 'A', 0);
    const out = join(dir, 'x.db');
    expect(await runBackupCommand({ dbPath, out }, t.io)).toBe(0);
    expect(await runBackupCommand({ dbPath, out }, t.io)).toBe(1);
    expect(t.err[2]).toMatch(/already exists/);
    expect(await runBackupCommand({ dbPath, out, force: true }, t.io)).toBe(0);
  });

  it('does not migrate the source database', async () => {
    const sqlite = new Database(dbPath);
    runMigrations(
      sqlite,
      (await import('../db/migrations.js')).MIGRATIONS.filter((m) => m.id < '0003'),
    );
    sqlite.close();
    expect(await runBackupCommand({ dbPath, out: join(dir, 'o.db') }, io().io)).toBe(0);
    const check = new Database(dbPath, { readonly: true });
    expect(check.prepare('SELECT COUNT(*) FROM _migrations').pluck().get()).toBe(3);
    check.close();
  });
});

describe('awm import', () => {
  async function makeBackup(name: string): Promise<string> {
    const src = join(dir, `${name}-src.db`);
    seed(src, name, 1);
    const file = join(dir, `${name}.bak.db`);
    expect(await runBackupCommand({ dbPath: src, out: file }, io().io)).toBe(0);
    return file;
  }

  it('requires --yes when stdin is not a terminal', async () => {
    seed(dbPath, 'Current', 0);
    const file = await makeBackup('B');
    const t = io({ isTTY: false });
    expect(await runImportCommand({ file, dbPath, restore: noServer }, t.io)).toBe(1);
    expect(t.err[0]).toMatch(/not a terminal, pass --yes/);
    expect(names(dbPath)).toEqual(['Current']);
  });

  it('asks y/N on a terminal: "n" cancels, "y" restores', async () => {
    seed(dbPath, 'Current', 0);
    const file = await makeBackup('B');
    const no = io({ isTTY: true, answer: 'n' });
    expect(await runImportCommand({ file, dbPath, restore: noServer }, no.io)).toBe(1);
    expect(no.prompt.mock.calls[0]![0]).toMatch(/replace .*awm\.db with .*B\.bak\.db \(1 project, 1 task\).*\[y\/N\]/);
    expect(no.err).toEqual(['Import cancelled; nothing was changed.']);
    expect(names(dbPath)).toEqual(['Current']);

    const yes = io({ isTTY: true, answer: 'Y' });
    expect(
      await runImportCommand({ file, dbPath, restore: { ...noServer, backupDir: join(dir, 'safety') } }, yes.io),
    ).toBe(0);
    expect(yes.out[0]).toMatch(
      /^Restored .*awm\.db from .*B\.bak\.db \(1 project, 1 task; migrated: none\)\. Safety copy: .*safety.*awm-pre-import-.*\.db\.gz\. Restart 'awm serve'/,
    );
    expect(names(dbPath)).toEqual(['B']);
    expect(readdirSync(join(dir, 'safety'))).toHaveLength(1);
  });

  it('--yes skips the prompt; a running server or a bad file exits 1 before anything changes', async () => {
    seed(dbPath, 'Current', 0);
    const file = await makeBackup('B');
    const running = io();
    expect(
      await runImportCommand({ file, dbPath, yes: true, port: 4321, restore: { probe: async () => true } }, running.io),
    ).toBe(1);
    expect(running.err[0]).toMatch(/server is running on port 4321/);

    const bad = io();
    expect(
      await runImportCommand({ file: join(dir, 'missing.db'), dbPath, yes: true, restore: noServer }, bad.io),
    ).toBe(1);
    expect(bad.err[0]).toMatch(/not found/);
    expect(names(dbPath)).toEqual(['Current']);

    const ok = io();
    expect(await runImportCommand({ file, dbPath, yes: true, restore: noServer }, ok.io)).toBe(0);
    expect(ok.prompt).not.toHaveBeenCalled();
    expect(names(dbPath)).toEqual(['B']);
  });
});

describe('formatBytes', () => {
  it('formats B / KB / MB', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(1.5 * 1024 * 1024)).toBe('1.5 MB');
  });
});

describe('runBackupPruneCommand', () => {
  const touch = (d: string, name: string, ageDays: number) => {
    mkdirSync(d, { recursive: true });
    const f = join(d, name);
    writeFileSync(f, 'x');
    const t = new Date(Date.now() - ageDays * 86_400_000);
    utimesSync(f, t, t);
  };

  it('applies AWM_BACKUP_KEEP / AWM_BACKUP_MAX_AGE_DAYS to the backup dir, keeps other files', () => {
    const bdir = join(dir, 'backups');
    touch(bdir, 'awm-deploy-20260101-000001.db', 3);
    touch(bdir, 'awm-deploy-20260101-000002.db.gz', 2);
    touch(bdir, 'awm-deploy-20260101-000003.db.gz', 1);
    touch(bdir, 'awm-pre-import-20260101-000000.db', 99);
    const t = io();
    const env = { AWM_BACKUP_KEEP: '2', AWM_BACKUP_MAX_AGE_DAYS: '0' };
    expect(runBackupPruneCommand({ dbPath, env }, t.io)).toBe(0);
    expect(readdirSync(bdir).sort()).toEqual([
      'awm-deploy-20260101-000002.db.gz',
      'awm-deploy-20260101-000003.db.gz',
      'awm-pre-import-20260101-000000.db',
    ]);
    expect(t.out[0]).toMatch(/^Pruned 1 backup in .*awm-deploy-20260101-000001\.db/);
  });

  it('uses --dir / AWM_BACKUP_DIR and reports nothing to prune for a missing directory', () => {
    const t = io();
    const other = join(dir, 'nope');
    expect(runBackupPruneCommand({ dbPath, dir: other, env: {} }, t.io)).toBe(0);
    expect(t.out[0]).toMatch(/^Nothing to prune in .*nope \(keep 14, max age 30 days\)\.$/);
  });
});
