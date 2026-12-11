import { readFileSync } from 'node:fs';
import type { Server as HttpServer, IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { AGENT_AUTH_MODES, type AgentAuthMode, WS_CLOSE_SERVICE_RESTART } from '@awm/shared';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { startArchiveSweeper } from './archive-sweeper.js';
import { type AuthConfig, resolveAuth, validateToken } from './auth/config.js';
import { type DeviceConfig, deviceConfigLogLines, loadDeviceConfig } from './auth/devices-config.js';
import {
  type BackupScheduleOptions,
  backupActivity,
  readBackupStatus,
  resolveBackupConfig,
  startBackupScheduler,
} from './backup-scheduler.js';
import { defaultDbPath, openDb } from './db/index.js';
import { unknownMigrations } from './db/migrate.js';
import { startEmbeddingsWorker } from './embeddings-worker.js';
import { createErrorCapture, installProcessHandlers } from './error-capture.js';
import { attachOutbox, eventRelayEnabled, startEventRelay } from './event-relay.js';
import { EventBus } from './events.js';
import { createGitHubClient } from './github/client.js';
import { loadProxyConfig, type ProxyConfig, proxyLogLines } from './http/client-ip.js';
import { importBodyMax, type LimitsConfig, limitsLogLine, loadLimits } from './http/limits.js';
import { processHolderId, startLeaderLease } from './leader.js';
import { createLifecycle } from './lifecycle.js';
import { logger } from './log.js';
import { parseMailConfig, redactedSummary } from './mail/config.js';
import { createMailDispatcher } from './mail/dispatcher.js';
import { createMailTransport, type MailTransport } from './mail/transport.js';
import { maintenanceIntervalMs, startMaintenance } from './maintenance-sweeper.js';
import { createMcpHandler } from './mcp/index.js';
import { messageRetentionDays, startMessageRetentionSweeper } from './message-retention-sweeper.js';
import { interfaceHosts, isLoopbackHost, isWildcardHost } from './net.js';
import { startNotificationSweeper } from './notification-sweeper.js';
import { createPushSender, type PushSender, pushChannelAdapter, webPushSend } from './push/sender.js';
import { defaultVapidFile, loadOrCreateVapid } from './push/vapid.js';
import {
  commitMetaJob,
  dueNotificationsJob,
  orphanResumeJob,
  prKeySyncJob,
  projectDigestJob,
  projectReviewJob,
  prStatusJob,
  recurringTasksJob,
  startScheduler,
  tipsJob,
} from './scheduler.js';
import { inboxBacklogMinutes } from './services/agents.js';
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
  /** Inbox backlog window in minutes for a new agent (default 60, env AWM_INBOX_BACKLOG_MINUTES); `0` = none. */
  inboxBacklogMinutes?: number;
  /**
   * Archive done tasks untouched for this many days (default DEFAULT_ARCHIVE_AFTER_DAYS, 14); `0` turns the
   * hourly archive sweep off (CONTRACT "Archiving").
   */
  archiveAfterDays?: number;
  /**
   * Delete agent broadcast messages older than this many days (default env `AWM_MESSAGE_RETENTION_DAYS`, else 14);
   * `0` turns the hourly sweep off. Human and direct messages are kept.
   */
  messageRetentionDays?: number;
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
   * Enable the GitHub routes on a non-loopback bind without authentication (default env `AWM_GITHUB_REMOTE=1`);
   * on loopback or with a token they are always enabled (CONTRACT "GitHub integration").
   */
  githubRemote?: boolean;
  /** API token (`--token`); else env `AWM_TOKEN`, else `$AWM_HOME/token` (CONTRACT "Authentication"). */
  token?: string;
  /** Turn token authentication off (`--no-auth`; env `AWM_AUTH=off`). */
  noAuth?: boolean;
  /** `$AWM_HOME` override for the token file (default env `AWM_HOME`, else `~/.awm`). */
  awmHome?: string;
  /**
   * Interval of the database maintenance pass (WAL checkpoint, conditional VACUUM, `PRAGMA optimize`) in ms;
   * default env `AWM_MAINTENANCE_HOURS` (24 h); `0` turns it off. The due time is stored in the DB, so restarts keep
   * the schedule (first pass one interval after the first start).
   */
  maintenanceEveryMs?: number;
  /**
   * Scheduled backups (CONTRACT "Scheduled backups"): overrides of env `AWM_BACKUP_CRON` (default `0 3 * * *`, `off`
   * disables), `AWM_BACKUP_TZ`, `AWM_BACKUP_KEEP` (14), `AWM_BACKUP_MAX_AGE_DAYS` (30), plus the `copy` / `onResult`
   * seams. `false` turns them off; an in-memory database never backs up.
   */
  backup?: BackupScheduleOptions | false;
  /**
   * Body size / per-IP rate limits for `/api` and `/mcp`; default from env `AWM_MAX_BODY_BYTES`, `AWM_RATE_LIMIT`,
   * `AWM_RATE_WINDOW_MS`, `AWM_RATE_LIMIT_LOOPBACK` (an invalid value rejects before the database is opened).
   */
  limits?: LimitsConfig;
  /** Trusted proxies and extra local peers; default from env `AWM_TRUST_PROXY`, `AWM_LOCAL_PEERS` (CONTRACT "Reverse proxy"). */
  proxy?: ProxyConfig;
  /**
   * Devices and forward-auth; default from env `AWM_DEVICE_PORTAL`, `AWM_DEVICE_DOMAINS`, `AWM_DEVICE_ADMIN_IPS`
   * (CONTRACT "Devices and forward-auth"; an invalid value rejects before the database is opened).
   */
  devices?: DeviceConfig;
  /**
   * Tick of the scheduler loop that creates recurring tasks (CONTRACT "Recurring tasks") in ms; default 60 s, `0` turns
   * it off. The first tick runs at start (catching up runs missed while the server was down).
   */
  schedulerIntervalMs?: number;
  /**
   * Graceful shutdown: time between entering draining (`/api/health` answers 503) and closing the listener, so a
   * proxy's health check notices; requests are served normally meanwhile. Default env `AWM_DRAIN_DELAY_MS`, else 0.
   */
  drainDelayMs?: number;
  /**
   * Graceful shutdown: how long in-flight requests may finish after the listener closed before the remaining
   * connections are cut. Default env `AWM_DRAIN_TIMEOUT_MS`, else 25 000 (CONTRACT "Graceful shutdown").
   */
  drainTimeoutMs?: number;
  /**
   * Web Push (CONTRACT "Web Push"): default on unless env `AWM_PUSH=off`. Off as well for an in-memory database without
   * `AWM_VAPID_PUBLIC_KEY` / `AWM_VAPID_PRIVATE_KEY` (no directory for `vapid.json`).
   */
  push?: boolean;
  /** VAPID key file (default env `AWM_VAPID_FILE`, else `vapid.json` next to the database). */
  vapidFile?: string;
  /**
   * Serve HTTPS with this certificate and key (PEM file paths; `--tls-cert` / `--tls-key`, env `AWM_TLS_CERT` /
   * `AWM_TLS_KEY`). Browsers allow service workers and Web Push only on HTTPS or localhost.
   */
  tls?: { certFile: string; keyFile: string };
  /** Serve the WebSocket live-update endpoint `GET /api/ws` (default on; env `AWM_WS=off` turns it off; CONTRACT "WebSocket"). */
  ws?: boolean;
  /**
   * SMTP transport for the email channel (tests inject a fake). Mail is on only when env `AWM_SMTP_URL` is set
   * (CONTRACT "Email"); the default transport is built from it.
   */
  mailTransport?: MailTransport;
  /** Bearer token that may scrape `GET /metrics` (default env `AWM_METRICS_TOKEN`; empty = unset; CONTRACT "Metrics endpoint"). */
  metricsToken?: string;
  /** Leader lease timing (default TTL 15 s, renew every 5 s; CONTRACT "Leader lease"); injectable for tests. */
  leaderLease?: { ttlMs?: number; renewMs?: number };
  /**
   * Verification of the acting agent's identity (CONTRACT "Agent credentials"); default env `AWM_AGENT_AUTH`, else
   * `warn` (an invalid value refuses to start).
   */
  agentAuth?: AgentAuthMode;
}

