import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BackupStatus } from '@awm/shared';
import { DEVICE_RATE_LIMIT, DEVICE_RATE_WINDOW_MS } from '@awm/shared';
import { serveStatic } from '@hono/node-server/serve-static';
import { createNodeWebSocket } from '@hono/node-ws';
import type BetterSqlite3 from 'better-sqlite3';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { AUTH_OFF, type AuthConfig } from './auth/config.js';
import { DEFAULT_DEVICE_CONFIG, type DeviceConfig } from './auth/devices-config.js';
import { unknownMigrations } from './db/migrate.js';
import { createErrorCapture, type ErrorCapture } from './error-capture.js';
import type { EventBus } from './events.js';
import { agentCredentialsMiddleware } from './http/agent-credentials.js';
import {
  authRoutes,
  createAuthGuard,
  createMetricsGuard,
  isPublicInviteRequest,
  type LoopbackPeerCheck,
} from './http/auth.js';
import { createClientResolver, type PeerAddress, type ProxyConfig } from './http/client-ip.js';
import { createOriginGuards, DEV_ORIGINS } from './http/csrf.js';
import {
  DEVICE_CALLBACK_PREFIX,
  DEVICE_REQUEST_PATH,
  type DeviceHttpDeps,
  devicePortalRoutes,
  deviceRoutes,
  forwardAuthRoutes,
} from './http/devices.js';
import { apiNotFound, createOnError } from './http/errors.js';
import {
  type ClientIp,
  createBodyLimit,
  createRateLimiter,
  DEFAULT_LIMITS,
  INVITE_RATE_LIMIT,
  INVITE_RATE_WINDOW_MS,
  importBodyMax,
  type LimitsConfig,
} from './http/limits.js';
import { projectAccessGuard } from './http/project-access.js';
import { accessLog, requestId } from './http/request-id.js';
import { agentRoutes } from './http/routes/agents.js';
import { appTypeRoutes } from './http/routes/app-types.js';
import { commentRoutes } from './http/routes/comments.js';
import { configRoutes } from './http/routes/config.js';
import { counterRoutes } from './http/routes/counters.js';
import { criteriaRoutes } from './http/routes/criteria.js';
import { decisionRoutes } from './http/routes/decisions.js';
import { documentRoutes } from './http/routes/documents.js';
import { fieldRoutes } from './http/routes/fields.js';
import { githubRoutes } from './http/routes/github.js';
import { inviteRoutes } from './http/routes/invites.js';
import { labelRoutes } from './http/routes/labels.js';
import { leaseRoutes } from './http/routes/leases.js';
import { type MailRuntime, mailRoutes, meMailRoutes } from './http/routes/mail.js';
import { meRoutes } from './http/routes/me.js';
import { messageRoutes } from './http/routes/messages.js';
import { healthDetailsRoutes, healthRoutes, metaRoutes } from './http/routes/meta.js';
import { milestoneRoutes } from './http/routes/milestones.js';
import { overviewRoutes } from './http/routes/overview.js';
import { pathReservationRoutes } from './http/routes/path-reservations.js';
import { projectRoutes } from './http/routes/projects.js';
import { type PushRuntime, pushRoutes } from './http/routes/push.js';
import { questionRoutes } from './http/routes/questions.js';
import { scheduleRoutes } from './http/routes/schedules.js';
import { searchRoutes } from './http/routes/search.js';
import { sprintRoutes } from './http/routes/sprints.js';
import { subtaskRoutes } from './http/routes/subtasks.js';
import { taskRoutes } from './http/routes/tasks.js';
import { templateRoutes } from './http/routes/templates.js';
import { tipsRoutes } from './http/routes/tips.js';
import { userRoutes } from './http/routes/users.js';
import { type DispatcherLike, webhookDeliveryRoutes, webhookRoutes } from './http/routes/webhooks.js';
import { workerRoutes, workerRunRoutes } from './http/routes/workers.js';
import { selectProtocol, WsHub, type WsHubOptions, wsRoutes } from './http/ws.js';
import type { ServerLifecycle } from './lifecycle.js';
import type { McpHandler } from './mcp/index.js';
import { type AppMetrics, createAppMetrics, METRICS_CONTENT_TYPE, routeLabel } from './metrics/index.js';
import { type InterfaceMap, interfaceHosts, isLoopbackHost, isWildcardHost } from './net.js';
import type { Services } from './services/index.js';

