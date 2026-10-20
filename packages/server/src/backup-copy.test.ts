import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBackupCopy, shellQuote } from './backup-copy.js';
import { applyRetention, backupSummary } from './backup-scheduler.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'awm-backup-copy-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sh = process.platform === 'win32' ? it.skip : it;
const mk = (name: string) => {
  const f = join(dir, name);
  writeFileSync(f, 'data');
  return f;
};

describe('createBackupCopy', () => {
  it('is undefined when unset or empty', () => {
    expect(createBackupCopy({})).toBeUndefined();
    expect(createBackupCopy({ AWM_BACKUP_COPY: '  ' })).toBeUndefined();
  });

  it('directory target: copies atomically and applies retention there', async () => {
    const target = join(dir, 'nas', 'awm');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'awm-20200101-000000.db'), 'old');
    writeFileSync(join(target, 'awm-20200102-000000.db'), 'old');
    const file = mk('awm-20260101-000000.db');
    const copy = createBackupCopy(
      { AWM_BACKUP_COPY: target },
      { prune: (d) => applyRetention(d, { keep: 2, maxAgeDays: 0 }) },
    )!;
    const res = await copy(file);
    expect(res).toEqual({ ok: true, target });
    expect(readFileSync(join(target, 'awm-20260101-000000.db'), 'utf8')).toBe('data');
    expect(readdirSync(target).sort()).toEqual(['awm-20200102-000000.db', 'awm-20260101-000000.db']);
  });

  it('directory target: a failure returns ok false instead of throwing', async () => {
    const blocker = mk('blocker');
    const res = await createBackupCopy({ AWM_BACKUP_COPY: join(blocker, 'sub') })!(mk('awm-20260101-000000.db'));
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
  });

  sh('command: success with {file} substituted (path with a space) and env set', async () => {
    const out = join(dir, 'out dir');
    mkdirSync(out);
    const file = join(dir, 'my backup.db');
    writeFileSync(file, 'data');
    const res = await createBackupCopy({ AWM_BACKUP_COPY: `cp {file} ${shellQuote(out)}/` })!(file);
    expect(res.ok).toBe(true);
    expect(res.target).toContain('cp {file}');
    expect(existsSync(join(out, 'my backup.db'))).toBe(true);
    const res2 = await createBackupCopy({
      AWM_BACKUP_COPY: `cp "$AWM_BACKUP_FILE" ${shellQuote(out)}/second.db && test -d "$AWM_BACKUP_DIR"`,
    })!(file);
    expect(res2.ok).toBe(true);
    expect(existsSync(join(out, 'second.db'))).toBe(true);
  });

  sh('command: non-zero exit reports the output', async () => {
    const res = await createBackupCopy({ AWM_BACKUP_COPY: 'echo no route to host >&2; exit 3' })!(mk('a.db'));
    expect(res.ok).toBe(false);
    expect(res.error).toContain('code 3');
    expect(res.error).toContain('no route to host');
  });

  sh('command: timeout kills the command', async () => {
    const started = Date.now();
    const res = await createBackupCopy({ AWM_BACKUP_COPY: 'sleep 30', AWM_BACKUP_COPY_TIMEOUT_SEC: '0.2' })!(
      mk('a.db'),
    );
    expect(res.ok).toBe(false);
    expect(res.error).toContain('timed out');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('summary mentions the target', () => {
    const base = { lastRunAt: 'x', ok: true, file: 'a.db', bytes: 1, durationMs: 1, pruned: [] };
    expect(backupSummary({ ...base, copy: { ok: true, target: '/mnt/nas' } })).toContain('; copied to /mnt/nas');
  });
});