/** `AWM_AGENT_AUTH`: `off` | `warn` | `on` (any case); unset / empty = `warn`; anything else throws (the start fails). */
export function agentAuthModeFromEnv(value: string | undefined): AgentAuthMode {
  const v = value?.trim().toLowerCase();
  if (!v) return 'warn';
  if ((AGENT_AUTH_MODES as readonly string[]).includes(v)) return v as AgentAuthMode;
  throw new Error(`Invalid AWM_AGENT_AUTH=${JSON.stringify(value)}: use off, warn or on`);
}

/** The startup log line of the agent identity verification mode. */
export function agentAuthLogLine(mode: AgentAuthMode): string {
  if (mode === 'on')
    return 'agent auth: on (AWM_AGENT_AUTH): calls acting as an agent without its valid credential are rejected (403 / isError)';
  if (mode === 'warn')
    return 'agent auth: warn (AWM_AGENT_AUTH): agent credentials are verified; failures are logged and counted, not rejected';
  return 'WARNING agent auth: off (AWM_AGENT_AUTH=off): agent ids are taken on trust (credentials are still issued)';
}

export const DEFAULT_DRAIN_DELAY_MS = 0;
export const DEFAULT_DRAIN_TIMEOUT_MS = 25_000;

const log = logger('server');

/** A duration env var: a whole number of ms >= 0; unset / empty = `fallback`, invalid = `fallback` with a warning. */
export function msFromEnv(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const ms = Number(value);
  if (!Number.isInteger(ms) || ms < 0) {
    log.warn(`ignoring ${name}=${value} (not a whole number of ms >= 0); using ${fallback}`, { name, value, fallback });
    return fallback;
  }
  return ms;
}

