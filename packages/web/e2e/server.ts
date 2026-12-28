import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPgDatabase, dropPgDatabase, pgUrl } from '../../parity/pg.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');
// The server under test: the release build of `awm` (AWM_E2E_BIN overrides it).
const BIN =
  process.env.AWM_E2E_BIN ?? join(REPO_ROOT, 'target/release', process.platform === 'win32' ? 'awm.exe' : 'awm');

export interface TestServer {
  baseURL: string;
  port: number;
  token: string;
  /** Temp AWM_HOME; survives stop() / restart(), removed by dispose(). */
  home: string;
  /** The server's own database on the throwaway PostgreSQL (AWM_TEST_DATABASE_URL); dropped by dispose(). */
  database: string;
  /** Kill the process and wait for it to exit. */
  stop(): Promise<void>;
  /** stop() then start again on the same port and the same home; resolves when /api/health answers. */
  restart(): Promise<void>;
  /** stop() and delete the temp dir. */
  dispose(): Promise<void>;
  /** fetch against the API with `Authorization: Bearer <token>`; `path` like `/api/projects`. */
  api<T = unknown>(path: string, init?: { method?: string; body?: unknown }): Promise<T>;
}

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => res(port));
    });
  });
}

async function waitHealthy(baseURL: string, proc: ChildProcess, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`awm server exited early (code ${proc.exitCode})`);
    try {
      const r = await fetch(`${baseURL}/api/health`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('awm server did not become healthy');
}

/** Starts the BUILT server (serves packages/web/dist) on a free loopback port with a token. AWM_TOKEN_LOOPBACK=1: otherwise loopback peers skip the token and no login form shows. */
export async function startServer(): Promise<TestServer> {
  const home = mkdtempSync(join(tmpdir(), 'awm-e2e-'));
  const port = await freePort();
  const token = randomBytes(16).toString('hex');
  const baseURL = `http://127.0.0.1:${port}`;
  const database = basename(home);
  createPgDatabase(database);
  let proc: ChildProcess | undefined;

  const start = async (): Promise<void> => {
    proc = spawn(BIN, ['serve', '--host', '127.0.0.1', '--port', String(port), '--token', token, '--no-push'], {
      env: {
        ...process.env,
        HOME: home,
        AWM_HOME: home,
        AWM_AUTH: '',
        AWM_TOKEN: '',
        AWM_TOKEN_LOOPBACK: '1',
        AWM_DATABASE_URL: pgUrl(database),
      },
      stdio: 'ignore',
    });
    await waitHealthy(baseURL, proc);
  };
  const stop = async (): Promise<void> => {
    const p = proc;
    proc = undefined;
    if (!p || p.exitCode !== null) return;
    await new Promise<void>((res) => {
      p.once('exit', () => res());
      p.kill('SIGTERM');
      setTimeout(() => p.kill('SIGKILL'), 5_000).unref();
    });
  };

  await start();
  return {
    baseURL,
    port,
    token,
    home,
    database,
    stop,
    restart: async () => {
      await stop();
      await start();
    },
    dispose: async () => {
      await stop();
      dropPgDatabase(database);
      rmSync(home, { recursive: true, force: true });
    },
    api: async <T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> => {
      const method = init.method ?? (init.body === undefined ? 'GET' : 'POST');
      const res = await fetch(`${baseURL}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
      return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
    },
  };
}

export interface SeededProject {
  id: string;
  name: string;
  key: string;
}

/** `POST /api/projects`. */
export async function createProject(server: TestServer, name = 'E2E Project'): Promise<SeededProject> {
  return server.api<SeededProject>('/api/projects', { body: { name } });
}

/** `POST /api/tasks` (status defaults to todo). Extra fields of CreateTaskInput via `extra`. */
export async function createTask(
  server: TestServer,
  projectId: string,
  title: string,
  extra: Record<string, unknown> = {},
): Promise<{ id: string; key: string; title: string; status: string }> {
  return server.api('/api/tasks', { body: { projectId, title, ...extra } });
}
