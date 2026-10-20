import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { startServer } from './server.js';

/** A free port: the Host allowlist needs the requested port (0 is not matched). */
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

const base = (dir: string, port: number) => ({
  port,
  dbPath: join(dir, 'awm.db'),
  awmHome: dir,
  quiet: true,
  handleSignals: false,
  webhooks: false,
  noAuth: true,
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('startServer runs the scheduler', () => {
  it('ticks at start and per interval while running, not with interval 0, and stops on close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'awm-scheduler-boot-'));
    const port = await freePort();
    const dbPath = join(dir, 'awm.db');
    /** Makes the schedule due again (as if the server had been down). */
    const makeDue = () => {
      const raw = new Database(dbPath);
      raw.prepare('UPDATE schedules SET next_run_at = ?').run('2000-01-01T00:00:00.000Z');
      raw.close();
    };
    /** Tasks the schedule created. */
    const scheduledTasks = () => {
      const raw = new Database(dbPath, { readonly: true });
      const n = raw.prepare("SELECT count(*) FROM tasks WHERE title LIKE 'Nightly %'").pluck().get() as number;
      raw.close();
      return n;
    };
    try {
      // Interval 0: no scheduler at all, a due schedule stays due.
      const off = await startServer({ ...base(dir, port), schedulerIntervalMs: 0 });
      try {
        const send = async (path: string, body: unknown) =>
          (await (
            await fetch(`${off.url}${path}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            })
          ).json()) as { id: string };
        const project = await send('/api/projects', { name: 'Scheduler boot' });
        await send(`/api/projects/${project.id}/schedules`, { name: 'n', cron: '0 3 * * *', title: 'Nightly' });
        makeDue();
        await sleep(50);
        expect(scheduledTasks()).toBe(0);
      } finally {
        await off.close();
      }

      // A short interval: the first tick runs during startServer (catch-up), later ticks run the next due run.
      const on = await startServer({ ...base(dir, port), schedulerIntervalMs: 40 });
      try {
        expect(scheduledTasks()).toBe(1);
        makeDue();
        for (let i = 0; i < 250 && scheduledTasks() < 2; i++) await sleep(20);
        expect(scheduledTasks()).toBe(2);
      } finally {
        await on.close();
      }

      // Closed: the loop is stopped, a due schedule is no longer run.
      makeDue();
      await sleep(200);
      expect(scheduledTasks()).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
