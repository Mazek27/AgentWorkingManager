import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { DEFAULT_ARCHIVE_AFTER_DAYS } from '@awm/shared';
import { startArchiveSweeper } from './archive-sweeper.js';
import { createApp } from './app.js';
import { defaultDbPath, openDb } from './db/index.js';
import { EventBus } from './events.js';
import { createMcpHandler } from './mcp/index.js';
import { createServices } from './services/index.js';
import { startStaleSweeper } from './stale-sweeper.js';

export interface StartServerOptions {
  port?: number;
  /** Interface to bind (default 127.0.0.1, loopback only). */
  hostname?: string;
  dbPath?: string;
  staticDir?: string;
  /** Install SIGINT/SIGTERM handlers that shut down gracefully (default true). */
  handleSignals?: boolean;
  /** Suppress the startup log line. */
  quiet?: boolean;
  /**
   * Agent stale threshold in ms (default AGENT_STALE_AFTER_MS, 15 min); `0` turns staleness off.
   * Drives the 60 s stale sweep and the claim rule (CONTRACT "Agent staleness").
   */
  staleAfterMs?: number;
  /**
   * Archive done tasks untouched for this many days (default DEFAULT_ARCHIVE_AFTER_DAYS, 14); `0` turns the
   * hourly archive sweep off (CONTRACT "Archiving").
   */
  archiveAfterDays?: number;
}

export interface RunningServer {
  port: number;
  url: string;
  close(): Promise<void>;
}

export async function startServer(opts: StartServerOptions = {}): Promise<RunningServer> {
  const dbPath = opts.dbPath ?? defaultDbPath();
  const host = opts.hostname ?? '127.0.0.1';
  const { sqlite, db } = openDb(dbPath);
  const bus = new EventBus();
  const services = createServices(db, bus, opts.staleAfterMs === undefined ? {} : { staleAfterMs: opts.staleAfterMs });
  const mcp = createMcpHandler(services);
  const app = createApp({ services, bus, mcp, port: opts.port ?? 4000, hostname: host, ...(opts.staticDir ? { staticDir: opts.staticDir } : {}) });

  let server: ReturnType<typeof serve>;
  try {
    server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
      const s = serve({ fetch: app.fetch, port: opts.port ?? 4000, hostname: host }, () => resolve(s));
      s.once('error', reject);
    });
  } catch (err) {
    await mcp.close().catch(() => {});
    sqlite.close();
    throw err;
  }

  const sweeper = startStaleSweeper(services.agents, { staleAfterMs: services.agents.staleAfterMs });
  const archiver = startArchiveSweeper(services.tasks, {
    afterDays: opts.archiveAfterDays ?? DEFAULT_ARCHIVE_AFTER_DAYS,
    ...(opts.quiet ? { log: () => {} } : {}),
  });
  const port = (server.address() as AddressInfo).port;
  const isLoopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
  const urlHost = isLoopback ? 'localhost' : host.includes(':') ? `[${host}]` : host;
  const url = `http://${urlHost}:${port}`;

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Drop keep-alive / SSE connections so close() resolves promptly.
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      });
      await mcp.close().catch((err) => console.error('[awm] mcp close failed', err));
      sweeper.stop();
      archiver.stop();
      sqlite.close();
    })();
    return closing;
  };

  function onSignal() {
    void close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  }
  if (opts.handleSignals !== false) {
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }

  if (!opts.quiet) console.log(`AWM listening on ${url}  (MCP: /mcp, UI: /, DB: ${dbPath})`);
  return { port, url, close };
}
