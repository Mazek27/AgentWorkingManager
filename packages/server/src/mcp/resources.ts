// Read-only MCP resources (CONTRACT "MCP resources"). Same JSON as the list_tasks / get_task tools; all writes
// stay tools. The server is stateless (fresh McpServer per POST), so there are no subscriptions and no
// list_changed / updated notifications: clients re-read on demand.
import { type McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Variables } from '@modelcontextprotocol/sdk/shared/uriTemplate.js';
import { ErrorCode, McpError, type ReadResourceResult } from '@modelcontextprotocol/sdk/types.js';
import { NotFoundError } from '../errors.js';
import type { Services } from '../services/index.js';
import { type RequestUser, runAsUser } from '../services/request-user.js';
import { GUIDE_URI, MCP_GUIDE } from './guide.js';
import { listItem, MCP_TASK_ACTIVITY_LIMIT, taskResult } from './results.js';

export const PROJECT_TASKS_URI = 'awm://project/{projectId}/tasks';
export const TASK_URI = 'awm://task/{taskId}';
/** Max open tasks in resources/list (newest updatedAt first); older ones stay readable by URI. */
export const RESOURCE_LIST_LIMIT = 100;
/** JSON-RPC error code for "resource not found" (MCP spec). */
export const RESOURCE_NOT_FOUND = -32002;
const MIME = 'application/json';

export const projectTasksUri = (projectId: string): string => `awm://project/${encodeURIComponent(projectId)}/tasks`;
export const taskUri = (taskId: string): string => `awm://task/${encodeURIComponent(taskId)}`;

/** One template variable as a decoded, non-empty string; anything else is invalid params. */
function variable(vars: Variables, name: string): string {
  const raw = vars[name];
  let value: string | undefined;
  try {
    value = typeof raw === 'string' ? decodeURIComponent(raw) : undefined;
  } catch {
    value = undefined;
  }
  if (!value) throw new McpError(ErrorCode.InvalidParams, `Invalid ${name} in resource URI`);
  return value;
}

/** Runs a read, mapping NotFoundError to the JSON-RPC "resource not found" error (resources have no isError). */
function readOrFail(uri: URL, read: () => unknown): ReadResourceResult {
  try {
    return { contents: [{ uri: uri.href, mimeType: MIME, text: JSON.stringify(read()) }] };
  } catch (err) {
    if (err instanceof NotFoundError) throw new McpError(RESOURCE_NOT_FOUND, err.message, { uri: uri.href });
    throw err;
  }
}

/**
 * Registers `awm://project/{projectId}/tasks`, `awm://task/{taskId}` and the static `awm://guide` (the long form of
 * the agent protocol, text/markdown). Reads carry no agentId: they write no activity, emit no events and do not
 * touch any agent's last-seen time.
 */
export function registerResources(server: McpServer, services: Services, user: RequestUser | null = null): void {
  const { access, projects, tasks, fields } = services;

  server.registerResource(
    'guide',
    GUIDE_URI,
    {
      title: 'AWM agent protocol guide',
      description:
        'The full agent protocol: every rule of the short MCP instructions with its details (planning, labels, fields, criteria, review gate, decisions, roles, leases, numbers).',
      mimeType: 'text/markdown',
    },
    (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: MCP_GUIDE }] }),
  );

  server.registerResource(
    'project-tasks',
    new ResourceTemplate(PROJECT_TASKS_URI, {
      list: () =>
        runAsUser(user, () => ({
          resources: access.filterVisible(projects.list()).map((p) => ({
            uri: projectTasksUri(p.id),
            name: `${p.name} tasks`,
            title: `${p.name} tasks`,
            description: `${p.taskCounts.total} tasks, ${p.taskCounts.in_progress} in progress, ${p.taskCounts.blocked} blocked`,
            mimeType: MIME,
          })),
        })),
    }),
    {
      title: 'Project tasks',
      description: 'All tasks of a project with subtask counts (same JSON as list_tasks; archived tasks excluded).',
      mimeType: MIME,
    },
    (uri, vars) => {
      const projectId = variable(vars, 'projectId');
      return runAsUser(user, () =>
        readOrFail(uri, () => {
          access.assertResource('project', projectId);
          return { tasks: tasks.list(projectId).map(listItem) };
        }),
      );
    },
  );

  server.registerResource(
    'task',
    new ResourceTemplate(TASK_URI, {
      list: () =>
        runAsUser(user, () => ({
          resources: access
            .filterVisible(tasks.listOpenRefs(RESOURCE_LIST_LIMIT), (t) => t.projectId)
            .map((t) => ({
              uri: taskUri(t.id),
              name: t.title,
              title: t.title,
              description: `[${t.status}] ${t.projectName} #${t.id}`,
              mimeType: MIME,
            })),
        })),
    }),
    {
      title: 'Task',
      description: `One task with subtasks, notes and the last ${MCP_TASK_ACTIVITY_LIMIT} activity entries (same JSON as get_task).`,
      mimeType: MIME,
    },
    (uri, vars) => {
      const taskId = variable(vars, 'taskId');
      return runAsUser(user, () =>
        readOrFail(uri, () => {
          access.assertResource('task', taskId);
          const detail = tasks.mustGet(taskId);
          return taskResult(
            detail,
            projects.mustGet(detail.projectId).definitionOfDone,
            fields.liveOf(detail.projectId),
          );
        }),
      );
    },
  );
}
