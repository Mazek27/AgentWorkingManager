import { statSync } from 'node:fs';
import { AGENT_AUTH_OUTCOMES, type AgentAuthOutcome } from '@awm/shared';
import type { Context } from 'hono';
import type { Services } from '../services/index.js';
import type { SweepReport } from '../stale-sweeper.js';
import { serverVersion } from '../util.js';
import { MetricsRegistry } from './registry.js';

export type { Counter, Gauge, Histogram, Labels, Sample } from './registry.js';
export { METRICS_CONTENT_TYPE, MetricsRegistry } from './registry.js';

export const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export interface AppMetricsOptions {
  /** SQLite file path (`:memory:` / absent = size 0). */
  dbPath?: string;
  /** Open WebSocket clients (default 0). */
  wsClients?: () => number;
}

export interface AppMetrics {
  registry: MetricsRegistry;
  render(): string;
  /** Records one finished HTTP request; `route` is the low-cardinality pattern. */
  observeHttp(method: string, route: string, status: number, seconds: number): void;
  /** Late binding of the sources `createApp` owns (ws hub size, db path). */
  setWsClients(fn: () => number): void;
  setDbPath(path: string | undefined): void;
  /** Late binding of the services behind the outbox / embeddings gauges. */
  setServices(services: Pick<Services, 'mail' | 'webhooks' | 'embeddings'>): void;
  /** Late binding of the leader lease state (`awm_leader`). */
  setLeader(fn: () => boolean): void;
  /** Records one stale-sweeper tick (`startStaleSweeper`'s `onSweep`). */
  recordSweep(report: SweepReport): void;
  /** Records one verification of an acting agent (CONTRACT "Agent credentials"). */
  recordAgentAuth(outcome: AgentAuthOutcome): void;
  /** Counts one unhandled error (`awm_unhandled_errors_total{source}`). */
  recordUnhandledError(source: string): void;
  /** Whether this instance holds the leader lease (as set by `setLeader`; false when unset or throwing). */
  leader(): boolean;
}

const fileSize = (p: string | undefined): number => {
  if (!p || p === ':memory:') return 0;
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
};

