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

describe('startServer digest catch-up at boot', () => {
  it('enqueues the catch-up digest with the server url as fallback (scheduler starts after publicUrl is set)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'awm-digest-boot-'));
    const port = await freePort();
    try {
      const first = await startServer({ ...base(dir, port), schedulerIntervalMs: 0 });
      const send = async (path: string, method: string, body: unknown) =>
        (await (
          await fetch(`${first.url}${path}`, {
            method,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
        ).json()) as { id: string };
      const project = await send('/api/projects', 'POST', { name: 'Boot digest' });
      const hook = await send(`/api/projects/${project.id}/webhooks`, 'POST', {
        name: 'chat',
        url: 'https://hooks.example.com/services/T0/B0/abcdefgh',
        events: ['task.status_changed'],
        format: 'slack',
      });
      await send(`/api/projects/${project.id}/digest-settings`, 'PUT', { cron: '0 9 * * 1', webhookId: hook.id });
      await first.close();

      // The run was due while the server was down.
      const raw = new Database(join(dir, 'awm.db'));
      raw
        .prepare('UPDATE project_digests SET next_run_at = ?, last_run_at = ?')
        .run('2000-01-02T00:00:00.000Z', '2000-01-01T00:00:00.000Z');
      raw.close();

      const second = await startServer({ ...base(dir, port), schedulerIntervalMs: 60_000 });
      try {
        const check = new Database(join(dir, 'awm.db'), { readonly: true });
        const rows = check
          .prepare("SELECT envelope FROM webhook_deliveries WHERE event = 'project.digest'")
          .all() as Array<{ envelope: string }>;
        check.close();
        expect(rows).toHaveLength(1);
        expect(JSON.parse(rows[0]!.envelope).url).toMatch(new RegExp(`^http://localhost:${port}/projects/`));
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