export { isLoopbackHost } from './net.js';

/** Startup log lines about authentication (the token itself only when it was just generated). */
export function authLogLines(
  auth: AuthConfig,
  host: string,
  port: number,
  scheme: 'http' | 'https' = 'http',
  tty: boolean = process.stdout.isTTY === true,
): string[] {
  if (auth.source === 'disabled') {
    return isLoopbackHost(host)
      ? ['auth: off (--no-auth)']
      : [
          'WARNING auth: off (--no-auth / AWM_AUTH=off): anyone who can reach this port can read and change every task.',
        ];
  }
  if (auth.token === null) return ['auth: off (loopback only)'];
  const who = auth.requireLoopback ? 'every client (AWM_TOKEN_LOOPBACK=1)' : 'non-loopback clients';
  const lines = [
    `auth: token required for ${who} (source: ${auth.source}${auth.filePath ? `, ${auth.filePath}` : ''})`,
  ];
  if (isLoopbackHost(host) && !auth.requireLoopback)
    lines.push('auth: bound to loopback, so the token is not checked (set AWM_TOKEN_LOOPBACK=1 to require it)');
  if (auth.source === 'generated') {
    const lan = isWildcardHost(host) ? interfaceHosts(networkInterfaces()) : [];
    const lanHost = isWildcardHost(host)
      ? (lan.find((h) => !h.startsWith('[')) ?? lan[0] ?? 'localhost')
      : isLoopbackHost(host)
        ? 'localhost'
        : host.includes(':') && !host.startsWith('[')
          ? `[${host}]`
          : host;
    lines.push(`auth: generated a new token and saved it to ${auth.filePath}`);
    // The link carries the token: keep it out of container logs, which are not private.
    lines.push(
      tty
        ? `auth: UI: ${scheme}://${lanHost}:${port}/#token=${auth.token}`
        : `auth: login link not logged (no terminal); read the token from ${auth.filePath}`,
    );
  }
  return lines;
}

/** `AWM_PUBLIC_URL` / `publicUrl` when it is an http(s) URL, else undefined (with a warning). */
function publicUrlFrom(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const u = new URL(value.trim());
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString().replace(/\/+$/, '');
  } catch {
    // fall through
  }
  log.warn('ignoring AWM_PUBLIC_URL / publicUrl (not an http(s) URL)', { value });
  return undefined;
}

