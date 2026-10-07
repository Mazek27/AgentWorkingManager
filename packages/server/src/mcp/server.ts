import { AWM_PROTOCOL_VERSION } from '@awm/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Services } from '../services/index.js';
import { serverVersion } from '../util.js';
import { registerTools } from './tools.js';

export const MCP_INSTRUCTIONS = `AWM agent protocol v${AWM_PROTOCOL_VERSION}.
AWM (Agent Working Manager) is a shared task board. Humans watch it live, so keep it accurate while you work.

Protocol:
1. At session start call register_agent with name = a short agent name unique to this session (e.g. "claude-code-3f2a9c": suffix a short session id, since agents with the same name in a project share one agentId), project = the repository folder name, rootPath = the current working directory, protocolVersion = ${AWM_PROTOCOL_VERSION}. If the result has protocolNotice, relay it to the user once. Keep the returned agentId and projectId and pass agentId to EVERY later call (it marks you as live and credits your activity).
2. Before starting work, either pick a matching task from register_agent's openTasks (use update_task to set assignedAgentId to your agentId if it is unassigned), or call create_task with a short title and a "subtasks" array describing your plan. Use add_subtasks if the plan grows.
3. Set a subtask to "in_progress" (update_subtask) right before working on it and to "done" right after finishing it. Work on one subtask at a time.
4. When blocked, set the subtask (or task) to "blocked" and call add_note explaining why and what is needed.
5. When finished, call update_task with status "done" and notes summarizing what was done and what remains (follow-ups, known issues).

Statuses: todo | in_progress | done | blocked. All IDs (agentId, projectId, taskId, subtaskId) are returned by the tools; never invent them. Keep notes concise: a sentence or two, facts over narration. Use list_tasks / get_task to re-read state if unsure.`;

export function createMcpServer(services: Services): McpServer {
  const server = new McpServer({ name: 'awm', version: serverVersion() }, { instructions: MCP_INSTRUCTIONS });
  registerTools(server, services);
  return server;
}