export interface CreateAppOptions {
  services: Services;
  bus: EventBus;
  mcp: McpHandler;
  /** Port the server listens on (part of the Host allowlist). */
  port: number;
  /**
   * Bind address; a specific non-loopback value is added to the Host allowlist, a wildcard (`0.0.0.0` / `::`)
   * adds the machine's interface IP literals.
   */
  hostname?: string;
  /**
   * Extra host names the server is reached by (env `AWM_ALLOWED_HOSTS`, comma-separated), e.g. the name of a TLS
   * reverse proxy in front of it: added to the Host / Origin allowlist (CONTRACT "Web Push", HTTPS).
   */
  allowedHosts?: string[];
  /** Interface addresses for a wildcard bind (default `os.networkInterfaces`); injectable for tests. */
  networkInterfaces?: () => InterfaceMap;
  /** Token authentication for `/api` and `/mcp` (default: none). */
  auth?: AuthConfig;
  /**
   * Whether the request's client is local, i.e. loopback or in `AWM_LOCAL_PEERS` (default: the client IP resolved
   * through `proxy` from the TCP peer); overrides that resolution for the auth guard in tests.
   */
  isLoopbackPeer?: LoopbackPeerCheck;
  /** Trusted proxies and extra local peers (`AWM_TRUST_PROXY`, `AWM_LOCAL_PEERS`; default: none). */
  proxy?: ProxyConfig;
  /** The TCP peer address (default: the socket's); injectable for tests, which resolve it through `proxy`. */
  peerAddress?: PeerAddress;
  /** Devices and forward-auth (`AWM_DEVICE_PORTAL`, `AWM_DEVICE_DOMAINS`, `AWM_DEVICE_ADMIN_IPS`; default: none set). */
  devices?: DeviceConfig;
  /** Body size / per-IP rate limits for `/api` and `/mcp` (default `DEFAULT_LIMITS`; CONTRACT "Limits"). */
  limits?: LimitsConfig;
  /** Client IP for the rate limiters and WebSocket keys (default: resolved through `proxy`); injectable for tests. */
  clientIp?: ClientIp;
  /** Clock of the rate limiter (default `Date.now`); injectable for tests. */
  now?: () => number;
  /** Directory with the built web UI. Defaults to `<server pkg>/../web/dist`. */
  staticDir?: string;
  /** Webhook dispatcher (`POST /api/webhooks/:id/test` waits for the first attempt); absent = the test stays pending. */
  dispatcher?: DispatcherLike;
  /** Web Push (VAPID public key + sender); absent = `GET /api/push` answers `enabled: false`. */
  push?: PushRuntime;
  /** Email (SMTP settings + dispatcher); absent = mail is off (`features.email: false`, test mail 503). */
  mail?: MailRuntime;
  /** Graceful shutdown state: health 503 while draining (absent = never draining). */
  lifecycle?: ServerLifecycle;
  /** Scheduled-backup status for `GET /api/health/details` `backup` (absent = the key is left out). */
  backupStatus?: () => BackupStatus;
  /** WebSocket hub tuning (heartbeat, socket cap, resume buffer); injectable for tests. */
  ws?: WsHubOptions;
  /** Mount `GET /api/ws` and report `features.ws` / `features.wsReads` in `/api/meta` (default true; env `AWM_WS=off` via `startServer`). */
  wsEnabled?: boolean;
  /** Metrics registry (default: a fresh one); exposed as `app.metrics`. */
  metrics?: AppMetrics;
  /** SQLite file path, for the `awm_sqlite_*_bytes` gauges (absent / `:memory:` = 0). */
  dbPath?: string;
  /** Dedicated bearer token for `GET /metrics` (env `AWM_METRICS_TOKEN`); null / absent = only the regular auth rule applies. */
  metricsToken?: string | null;
  /** Unhandled-error capture (default: a fresh one); exposed as `app.errors`. Feeds `/api/health/details` and `awm_unhandled_errors_total`. */
  errors?: ErrorCapture;
  /** Process start time for `/api/health/details` (default: when `createApp` ran). */
  startedAt?: Date;
  /** Open database, for the migration state in `/api/health/details` (absent = zeros). */
  sqlite?: BetterSqlite3.Database;
}

/** The WebSocket side of the app: call `inject(httpServer)` once the server listens; `hub` holds the open sockets. */
export interface AppWebSocket {
  hub: WsHub;
  inject: (server: Parameters<ReturnType<typeof createNodeWebSocket>['injectWebSocket']>[0]) => void;
}