/** `AWM_ALLOWED_HOSTS`: comma-separated host names (lower-cased, no port, no scheme); invalid entries are dropped with a warning. */
export function allowedHostsFromEnv(value: string | undefined): string[] {
  const hosts: string[] = [];
  for (const raw of (value ?? '').split(',')) {
    const h = raw.trim().toLowerCase();
    if (!h) continue;
    if (/^[a-z0-9.-]+$/.test(h) && !h.startsWith('.') && !h.endsWith('.')) hosts.push(h);
    else log.warn('ignoring AWM_ALLOWED_HOSTS entry (a host name without scheme or port)', { entry: raw.trim() });
  }
  return hosts;
}

/** `AWM_TLS_CERT` + `AWM_TLS_KEY` (both or neither; one alone is an error). */
export function tlsFromEnv(env: Record<string, string | undefined>): { certFile: string; keyFile: string } | undefined {
  const certFile = env.AWM_TLS_CERT?.trim();
  const keyFile = env.AWM_TLS_KEY?.trim();
  if (!certFile && !keyFile) return undefined;
  if (!certFile || !keyFile) throw new Error('Set both AWM_TLS_CERT and AWM_TLS_KEY (or neither)');
  return { certFile, keyFile };
}

/** Hourly delete of device callback codes older than a day (leader only; nothing depends on it). */
const DEVICE_CODE_SWEEP_MS = 60 * 60 * 1000;

