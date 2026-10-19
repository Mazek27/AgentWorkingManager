import { statSync } from 'node:fs';
import type { Context } from 'hono';
import { serverVersion } from '../util.js';
import { MetricsRegistry } from './registry.js';

export { METRICS_CONTENT_TYPE, MetricsRegistry } from './registry.js';
export type { Counter, Gauge, Histogram, Labels, Sample } from './registry.js';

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
  const http = registry.histogram('awm_http_request_duration_seconds', 'HTTP request duration in seconds.', HTTP_DURATION_BUCKETS);
  registry.gauge('awm_websocket_clients', 'Open WebSocket clients.', () => wsClients());
  registry.gauge('awm_sqlite_db_bytes', 'Size of the SQLite database file in bytes.', () => fileSize(dbPath));
  registry.gauge('awm_sqlite_wal_bytes', 'Size of the SQLite WAL file in bytes.', () => fileSize(dbPath ? `${dbPath}-wal` : undefined));
  registry.gauge('process_resident_memory_bytes', 'Resident memory size in bytes.', () => process.memoryUsage().rss);
  registry.gauge('nodejs_heap_used_bytes', 'V8 heap used in bytes.', () => process.memoryUsage().heapUsed);
  registry.gauge('nodejs_heap_total_bytes', 'V8 heap total in bytes.', () => process.memoryUsage().heapTotal);
  registry.gauge('nodejs_external_memory_bytes', 'External memory in bytes.', () => process.memoryUsage().external);
  registry.gauge('process_uptime_seconds', 'Process uptime in seconds.', () => process.uptime());
  registry.gauge('awm_build_info', 'Build information (value is always 1).', () => [{ value: 1, labels: { version: serverVersion() } }]);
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
  const reserved = p === '/api' || p.startsWith('/api/') || p === '/mcp' || p.startsWith('/mcp/') || p.startsWith('/.well-known');
  return !reserved && c.res.status < 400 ? 'static' : 'unmatched';
}
