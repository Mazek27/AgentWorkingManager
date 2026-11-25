import type { MiddlewareHandler } from 'hono';
import type { AccessKind, Services } from '../services/index.js';
import { headerAgentId } from './actor.js';

/**
 * Id-addressed `/api` prefixes and the resource kind their first segment names (CONTRACT "Project access"). Every
 * route under them answers 404 for a resource of a project the request's user cannot see, before its handler runs.
 * GitHub routes (`/projects/:id/github/*`, `/tasks/:id/github/export`, `/tasks/:id/external-ref`) and saved views
 * (`/projects/:id/views/:viewId`) are covered by their project / task prefix.
 */
const SCOPED: ReadonlyArray<readonly [RegExp, AccessKind]> = [
  [/^\/api\/projects\/([^/]+)/, 'project'],
  [/^\/api\/tasks\/([^/]+)/, 'task'],
  [/^\/api\/subtasks\/([^/]+)/, 'subtask'],
  [/^\/api\/criteria\/([^/]+)/, 'criterion'],
  [/^\/api\/documents\/([^/]+)/, 'document'],
  [/^\/api\/questions\/([^/]+)/, 'question'],
  [/^\/api\/decisions\/([^/]+)/, 'decision'],
  [/^\/api\/labels\/([^/]+)/, 'label'],
  [/^\/api\/app-types\/([^/]+)/, 'appType'],
  [/^\/api\/fields\/([^/]+)/, 'field'],
  [/^\/api\/milestones\/([^/]+)/, 'milestone'],
  [/^\/api\/sprints\/([^/]+)/, 'sprint'],
  [/^\/api\/schedules\/([^/]+)/, 'schedule'],
  [/^\/api\/templates\/([^/]+)/, 'template'],
  [/^\/api\/webhooks\/([^/]+)/, 'webhook'],
  [/^\/api\/webhook-deliveries\/([^/]+)/, 'webhookDelivery'],
  [/^\/api\/agents\/([^/]+)/, 'agent'],
  [/^\/api\/comments\/([^/]+)/, 'comment'],
  [/^\/api\/messages\/([^/]+)/, 'message'],
  [/^\/api\/workers\/([^/]+)/, 'agent'],
  [/^\/api\/worker-runs\/([^/]+)/, 'workerRun'],
];

/** The register routes are names, not agent ids (they check the project by name themselves). */
const NOT_AN_ID = new Set(['/api/agents/register', '/api/workers/register']);

/**
 * `/api` routes that are not id-addressed, each either global or filtering / checking projects itself:
 * `GET /projects`, `GET /agents`, `GET /workers`, `/overview`, `/search`, `GET /questions` list visible projects only; `POST /projects`
 * creates one; `POST /tasks` and `POST /messages` check the body's `projectId`; `POST /agents/register` and
 * `POST /workers/register` answer 403 for a hidden project by name; `/me/*` is the user's own feed and settings (the
 * router only notifies about visible projects, a project override checks the project itself); `/mail/*` is the
 * admin-only mail log; the rest has no project.
 */
export const GLOBAL_API_ROUTES: ReadonlyArray<string> = [
  'ALL /api/auth/*',
  'ALL /api/users/*',
  'ALL /api/invites/*',
  'ALL /api/devices/*',
  'GET /api/forward-auth',
  'ALL /api/health/*',
  'ALL /api/meta/*',
  'ALL /api/config',
  'ALL /api/push/*',
  'ALL /api/me/*',
  'ALL /api/mail/*',
  'ALL /api/ws/*',
  'GET /api/search',
  'GET /api/overview',
  'GET /api/tips',
  'GET /api/questions',
  'GET /api/github/status',
  'GET /api/projects',
  'POST /api/projects',
  'POST /api/tasks',
  'POST /api/messages',
  'GET /api/agents',
  'POST /api/agents/register',
  'GET /api/workers',
  'POST /api/workers/register',
];

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** The resource an `/api` path addresses by id, or null for a global / list route. */
export function scopeOf(path: string): { kind: AccessKind; id: string } | null {
  if (NOT_AN_ID.has(path)) return null;
  for (const [re, kind] of SCOPED) {
    const m = re.exec(path);
    if (m) return { kind, id: decode(m[1]) };
  }
  return null;
}

/**
 * The REST guard of "Project access": an id-addressed resource of a project the request's user cannot see answers
 * the same 404 as an unknown id. Runs after the auth guard (which sets the user); WebSocket `req` reads go through
 * `app.fetch`, so they pass it too.
 */
export function projectAccessGuard(s: Services): MiddlewareHandler {
  return async (c, next) => {
    const scope = scopeOf(c.req.path);
    if (scope) {
      s.access.assertResource(scope.kind, scope.id);
      assertAgentWriteInProject(s, c.req.method, c.req.header('x-awm-agent-id') ? headerAgentId(c) : undefined, scope);
    }
    await next();
  };
}

/** Resource kinds whose writes by an agent are scoped to the agent's project (same set as the MCP task-scoped ids). */
const AGENT_SCOPED_KINDS = new Set<AccessKind>(['task', 'subtask', 'criterion', 'question', 'document', 'comment']);

/**
 * CONTRACT "Project scoping of agent writes": a write (not GET / HEAD / OPTIONS) naming a task-scoped resource of
 * another project with the `x-awm-agent-id` of a known agent is refused with the same ConflictError (409) as MCP.
 * Unknown agents and unknown ids pass through.
 */
function assertAgentWriteInProject(
  s: Services,
  method: string,
  agentId: string | undefined,
  scope: { kind: AccessKind; id: string },
): void {
  if (!agentId || method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
  if (!AGENT_SCOPED_KINDS.has(scope.kind) || !s.agents.get(agentId)) return;
  const projectId = s.access.projectOf(scope.kind, scope.id);
  if (projectId !== null) s.agents.assertInProject(agentId, projectId);
}
