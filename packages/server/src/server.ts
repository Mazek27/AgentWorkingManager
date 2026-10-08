import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { DEFAULT_ARCHIVE_AFTER_DAYS } from '@awm/shared';
import { startArchiveSweeper } from './archive-sweeper.js';
import { createApp } from './app.js';
import { createGitHubClient } from './github/client.js';
import { defaultDbPath, openDb } from './db/index.js';
import { EventBus } from './events.js';
import { createMcpHandler } from './mcp/index.js';
import { createServices, type WebhooksConfig } from './services/index.js';
import { startStaleSweeper } from './stale-sweeper.js';
import { createWebhookDispatcher } from './webhooks/dispatcher.js';
import type { WebhookPolicy } from './webhooks/ssrf.js';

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
  /**
   * Allow webhooks to loopback / private / CGNAT addresses (default env `AWM_WEBHOOK_ALLOW_PRIVATE=1`).
   * Link-local / metadata addresses and AWM's own port stay blocked (CONTRACT "Webhooks").
   */
  webhookAllowPrivate?: boolean;
  /** Base URL for links in webhook messages (default env `AWM_PUBLIC_URL`, else the server URL). */
  publicUrl?: string;
  /** Run the webhook dispatcher (default true). */
  webhooks?: boolean;
  /**
   * Enable the GitHub routes on a non-loopback bind (default env `AWM_GITHUB_REMOTE=1`); on loopback they are
   * always enabled (CONTRACT "GitHub integration").
   */
  githubRemote?: boolean;
}

/** Whether `host` is a loopback bind address. */
export const isLoopbackHost = (host: string) => ['127.0.0.1', '::1', 'localhost', '[::1]'].includes(host.toLowerCase());

/** `AWM_PUBLIC_URL` / `publicUrl` when it is an http(s) URL, else undefined (with a warning). */
function publicUrlFrom(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const u = new URL(value.trim());
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString().replace(/\/+$/, '');
  } catch {
    // fall through
  }
  console.warn(`[awm] ignoring AWM_PUBLIC_URL / publicUrl (not an http(s) URL): ${value}`);
  return undefined;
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
  const requestedPort = opts.port ?? 4000;
  // Both objects are read on every use; selfPort / publicUrl are completed once the server listens.
  const policy: WebhookPolicy = {
    allowPrivate: opts.webhookAllowPrivate ?? process.env.AWM_WEBHOOK_ALLOW_PRIVATE === '1',
    selfPort: requestedPort || null,
  };
  const configuredPublicUrl = publicUrlFrom(opts.publicUrl ?? process.env.AWM_PUBLIC_URL);
  const webhookConfig: WebhooksConfig = { allowPrivate: policy.allowPrivate, selfPort: policy.selfPort, publicUrl: configuredPublicUrl ?? null };
  const githubEnabled = isLoopbackHost(host) || (opts.githubRemote ?? process.env.AWM_GITHUB_REMOTE === '1');
  const services = createServices(db, bus, {
    ...(opts.staleAfterMs === undefined ? {} : { staleAfterMs: opts.staleAfterMs }),
    webhooks: webhookConfig,
    github: createGitHubClient({ enabled: githubEnabled }),
  });
  const mcp = createMcpHandler(services);
  const dispatcher = opts.webhooks === false ? undefined : createWebhookDispatcher(services.webhooks, bus, { policy });
  const app = createApp({
    services,
    bus,
    mcp,
    port: requestedPort,
    hostname: host,
    ...(opts.staticDir ? { staticDir: opts.staticDir } : {}),
    ...(dispatcher ? { dispatcher } : {}),
  });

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
  const isLoopback = isLoopbackHost(host);
  const urlHost = isLoopback ? 'localhost' : host.includes(':') ? `[${host}]` : host;
  const url = `http://${urlHost}:${port}`;
  policy.selfPort = port;
  webhookConfig.selfPort = port;
  webhookConfig.publicUrl = configuredPublicUrl ?? url;
  dispatcher?.start();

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
      await dispatcher?.stop().catch((err) => console.error('[awm] webhook dispatcher stop failed', err));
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
