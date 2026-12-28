import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { WebSocket } from 'ws';
import { createPgDatabase, dropPgDatabase, pgTool, pgUrl, trackInsertOrder } from './pg.js';

/**
 * The server under test: `AWM_PARITY_TARGET` = a command line (binary path plus optional leading args, split on
 * whitespace) that accepts `serve --host H --port P --token T --no-push` and takes its
 * database from AWM_DATABASE_URL. `scripts/parity.mjs` sets it (default: the release build of `awm`).
 */
export function targetCommand(): { cmd: string; args: string[]; label: string } {
  const raw = process.env.AWM_PARITY_TARGET?.trim();
  if (!raw) throw new Error('AWM_PARITY_TARGET is not set; run the suite through `pnpm parity`');
  const [cmd, ...args] = raw.split(/\s+/);
  return { cmd: cmd as string, args, label: raw };
}

export interface ApiResult {
  status: number;
  body: unknown;
  headers: Headers;
}

export interface Target {
  baseURL: string;
  token: string;
  /** Temp AWM_HOME. */
  home: string;
  /** Name of the target's own database on the throwaway PostgreSQL. */
  database: string;
  /** `Authorization: Bearer` request; never throws on a non-2xx status. A non-JSON body comes back as text. */
  rest(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<ApiResult>;
  /** One JSON-RPC call to `POST /mcp` (stateless endpoint). Returns the JSON-RPC message. */
  mcp(method: string, params?: unknown): Promise<{ result?: any; error?: any }>;
  /** `tools/call`: the tool result (`isError`, `content`, `structuredContent`). */
  tool(name: string, args?: Record<string, unknown>): Promise<any>;
  /** Open `/api/ws` with the `awm.v1` subprotocol. */
  ws(): Promise<WsClient>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
}

export interface WsClient {
  socket: WebSocket;
  /** Frames received so far (parsed JSON). */
  frames: any[];
  send(msg: unknown): void;
  /** Resolves with the first frame (already received or future) at or after `from` that matches. */
  waitFor(pred: (f: any) => boolean, timeoutMs?: number): Promise<any>;
  closed: Promise<{ code: number; reason: string }>;
  close(): void;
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

async function waitHealthy(baseURL: string, proc: ChildProcess, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`target exited early (code ${proc.exitCode})`);
    try {
      if ((await fetch(`${baseURL}/api/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('target did not become healthy');
}

/**
 * Spawns a throwaway server on a free loopback port with a temp database (empty, or restored from the `.dump` file
 * `seedDump`) and a token; `dispose()` kills it and drops the database. `sharedDb`: the database of another target
 * instead (two server processes on one database).
 */
export async function startTarget(
  extraEnv: Record<string, string> = {},
  seedDump?: string,
  sharedDb?: string,
): Promise<Target> {
  const home = mkdtempSync(join(tmpdir(), 'awm-parity-'));
  const port = await freePort();
  const token = randomBytes(16).toString('hex');
  const baseURL = `http://127.0.0.1:${port}`;
  const database = sharedDb ?? basename(home);
  const { cmd, args } = targetCommand();
  if (!sharedDb) {
    createPgDatabase(database);
    // The load test starts from a copy of a backup file (never the live database).
    if (seedDump) pgTool('pg_restore', database, ['--no-owner', '--no-acl', '--exit-on-error'], readFileSync(seedDump));
  }
  const proc = spawn(
    cmd,
    [...args, 'serve', '--host', '127.0.0.1', '--port', String(port), '--token', token, '--no-push'],
    {
      env: {
        ...process.env,
        HOME: home,
        AWM_HOME: home,
        AWM_AUTH: '',
        AWM_TOKEN: '',
        // Loopback peers would skip the token otherwise.
        AWM_TOKEN_LOOPBACK: '1',
        AWM_AGENT_AUTH: 'off',
        AWM_RATE_LIMIT: '0',
        // Always set: never the caller's own database.
        AWM_DATABASE_URL: pgUrl(database),
        ...extraEnv,
      },
      stdio: 'ignore',
    },
  );
  try {
    await waitHealthy(baseURL, proc);
    if (!sharedDb) trackInsertOrder(database);
  } catch (e) {
    proc.kill('SIGKILL');
    if (!sharedDb) dropPgDatabase(database);
    rmSync(home, { recursive: true, force: true });
    throw e;
  }

  const rest: Target['rest'] = async (method, path, body, headers = {}) => {
    const res = await fetch(`${baseURL}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: unknown = text;
    if (text === '') parsed = null;
    else if ((res.headers.get('content-type') ?? '').includes('json')) parsed = JSON.parse(text);
    return { status: res.status, body: parsed, headers: res.headers };
  };

  let rpcId = 0;
  const mcp: Target['mcp'] = async (method, params) => {
    const res = await fetch(`${baseURL}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, ...(params === undefined ? {} : { params }) }),
    });
    return (await res.json()) as { result?: any; error?: any };
  };

  const sockets = new Set<WebSocket>();
  const ws: Target['ws'] = () =>
    new Promise((resolveWs, reject) => {
      const socket = new WebSocket(`${baseURL.replace('http', 'ws')}/api/ws`, 'awm.v1', {
        headers: { authorization: `Bearer ${token}` },
      });
      sockets.add(socket);
      const frames: any[] = [];
      const waiters: Array<() => void> = [];
      socket.on('message', (d) => {
        frames.push(JSON.parse(d.toString()));
        for (const w of waiters.splice(0)) w();
      });
      const closed = new Promise<{ code: number; reason: string }>((r) =>
        socket.on('close', (code, reason) => {
          r({ code, reason: reason.toString() });
          for (const w of waiters.splice(0)) w();
        }),
      );
      const client: WsClient = {
        socket,
        frames,
        send: (m) => socket.send(JSON.stringify(m)),
        close: () => socket.close(),
        closed,
        async waitFor(pred, timeoutMs = 10_000) {
          const deadline = Date.now() + timeoutMs;
          for (;;) {
            const hit = frames.find(pred);
            if (hit) return hit;
            if (Date.now() > deadline) throw new Error('timed out waiting for a WebSocket frame');
            await new Promise<void>((r) => {
              waiters.push(r);
              setTimeout(r, 200);
            });
          }
        },
      };
      socket.once('open', () => resolveWs(client));
      socket.once('error', reject);
    });

  const stop = async (): Promise<void> => {
    for (const s of sockets) s.terminate();
    if (proc.exitCode !== null) return;
    await new Promise<void>((res) => {
      proc.once('exit', () => res());
      proc.kill('SIGTERM');
      setTimeout(() => proc.kill('SIGKILL'), 5_000).unref();
    });
  };

  return {
    baseURL,
    token,
    home,
    database,
    rest,
    mcp,
    async tool(name, args = {}) {
      const r = await mcp('tools/call', { name, arguments: args });
      if (r.error) return { rpcError: r.error };
      return r.result;
    },
    ws,
    stop,
    async dispose() {
      await stop();
      if (!sharedDb) dropPgDatabase(database);
      rmSync(home, { recursive: true, force: true });
    },
  };
}