function startDeviceCodeSweeper(devices: { sweepCodes(): number }): { stop(): void } {
  const timer = setInterval(() => {
    try {
      devices.sweepCodes();
    } catch (err) {
      log.error('device code sweep failed', { sweeper: 'device-codes', err });
    }
  }, DEVICE_CODE_SWEEP_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

export interface RunningServer {
  port: number;
  url: string;
  /** Where the API token came from (`none` / `disabled` = no authentication). */
  authSource: AuthConfig['source'];
  close(): Promise<void>;
}

export async function startServer(opts: StartServerOptions = {}): Promise<RunningServer> {
  // An invalid AWM_AGENT_AUTH stops the start before the database is opened.
  const agentAuthMode = opts.agentAuth ?? agentAuthModeFromEnv(process.env.AWM_AGENT_AUTH);
  const limits = opts.limits ?? loadLimits(process.env);
  // An invalid AWM_TRUST_PROXY / AWM_LOCAL_PEERS entry stops the start here.
  const proxy = opts.proxy ?? loadProxyConfig(process.env);
  // An invalid AWM_DEVICE_PORTAL / AWM_DEVICE_DOMAINS / AWM_DEVICE_ADMIN_IPS stops the start here too.
  const deviceConfig = opts.devices ?? loadDeviceConfig(process.env);
  // An invalid AWM_SMTP_URL / AWM_MAIL_FROM stops the start before the database is opened (the error never echoes the URL).
  const mailConfig = parseMailConfig(process.env);
  const drainDelayMs =
    opts.drainDelayMs ?? msFromEnv('AWM_DRAIN_DELAY_MS', process.env.AWM_DRAIN_DELAY_MS, DEFAULT_DRAIN_DELAY_MS);
  const drainTimeoutMs =
    opts.drainTimeoutMs ??
    msFromEnv('AWM_DRAIN_TIMEOUT_MS', process.env.AWM_DRAIN_TIMEOUT_MS, DEFAULT_DRAIN_TIMEOUT_MS);
  const dbPath = opts.dbPath ?? defaultDbPath();
  const host = opts.hostname ?? '127.0.0.1';
  const { sqlite, db } = openDb(dbPath);
  const unknown = unknownMigrations(sqlite);
  if (unknown.length > 0) {
    // Rollback to an older image: the newer release's migrations stay applied (CONTRACT "Migrations: expand/contract").
    log.warn(`the database has migrations this server version does not know: ${unknown.join(', ')}; running anyway`, {
      migrations: unknown,
    });
  }
  const backupCfg = resolveBackupConfig(dbPath, opts.backup);
  const bus = new EventBus();
  // Origin of this process's outbox rows; the relay poller (next step) skips rows with this origin.
  const eventOrigin = processHolderId();
  if (eventRelayEnabled()) attachOutbox(bus, sqlite, eventOrigin);
  const lifecycle = createLifecycle();
  const requestedPort = opts.port ?? 4000;
  // Both objects are read on every use; selfPort / publicUrl are completed once the server listens.
  const policy: WebhookPolicy = {
    allowPrivate: opts.webhookAllowPrivate ?? process.env.AWM_WEBHOOK_ALLOW_PRIVATE === '1',
    selfPort: requestedPort || null,
  };
  const configuredPublicUrl = publicUrlFrom(opts.publicUrl ?? process.env.AWM_PUBLIC_URL);
  const webhookConfig: WebhooksConfig = {
    allowPrivate: policy.allowPrivate,
    selfPort: policy.selfPort,
    publicUrl: configuredPublicUrl ?? null,
  };
  const auth = resolveAuth({
    hostname: host,
    ...(opts.token === undefined ? {} : { token: opts.token }),
    ...(opts.noAuth ? { noAuth: true } : {}),
    ...(opts.awmHome === undefined ? {} : { home: opts.awmHome }),
  });
  // Every request that reaches the GitHub routes is from a loopback peer or authenticated once a token is set.
  const githubEnabled =
    isLoopbackHost(host) || auth.token !== null || (opts.githubRemote ?? process.env.AWM_GITHUB_REMOTE === '1');
  const services = createServices(db, bus, {
    ...(opts.staleAfterMs === undefined ? {} : { staleAfterMs: opts.staleAfterMs }),
    ...(opts.archiveAfterDays === undefined ? {} : { archiveAfterDays: opts.archiveAfterDays }),
    inboxBacklogMinutes: opts.inboxBacklogMinutes ?? inboxBacklogMinutes(process.env.AWM_INBOX_BACKLOG_MINUTES),
    webhooks: webhookConfig,
    github: createGitHubClient({ enabled: githubEnabled }),
    // SMTP on: the router's `email` channel adapter is registered and the digest mails opted-in users (CONTRACT "Email").
    mail: { enabled: mailConfig !== null },
    // Invite mails link to the board's public URL (set once the server listens).
    invites: { publicUrl: () => webhookConfig.publicUrl },
    // A pulled export is bounded like an uploaded one (CONTRACT "Export and import" -> "Remote import").
    remoteImport: { maxBytes: importBodyMax(limits) },
    agentAuth: { mode: agentAuthMode },
  });
  // The server token becomes the bootstrap admin (CONTRACT "Users"); idempotent, so both blue/green colours run it.
  if (auth.token !== null) services.users.ensureBootstrap(auth.token);
  const mcp = createMcpHandler(services, { shutdown: lifecycle.shutdown });
  const pushOn =
    (opts.push ?? process.env.AWM_PUSH !== 'off') &&
    (dbPath !== ':memory:' || !!(process.env.AWM_VAPID_PUBLIC_KEY && process.env.AWM_VAPID_PRIVATE_KEY));
  let pushSender: PushSender | undefined;
  let pushPublicKey: string | undefined;
  if (pushOn) {
    try {
      const vapid = loadOrCreateVapid(opts.vapidFile ?? (process.env.AWM_VAPID_FILE || defaultVapidFile(dbPath)));
      pushPublicKey = vapid.publicKey;
      pushSender = createPushSender(services.push, bus, {
        send: webPushSend(vapid),
        projectName: (id) => services.projects.get(id)?.name,
        canReceive: (target, projectId) => services.access.userCanSee(target.userId, projectId),
      });
      // Signed-in users' subscriptions get what the notification router sends them (CONTRACT "Web Push").
      services.notifications.registerChannel(pushChannelAdapter(pushSender, services.notifications.afterCommit));
      // A new device request notifies the admins (CONTRACT "Devices and forward-auth"); runs after the commit.
      const sender = pushSender;
      services.devices.onRequest((device) =>
        sender.sendTo(() => services.push.adminTargets(), {
          kind: 'device',
          title: 'New device request',
          body: device.name,
          tag: `awm-device-${device.id}`,
          url: '/devices',
        }),
      );
    } catch (err) {
      log.error('Web Push is off: could not load or create the VAPID keys', { err });
    }
  }
  const dispatcher = opts.webhooks === false ? undefined : createWebhookDispatcher(services.webhooks, bus, { policy });
  // Email (CONTRACT "Email"): the outbox dispatcher runs only with SMTP configured, in every instance (rows are leased).
  const mailTransport = mailConfig ? (opts.mailTransport ?? createMailTransport(mailConfig)) : undefined;
  const mailDispatcher =
    mailConfig && mailTransport
      ? createMailDispatcher(services.mail, {
          transport: mailTransport,
          publicUrl: () => webhookConfig.publicUrl ?? configuredPublicUrl ?? `http://localhost:${requestedPort}`,
        })
      : undefined;
  const metricsToken = (opts.metricsToken ?? process.env.AWM_METRICS_TOKEN ?? '').trim();
  if (metricsToken) validateToken(metricsToken, 'AWM_METRICS_TOKEN');
  const errors = createErrorCapture();
  // Log + count unhandled rejections / exceptions without exiting, so the blue/green drain keeps running.
  const uninstallErrorHandlers = installProcessHandlers(errors);
  const app = createApp({
    errors,
    sqlite,
    startedAt: new Date(),
    services,
    bus,
    mcp,
    port: requestedPort,
    dbPath,
    metricsToken: metricsToken || null,
    hostname: host,
    wsEnabled: opts.ws ?? process.env.AWM_WS?.trim().toLowerCase() !== 'off',
    allowedHosts: allowedHostsFromEnv(process.env.AWM_ALLOWED_HOSTS),
    auth,
    limits,
    proxy,
    devices: deviceConfig,
    lifecycle,
    backupStatus: () => readBackupStatus(sqlite, dbPath, backupCfg),
    ...(opts.staticDir ? { staticDir: opts.staticDir } : {}),
    ...(dispatcher ? { dispatcher } : {}),
    ...(mailConfig && mailDispatcher ? { mail: { config: mailConfig, dispatcher: mailDispatcher } } : {}),
    ...(pushSender && pushPublicKey ? { push: { publicKey: pushPublicKey, sender: pushSender } } : {}),
  });

  const tlsFiles = opts.tls ?? tlsFromEnv(process.env);
  let tls: { cert: Buffer; key: Buffer } | undefined;
  try {
    tls = tlsFiles ? { cert: readFileSync(tlsFiles.certFile), key: readFileSync(tlsFiles.keyFile) } : undefined;
  } catch (err) {
    await mcp.close().catch(() => {});
    sqlite.close();
    throw err;
  }

  let server: ReturnType<typeof serve>;
  try {
    server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
      const s = serve(
        {
          fetch: app.fetch,
          port: opts.port ?? 4000,
          hostname: host,
          ...(tls ? { createServer: createHttpsServer, serverOptions: tls } : {}),
        },
        () => resolve(s),
      );
      s.once('error', reject);
    });
  } catch (err) {
    await mcp.close().catch(() => {});
    sqlite.close();
    throw err;
  }

  const httpServer = server as HttpServer;
  // WebSocket upgrades (`GET /api/ws`) go through the same Hono app (guards and all).
  app.ws.inject(httpServer);
  // In-flight requests (an upgraded WebSocket is not one), for the drain. Prepended so it runs before the Hono
  // listener writes any header: while draining, responses carry `Connection: close`.
  let inFlight = 0;
  let onIdle: (() => void) | undefined;
  httpServer.prependListener('request', (_req: IncomingMessage, res: ServerResponse) => {
    inFlight++;
    if (lifecycle.isDraining()) res.shouldKeepAlive = false;
    res.once('close', () => {
      if (--inFlight === 0) onIdle?.();
    });
  });

  // Background loops run only in the instance holding the leader lease (CONTRACT "Leader lease"); the webhook
  // dispatcher runs everywhere (it leases each delivery).
  const maintenanceEveryMs = opts.maintenanceEveryMs ?? maintenanceIntervalMs(process.env.AWM_MAINTENANCE_HOURS);
  let loops: { stop(): void }[] = [];
  const startLoops = () => {
    loops = [
      startStaleSweeper(services.agents, {
        staleAfterMs: services.serverSettings.staleAfterMs,
        leases: services.leases,
        onSweep: (r) => app.metrics.recordSweep(r),
      }),
      startArchiveSweeper(services.tasks, {
        afterDays: services.serverSettings.archiveAfterDays,
        ...(opts.quiet ? { log: () => {} } : {}),
      }),
      startMessageRetentionSweeper(services.messages, {
        days: opts.messageRetentionDays ?? messageRetentionDays(process.env.AWM_MESSAGE_RETENTION_DAYS),
        ...(opts.quiet ? { log: () => {} } : {}),
      }),
      startNotificationSweeper(services.notifications),
      startDeviceCodeSweeper(services.devices),
      // Only the leader writes vectors (CONTRACT "Search"); embedQuery / status work in every process.
      startEmbeddingsWorker(services.embeddings, bus, opts.quiet ? { log: () => {}, warn: () => {} } : {}),
      startMaintenance(sqlite, {
        everyMs: maintenanceEveryMs,
        ...(opts.quiet
          ? { log: (message: string, r: { ok: boolean }) => (r.ok ? undefined : log.error(message)) }
          : {}),
      }),
      startBackupScheduler(sqlite, dbPath, backupCfg, {
        ...(opts.backup || {}),
        onResult: (result) => {
          try {
            const a = backupActivity(result);
            services.activity.recordInAllProjects(a.type, a.payload);
          } catch (err) {
            log.error('backup activity failed', { sweeper: 'backup', err });
          }
          (opts.backup || undefined)?.onResult?.(result);
        },
        ...(opts.quiet ? { quiet: true } : {}),
      }),
      startScheduler(
        [
          recurringTasksJob(services.schedules, opts.quiet ? { log: () => {} } : {}),
          projectDigestJob(services.digest, opts.quiet ? { log: () => {} } : {}),
          tipsJob(services.tips, {
            timezoneOf: (id) => services.digest.getSettings(id)?.timezone,
            ...(opts.quiet ? { log: () => {} } : {}),
          }),
          projectReviewJob(services.review, opts.quiet ? { log: () => {} } : {}),
          dueNotificationsJob(services.dueNotifications, opts.quiet ? { log: () => {} } : {}),
          prKeySyncJob(services.prKeySync, opts.quiet ? { log: () => {} } : {}),
          prStatusJob(services.prStatus, opts.quiet ? { log: () => {} } : {}),
          commitMetaJob(services.commitMeta, opts.quiet ? { log: () => {} } : {}),
          orphanResumeJob(services.autoResume, opts.quiet ? { log: () => {} } : {}),
        ],
        { ...(opts.schedulerIntervalMs === undefined ? {} : { intervalMs: opts.schedulerIntervalMs }) },
      ),
    ];
  };
  const stopLoops = () => {
    for (const loop of loops) loop.stop();
    loops = [];
  };
  const port = (server.address() as AddressInfo).port;
  const isLoopback = isLoopbackHost(host);
  const urlHost = isLoopback ? 'localhost' : host.includes(':') ? `[${host}]` : host;
  const url = `${tls ? 'https' : 'http'}://${urlHost}:${port}`;
  policy.selfPort = port;
  webhookConfig.selfPort = port;
  webhookConfig.publicUrl = configuredPublicUrl ?? url;
  // After selfPort / publicUrl are set: acquiring the lease starts the scheduler, which ticks immediately and a
  // catch-up digest due at boot stores its delivery envelope (with the "Open in AWM" url) at enqueue time.
  let started = false;
  const lease = startLeaderLease(sqlite, {
    ...(opts.leaderLease?.ttlMs === undefined ? {} : { ttlMs: opts.leaderLease.ttlMs }),
    ...(opts.leaderLease?.renewMs === undefined ? {} : { renewMs: opts.leaderLease.renewMs }),
    onAcquire() {
      if (started && !opts.quiet) log.info('leader lease acquired: running the background loops');
      startLoops();
    },
    onLose() {
      if (!lifecycle.isDraining() && !opts.quiet) log.info('leader lease lost: background loops stopped');
      stopLoops();
    },
  });
  started = true;
  app.metrics.setLeader(() => lease.isLeader());
  if (!lease.isLeader() && !opts.quiet)
    log.info('another instance holds the leader lease: background loops wait for it');
  // Cross-process live updates: rows other processes wrote to the outbox reach this hub; the leader prunes them.
  const eventRelay = eventRelayEnabled()
    ? startEventRelay(bus, sqlite, { origin: eventOrigin, isLeader: () => lease.isLeader() })
    : undefined;
  dispatcher?.start();
  pushSender?.start();
  mailDispatcher?.start();

  /** Resolves true once no request is in flight, false after `ms`. */
  const requestsFinished = (ms: number) =>
    new Promise<boolean>((resolve) => {
      if (inFlight === 0) return resolve(true);
      const timer = setTimeout(() => {
        onIdle = undefined;
        resolve(false);
      }, ms);
      onIdle = () => {
        clearTimeout(timer);
        onIdle = undefined;
        resolve(true);
      };
    });

  // Graceful shutdown (CONTRACT "Graceful shutdown"): drain -> wait -> stop accepting -> let in-flight requests finish.
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      lifecycle.startDraining();
      lease.release(); // stops the loops; the other instance takes them over on its next renew
      if (!opts.quiet) log.info('draining: /api/health answers 503; closing the listener', { drainDelayMs });
      if (drainDelayMs > 0) await new Promise((r) => setTimeout(r, drainDelayMs));
      const listenerClosed = new Promise<void>((resolve) => httpServer.close(() => resolve()));
      lifecycle.stop(); // ends wait_for_answer long polls
      // Upgraded sockets are not counted by inFlight nor closed by closeAllConnections: close them with 1012 so clients reconnect.
      const sockets = app.ws.hub.size;
      app.ws.hub.closeAll(WS_CLOSE_SERVICE_RESTART, 'server restarting');
      httpServer.closeIdleConnections();
      const pending = inFlight;
      const finished = await requestsFinished(drainTimeoutMs);
      const cut = inFlight;
      httpServer.closeAllConnections();
      await listenerClosed;
      app.ws.hub.dispose();
      await mcp.close().catch((err) => log.error('mcp close failed', { err }));
      await dispatcher?.stop().catch((err) => log.error('webhook dispatcher stop failed', { err }));
      await pushSender?.stop().catch((err) => log.error('push sender stop failed', { err }));
      await mailDispatcher?.stop().catch((err) => log.error('mail dispatcher stop failed', { err }));
      stopLoops();
      eventRelay?.stop();
      sqlite.close();
      uninstallErrorHandlers(); // last: errors during the drain are still caught
      if (!opts.quiet) {
        if (finished)
          log.info(`drained (${pending} in-flight request(s) finished, ${sockets} WebSocket(s) closed)`, {
            pending,
            sockets,
          });
        else
          log.warn(
            `drain timed out after ${drainTimeoutMs} ms: ${cut} request(s) cut, ${sockets} WebSocket(s) closed`,
            { drainTimeoutMs, cut, sockets },
          );
      }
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

  if (!opts.quiet) {
    log.info(`AWM listening on ${url}  (MCP: /mcp, UI: /, DB: ${dbPath})`, { url, db: dbPath });
    for (const line of authLogLines(auth, host, port, tls ? 'https' : 'http'))
      line.startsWith('WARNING') ? log.warn(line) : log.info(line);
    log.info(limitsLogLine(limits));
    const agentAuthLine = agentAuthLogLine(agentAuthMode);
    if (agentAuthLine.startsWith('WARNING')) log.warn(agentAuthLine);
    else log.info(agentAuthLine);
    const proxyLines = proxyLogLines(proxy);
    for (const line of proxyLines.lines) log.info(line);
    for (const line of proxyLines.warnings) log.warn(line);
    for (const line of deviceConfigLogLines(deviceConfig)) log.info(line);
    log.info(pushSender ? 'push: Web Push on (VAPID keys loaded)' : 'push: Web Push off');
    log.info(mailConfig ? `mail: SMTP on (${redactedSummary(mailConfig)}, from ${mailConfig.from})` : 'mail: off');
  }
  // Checks the SMTP connection and login in the background: a failure only warns (mail stays on, sends retry).
  if (mailTransport && mailConfig && !opts.quiet) {
    mailTransport
      .verify()
      .catch((err: unknown) => log.warn(`mail: SMTP check of ${redactedSummary(mailConfig)} failed`, { err }));
  }
  return { port, url, authSource: auth.source, close };
}
