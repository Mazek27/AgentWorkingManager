import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import type { EventBus } from './events.js';
import { createOriginGuards } from './http/csrf.js';
import { apiNotFound, onError } from './http/errors.js';
import { agentRoutes } from './http/routes/agents.js';
import { githubRoutes } from './http/routes/github.js';
import { messageRoutes } from './http/routes/messages.js';
import { metaRoutes } from './http/routes/meta.js';
import { overviewRoutes } from './http/routes/overview.js';
import { projectRoutes } from './http/routes/projects.js';
import { questionRoutes } from './http/routes/questions.js';
import { subtaskRoutes } from './http/routes/subtasks.js';
import { taskRoutes } from './http/routes/tasks.js';
import { templateRoutes } from './http/routes/templates.js';
import { webhookDeliveryRoutes, webhookRoutes, type DispatcherLike } from './http/routes/webhooks.js';
import { sseRoutes } from './http/sse.js';
import type { McpHandler } from './mcp/index.js';
import type { Services } from './services/index.js';

export interface CreateAppOptions {
  services: Services;
  bus: EventBus;
  mcp: McpHandler;
  /** Port the server listens on (part of the Host allowlist). */
  port: number;
  /** Bind address; a non-loopback value is added to the Host allowlist. */
  hostname?: string;
  /** Directory with the built web UI. Defaults to `<server pkg>/../web/dist`. */
  staticDir?: string;
  /** SSE heartbeat interval (default 25 s); injectable for tests. */
  heartbeatMs?: number;
  /** Webhook dispatcher (`POST /api/webhooks/:id/test` waits for the first attempt); absent = the test stays pending. */
  dispatcher?: DispatcherLike;
}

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

export function createApp(opts: CreateAppOptions): Hono {
  const { services, bus, mcp } = opts;
  const app = new Hono();

  if (process.env.AWM_LOG === '1') app.use('*', logger());

  app.onError(onError);

  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'];
  const bindHost = opts.hostname?.toLowerCase();
  const extraHosts =
    bindHost && !loopback.includes(bindHost) && bindHost !== '0.0.0.0' && bindHost !== '::'
      ? [bindHost.includes(':') && !bindHost.startsWith('[') ? `[${bindHost}]` : bindHost]
      : [];
  const { hostGuard, originGuard } = createOriginGuards({ port: opts.port, extraHosts });
  app.use('*', hostGuard);

  app.use(
    '/api/*',
    cors({
      origin: ['http://localhost:5173', 'http://127.0.0.1:5173'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],    }),
  );

  app.use('/api/*', originGuard);
  app.use('/mcp', originGuard);

  const api = new Hono();
  api.route('/meta', metaRoutes());
  api.route('/projects', projectRoutes(services));
  api.route('/tasks', taskRoutes(services));
  api.route('/subtasks', subtaskRoutes(services));
  api.route('/agents', agentRoutes(services));
  api.route('/questions', questionRoutes(services));
  api.route('/messages', messageRoutes(services));
  api.route('/templates', templateRoutes(services));
  api.route('/webhooks', webhookRoutes(services, opts.dispatcher));
  api.route('/webhook-deliveries', webhookDeliveryRoutes(services));
  api.route('/overview', overviewRoutes(services));
  api.route('/', githubRoutes(services));
  api.route('/events', sseRoutes(bus, { heartbeatMs: opts.heartbeatMs }));
  app.route('/api', api);

  app.all('/mcp', (c) => mcp.handle(c.req.raw));

  const staticDir = opts.staticDir ?? defaultStaticDir();
  const isReserved = (p: string) => p === '/api' || p.startsWith('/api/') || p === '/mcp' || p.startsWith('/mcp/');

  if (existsSync(path.join(staticDir, 'index.html'))) {
    const files = serveStatic({ root: staticDir });
    const spa = serveStatic({ root: staticDir, path: 'index.html' });
    app.use('*', async (c, next) => (isReserved(c.req.path) ? next() : files(c, next)));
    app.get('*', async (c, next) => (isReserved(c.req.path) ? next() : spa(c, next)));
  } else {
    app.get('/', (c) => c.html(UI_MISSING_HTML));
  }

  app.notFound(apiNotFound);

  return app;
}
