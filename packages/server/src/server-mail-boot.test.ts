import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetLogger } from './log.js';
import { captureLogs } from './testing/log-capture.js';

afterEach(() => resetLogger());

import type { Meta } from '@awm/shared';
import type { MailMessage } from './mail/transport.js';
import { startServer } from './server.js';

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A free port: the Host allowlist needs the requested port (0 is not matched). */
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

const base = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'awm-mail-boot-'));
  dirs.push(dir);
  return {
    port: await freePort(),
    dbPath: join(dir, 'awm.db'),
    awmHome: dir,
    handleSignals: false,
    webhooks: false,
    noAuth: true,
    push: false,
    schedulerIntervalMs: 0,
  };
};

const post = (url: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' } });

describe('startServer email', () => {
  it('SMTP unset: starts, logs "mail: off", features.email false, test mail 503', async () => {
    vi.stubEnv('AWM_SMTP_URL', '');
    const logs = captureLogs();
    const server = await startServer(await base());
    try {
      expect(logs.msgs()).toContain('mail: off');
      const meta = (await (await fetch(`${server.url}/api/meta`)).json()) as Meta;
      expect(meta.features?.email).toBe(false);
      expect((await post(`${server.url}/api/me/email/test`)).status).toBe(503);
    } finally {
      await server.close();
    }
  });

  it('SMTP set: boot line without the password, features.email true, the injected transport is verified', async () => {
    vi.stubEnv('AWM_SMTP_URL', 'smtp://user:s3cret@smtp.example.com:2525');
    vi.stubEnv('AWM_MAIL_FROM', 'Board <board@example.com>');
    const logs = captureLogs();
    const sent: MailMessage[] = [];
    let verified = false;
    const server = await startServer({
      ...(await base()),
      mailTransport: {
        async send(msg) {
          sent.push(msg);
          return { messageId: '<boot@test>' };
        },
        async verify() {
          verified = true;
        },
      },
    });
    try {
      const lines = logs.msgs();
      expect(lines).toContain('mail: SMTP on (smtp.example.com:2525, from Board <board@example.com>)');
      expect(lines.join('\n')).not.toContain('s3cret');
      expect(verified).toBe(true);
      const meta = (await (await fetch(`${server.url}/api/meta`)).json()) as Meta;
      expect(meta.features?.email).toBe(true);
      // Anonymous (loopback owner): mail is on, but a test mail needs a signed-in user.
      expect((await post(`${server.url}/api/me/email/test`)).status).toBe(409);
      expect(sent).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('an invalid AWM_SMTP_URL stops the start with a message naming the variable, not the password', async () => {
    vi.stubEnv('AWM_SMTP_URL', 'http://user:s3cret@smtp.example.com');
    const err = await startServer({ ...(await base()), quiet: true }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/AWM_SMTP_URL/);
    expect(err?.message).not.toContain('s3cret');
  });
});