export type AwmApp = Hono & { ws: AppWebSocket; metrics: AppMetrics; errors: ErrorCapture };

/** Default location of the built web UI, resolved relative to this file (works from src/ and dist/). */
export function defaultStaticDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'web', 'dist');
}

const UI_MISSING_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>AWM</title></head>
<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem">
<h1>AWM server is running</h1>
<p>The web UI has not been built yet. Run <code>pnpm build</code> and reload this page.</p>
<p>The REST API is available under <code>/api</code> and the MCP endpoint at <code>/mcp</code>.</p>
</body></html>`;

export function createApp(opts: CreateAppOptions): AwmApp {
  const { services, bus, mcp } = opts;
  const app = new Hono();
  const nodeWs = createNodeWebSocket({ app });
  nodeWs.wss.options.handleProtocols = selectProtocol;
  const wsHub = new WsHub(bus, {
    authenticate: (credential) => services.users.identify(credential),
    ...opts.ws,
    visibility: (u) => services.access.visibleProjectIds(u),
  });
  // A deactivated user, a role change or a re-issued token re-checks the open sockets at once (CONTRACT "WebSocket").
  services.users.onChange(() => wsHub.recheckAuth());
  const wsEnabled = opts.wsEnabled ?? true;

  // First of all, so every answer (also the Host guard's 403, 401, 429) carries `x-request-id`. The access log
  // records each request at debug level, at info with `AWM_LOG=1` (`GET /api/health` stays at debug).
  app.use('*', requestId());
  app.use('*', accessLog({ level: process.env.AWM_LOG === '1' ? 'info' : 'debug' }));

  const metrics = opts.metrics ?? createAppMetrics();
  metrics.setWsClients(() => wsHub.size);
  if (opts.dbPath !== undefined) metrics.setDbPath(opts.dbPath);
  metrics.setServices(services);
  // Every verification of an acting agent is counted (`awm_agent_auth_total{outcome}`, CONTRACT "Agent credentials").
  services.agentAuth.onOutcome((outcome) => metrics.recordAgentAuth(outcome));
  // Before the guards, so the time includes them. The long-lived WebSocket upgrade and `/metrics` are skipped.
  app.use('*', async (c, next) => {
    const path = c.req.path;
    if (path === '/api/ws' || path === '/metrics') return next();
    const start = performance.now();
    try {
      await next();
    } finally {
      metrics.observeHttp(c.req.method, routeLabel(c), c.res.status, (performance.now() - start) / 1000);
    }
  });

  const errors = opts.errors ?? createErrorCapture();
  errors.onRecord((source) => metrics.recordUnhandledError(source));
  app.onError(createOnError(errors));

  const bindHost = opts.hostname?.toLowerCase();
  let extraHosts: string[] = [];
  if (bindHost && isWildcardHost(bindHost))
    extraHosts = interfaceHosts((opts.networkInterfaces ?? networkInterfaces)());
  else if (bindHost && !isLoopbackHost(bindHost))
    extraHosts = [bindHost.includes(':') && !bindHost.startsWith('[') ? `[${bindHost}]` : bindHost];
  extraHosts = [...extraHosts, ...(opts.allowedHosts ?? [])];
  const { hostGuard, originGuard } = createOriginGuards({ port: opts.port, extraHosts });
  const auth = opts.auth ?? AUTH_OFF;
  // One client resolution for the auth guard, the rate limiters, the WebSocket keys and the cookie `Secure` flag.
  const client = createClientResolver(opts.proxy, opts.peerAddress);
  const clientIp = opts.clientIp ?? client.clientIp;
  const authGuard = createAuthGuard(auth, {
    users: services.users,
    isLoopbackPeer: opts.isLoopbackPeer ?? client.isLocalPeer,
  });
  if (opts.proxy && opts.proxy.trusted.length > 0) app.use('*', client.protoMiddleware);
  app.use('*', hostGuard);
  // HSTS stays off: the board is often served over plain http on a LAN. style-src needs 'unsafe-inline' for style attributes.
  app.use(
    '*',
    secureHeaders({
      strictTransportSecurity: false,
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    }),
  );

  app.use(
    '/api/*',
    cors({
      origin: DEV_ORIGINS,
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      exposeHeaders: ['x-request-id'],
    }),
  );

  app.use('/api/*', originGuard);
  app.use('/mcp', originGuard);
  // Limits sit after the Host / Origin guards (a forbidden request costs no budget) and before the auth guard
  // (401s, i.e. token guessing, and POST /api/auth count against the window).
  const limits = opts.limits ?? DEFAULT_LIMITS;
  if (limits.rateLimit > 0) {
    const rate = {
      limit: limits.rateLimit,
      windowMs: limits.rateWindowMs,
      limitLoopback: limits.rateLimitLoopback,
      ...(opts.now ? { now: opts.now } : {}),
      ipOf: clientIp,
      isLocalIp: client.isLocalIp,
    };
    // The public invite routes get a tighter budget of their own on top of the `/api` one (CONTRACT "Invites").
    // Mounted first, so it writes its `RateLimit-*` headers last: the client sees the binding budget.
    const inviteLimit = createRateLimiter({
      ...rate,
      limit: INVITE_RATE_LIMIT,
      windowMs: INVITE_RATE_WINDOW_MS,
      group: 'invite',
    });
    app.use('/api/invites/*', async (c, next) =>
      isPublicInviteRequest(c.req.method, c.req.path) ? inviteLimit(c, next) : next(),
    );
    // Likewise the public device request API (CONTRACT "Devices and forward-auth"); forward-auth is not limited.
    app.use(
      DEVICE_REQUEST_PATH,
      createRateLimiter({ ...rate, limit: DEVICE_RATE_LIMIT, windowMs: DEVICE_RATE_WINDOW_MS, group: 'device' }),
    );
    app.use('/api/*', createRateLimiter({ ...rate, group: 'api' }));
    app.use('/mcp', createRateLimiter({ ...rate, group: 'mcp' }));
  }
  if (limits.maxBodyBytes > 0) {
    app.use(
      '/api/*',
      createBodyLimit({ maxBytes: limits.maxBodyBytes, mcp: false, importMaxBytes: importBodyMax(limits) }),
    );
    app.use('/mcp', createBodyLimit({ maxBytes: limits.maxBodyBytes, mcp: true }));
  }
  // After the origin guard, so a cross-site POST /api/auth (login CSRF) is still refused.
  app.use('/api/*', authGuard);
  app.use('/mcp', authGuard);
  // After the auth guard (it splits a Bearer agent credential): the request's presented agent credentials and client
  // IP in request scope, for the acting-agent verification and registration (CONTRACT "Agent credentials").
  const agentCredentials = agentCredentialsMiddleware({ clientIp });
  app.use('/api/*', agentCredentials);
  app.use('/mcp', agentCredentials);
  // Prometheus scrape endpoint at the app root: no rate limit, no body limit, no Origin guard (the Host guard above
  // still applies); see CONTRACT "Metrics endpoint".
  app.get('/metrics', createMetricsGuard(opts.metricsToken, authGuard), (c) => {
    c.header('Content-Type', METRICS_CONTENT_TYPE);
    c.header('Cache-Control', 'no-store');
    return c.body(metrics.render());
  });

  const features = {
    ws: wsEnabled,
    wsReads: wsEnabled,
    email: opts.mail !== undefined,
    agentAuth: services.agentAuth.mode,
  };
  const api = new Hono();
  // Project access (CONTRACT "Project access"): hidden projects' resources answer 404 on every id-addressed route.
  api.use('*', projectAccessGuard(services));
  api.route('/auth', authRoutes(auth, services.users, services.invites));
  api.route('/users', userRoutes(services));
  api.route('/invites', inviteRoutes(services));
  // Devices and forward-auth (CONTRACT "Devices and forward-auth"): the public routes pass the auth guard anonymously.
  const deviceDeps: DeviceHttpDeps = {
    devices: services.devices,
    config: opts.devices ?? DEFAULT_DEVICE_CONFIG,
    authRequired: auth.token !== null,
    client: { clientIp, isLocalIp: client.isLocalIp },
  };
  api.route('/forward-auth', forwardAuthRoutes(deviceDeps));
  api.route('/devices', deviceRoutes(deviceDeps));
  const embeddingsHealth = services.embeddings
    ? () => {
        const { enabled, model, ready, pending, embedded } = services.embeddings.status();
        return { enabled, model, ready, pending, embedded };
      }
    : undefined;
  api.route('/health', healthRoutes(opts.lifecycle, features, embeddingsHealth));
  const sqliteDb = opts.sqlite;
  api.route(
    '/health/details',
    healthDetailsRoutes({
      lifecycle: opts.lifecycle,
      errors,
      startedAt: opts.startedAt ?? new Date(),
      isLeader: () => metrics.leader(),
      dbPath: opts.dbPath,
      queues: { mail: () => services.mail.queueCounts(), webhooks: () => services.webhooks.queueCounts() },
      embeddings: embeddingsHealth,
      emailEnabled: opts.mail !== undefined,
      backup: opts.backupStatus,
      ...(sqliteDb
        ? {
            migrations: () => {
              const ids = sqliteDb.prepare('SELECT id FROM _migrations ORDER BY id').pluck().all() as string[];
              return { applied: ids.length, latest: ids[ids.length - 1] ?? null, unknown: unknownMigrations(sqliteDb) };
            },
          }
        : {}),
    }),
  );
  api.route('/meta', metaRoutes(features, embeddingsHealth));
  api.route('/projects', projectRoutes(services));
  api.route('/projects', leaseRoutes(services));
  api.route('/projects', counterRoutes(services));
  api.route('/projects', pathReservationRoutes(services));
  api.route('/tasks', taskRoutes(services));
  api.route('/subtasks', subtaskRoutes(services));
  api.route('/criteria', criteriaRoutes(services));
  api.route('/documents', documentRoutes(services));
  api.route('/comments', commentRoutes(services));
  api.route('/agents', agentRoutes(services));
  api.route('/workers', workerRoutes(services));
  api.route('/worker-runs', workerRunRoutes(services));
  api.route('/questions', questionRoutes(services));
  api.route('/messages', messageRoutes(services));
  api.route('/search', searchRoutes(services));
  api.route('/templates', templateRoutes(services));
  api.route('/milestones', milestoneRoutes(services));
  api.route('/sprints', sprintRoutes(services));
  api.route('/schedules', scheduleRoutes(services));
  api.route('/decisions', decisionRoutes(services));
  api.route('/labels', labelRoutes(services));
  api.route('/app-types', appTypeRoutes(services));
  api.route('/fields', fieldRoutes(services));
  api.route('/webhooks', webhookRoutes(services, opts.dispatcher));
  api.route('/webhook-deliveries', webhookDeliveryRoutes(services));
  api.route('/overview', overviewRoutes(services));
  api.route('/tips', tipsRoutes(services));
  api.route('/config', configRoutes(services));
  api.route('/push', pushRoutes(services, opts.push));
  api.route('/mail', mailRoutes(services, opts.mail));
  api.route('/me/email', meMailRoutes(services, opts.mail));
  api.route('/me', meRoutes(services));
  api.route('/', githubRoutes(services));
  if (wsEnabled) {
    // `req` reads over the socket run through this very app (`app` is complete by the time a socket sends one).
    const fetch = (req: Request, env: unknown) => app.fetch(req, env);
    api.route('/ws', wsRoutes(wsHub, nodeWs.upgradeWebSocket, { fetch, clientIp }));
  }
  app.route('/api', api);

  app.all('/mcp', (c) => mcp.handle(c.req.raw));
  // `/devices/connect` (a bounce for a registered device, else the SPA below) and `/__awm/callback` on the app root.
  app.route('/', devicePortalRoutes(deviceDeps));

  const staticDir = opts.staticDir ?? defaultStaticDir();
  // `/.well-known/*` answers 404 JSON (not the SPA), so MCP OAuth discovery after a 401 fails fast.
  const isReserved = (p: string) =>
    p === '/api' ||
    p.startsWith('/api/') ||
    p === '/mcp' ||
    p.startsWith('/mcp/') ||
    p === '/metrics' ||
    p === DEVICE_CALLBACK_PREFIX ||
    p.startsWith(`${DEVICE_CALLBACK_PREFIX}/`) ||
    p === '/.well-known' ||
    p.startsWith('/.well-known/');

  if (existsSync(path.join(staticDir, 'index.html'))) {
    // The service worker is re-checked on every navigation, so a deploy reaches open tabs (CONTRACT "Web Push").
    app.use('/sw.js', async (c, next) => {
      await next();
      c.header('Cache-Control', 'no-cache');
    });
    const files = serveStatic({ root: staticDir });
    const spa = serveStatic({ root: staticDir, path: 'index.html' });
    app.use('*', async (c, next) => (isReserved(c.req.path) ? next() : files(c, next)));
    app.get('*', async (c, next) => (isReserved(c.req.path) ? next() : spa(c, next)));
  } else {
    app.get('/', (c) => c.html(UI_MISSING_HTML));
  }

  app.notFound(apiNotFound);

  return Object.assign(app, { ws: { hub: wsHub, inject: nodeWs.injectWebSocket }, metrics, errors });
}