export function createAppMetrics(opts: AppMetricsOptions = {}): AppMetrics {
  const registry = new MetricsRegistry();
  let wsClients = opts.wsClients ?? (() => 0);
  let dbPath = opts.dbPath;
  let services: Pick<Services, 'mail' | 'webhooks' | 'embeddings'> | undefined;
  let isLeader = () => false;
  const safe = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };
  const http = registry.histogram(
    'awm_http_request_duration_seconds',
    'HTTP request duration in seconds.',
    HTTP_DURATION_BUCKETS,
  );
  registry.gauge('awm_websocket_clients', 'Open WebSocket clients.', () => wsClients());
  registry.gauge('awm_sqlite_db_bytes', 'Size of the SQLite database file in bytes.', () => fileSize(dbPath));
  registry.gauge('awm_sqlite_wal_bytes', 'Size of the SQLite WAL file in bytes.', () =>
    fileSize(dbPath ? `${dbPath}-wal` : undefined),
  );
  registry.gauge('process_resident_memory_bytes', 'Resident memory size in bytes.', () => process.memoryUsage().rss);
  registry.gauge('nodejs_heap_used_bytes', 'V8 heap used in bytes.', () => process.memoryUsage().heapUsed);
  registry.gauge('nodejs_heap_total_bytes', 'V8 heap total in bytes.', () => process.memoryUsage().heapTotal);
  registry.gauge('nodejs_external_memory_bytes', 'External memory in bytes.', () => process.memoryUsage().external);
  registry.gauge('process_uptime_seconds', 'Process uptime in seconds.', () => process.uptime());
  registry.gauge('awm_build_info', 'Build information (value is always 1).', () => [
    { value: 1, labels: { version: serverVersion() } },
  ]);
  const none = { pending: 0, failed: 0 };
  const mailQ = () => safe(() => services?.mail.queueCounts() ?? none, none);
  const hookQ = () => safe(() => services?.webhooks.queueCounts() ?? none, none);
  registry.gauge('awm_mail_outbox_pending', 'Email deliveries waiting to be sent.', () => mailQ().pending);
  registry.gauge('awm_mail_outbox_failed', 'Email deliveries that failed for good.', () => mailQ().failed);
  registry.gauge(
    'awm_webhook_outbox_pending',
    'Webhook deliveries waiting or in flight (pending + sending).',
    () => hookQ().pending,
  );
  registry.gauge('awm_webhook_outbox_failed', 'Webhook deliveries that failed.', () => hookQ().failed);
  const emb = () => safe(() => services?.embeddings.status() ?? null, null);
  registry.gauge('awm_embeddings_enabled', 'Semantic search embeddings are enabled (0/1).', () =>
    emb()?.enabled ? 1 : 0,
  );
  registry.gauge('awm_embeddings_ready', 'The embeddings model answered and vectors are served (0/1).', () =>
    emb()?.ready ? 1 : 0,
  );
  registry.gauge('awm_embeddings_pending', 'Items still waiting for an embedding.', () => emb()?.pending ?? 0);
  registry.gauge('awm_embeddings_embedded', 'Items that have an embedding.', () => emb()?.embedded ?? 0);
  registry.gauge(
    'awm_leader',
    'This instance holds the leader lease (0/1); background loops run only on the leader.',
    () => (safe(isLeader, false) ? 1 : 0),
  );
  const sweeps = registry.counter('awm_stale_sweeps_total', 'Stale-sweeper ticks run by this instance.');
  const sweepErrors = registry.counter('awm_stale_sweep_errors_total', 'Stale-sweeper ticks in which a step threw.');
  const markedStale = registry.counter('awm_agents_marked_stale_total', 'Agents marked stale by the sweeper.');
  const orphaned = registry.counter('awm_tasks_orphaned_total', 'Open tasks orphaned by the stale sweep.');
  const removed = registry.counter('awm_agents_removed_total', 'Idle agents removed by the cleanup sweep.');
  for (const c of [sweeps, sweepErrors, markedStale, orphaned, removed]) c.inc(undefined, 0);
  const agentAuth = registry.counter(
    'awm_agent_auth_total',
    'Verifications of the acting agent by outcome (ok, missing, mismatch, legacy).',
  );
  for (const outcome of AGENT_AUTH_OUTCOMES) agentAuth.inc({ outcome }, 0);
  const unhandled = registry.counter(
    'awm_unhandled_errors_total',
    'Unhandled errors caught (route handler, unhandled rejection, uncaught exception).',
  );
  for (const source of ['http', 'unhandledRejection', 'uncaughtException']) unhandled.inc({ source }, 0);
  const lastSweep = registry.gauge(
    'awm_stale_sweep_last_run_timestamp_seconds',
    'Unix time of the last stale-sweeper tick (0 = none yet on this instance).',
  );
  lastSweep.set(0);
  return {
    registry,
    render: () => registry.render(),
    observeHttp: (method, route, status, seconds) => http.observe(seconds, { method, route, status: String(status) }),
    setWsClients: (fn) => {
      wsClients = fn;
    },
    setDbPath: (p) => {
      dbPath = p;
    },
    setServices: (s) => {
      services = s;
    },
    setLeader: (fn) => {
      isLeader = fn;
    },
    recordUnhandledError: (source) => unhandled.inc({ source }),
    leader: () => safe(isLeader, false),
    recordSweep: (r) => {
      sweeps.inc();
      if (r.failed) sweepErrors.inc();
      markedStale.inc(undefined, r.stale?.agentIds.length ?? 0);
      orphaned.inc(undefined, r.stale?.taskIds.length ?? 0);
      removed.inc(undefined, r.removed?.agentIds.length ?? 0);
      lastSweep.set(Date.now() / 1000);
    },
    recordAgentAuth: (outcome) => agentAuth.inc({ outcome }),
  };
}

/**
 * Low-cardinality route label of a finished request: the matched route pattern (`/api/tasks/:id`, `/mcp`),
 * `static` for UI files / SPA fallback (only wildcard middleware matched, a 2xx/3xx answer), else `unmatched`.
 */
export function routeLabel(c: Context): string {
  const concrete = c.req.matchedRoutes.filter((r) => !r.path.includes('*'));
  const last = concrete[concrete.length - 1];
  if (last) return last.path;
  const p = c.req.path;
  const reserved =
    p === '/api' || p.startsWith('/api/') || p === '/mcp' || p.startsWith('/mcp/') || p.startsWith('/.well-known');
  return !reserved && c.res.status < 400 ? 'static' : 'unmatched';
}
