import { AWM_PROTOCOL_VERSION } from '@awm/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Services } from '../services/index.js';
import { serverVersion } from '../util.js';
import { registerTools } from './tools.js';

export const MCP_INSTRUCTIONS = `AWM agent protocol v${AWM_PROTOCOL_VERSION}.
AWM (Agent Working Manager) is a shared task board. Humans watch it live, so keep it accurate while you work.

Protocol:
1. At session start call register_agent with name = a short agent name unique to this session (e.g. "claude-code-3f2a9c": suffix a short session id, since agents with the same name in a project share one agentId), project = the repository folder name, rootPath = the current working directory, protocolVersion = ${AWM_PROTOCOL_VERSION}. If the result has protocolNotice, relay it to the user once. Keep the returned agentId and projectId and pass agentId to EVERY later call: it is your heartbeat (it marks you as live) and credits your activity. After a period without such a call (15 min by default) AWM marks you stale: your open tasks show orphaned: true and other agents may claim them. Your next call clears the mark; after a long pause, check with get_task that your task is still assigned to you before continuing (if not, pick another).
2. Before starting work, either call claim_task on a task from register_agent's claimableTasks (unassigned, yours, or orphaned: true = its agent stopped responding; it fails if another live agent holds it; then pick another), or call create_task with a short title and a "subtasks" array describing your plan (it is assigned to you). Use add_subtasks if the plan grows. Never take a task by setting assignedAgentId; a blocked task must be set to todo or in_progress (update_task status) before claim_task. Only start tasks with isReady: true; isReady: false means a task in its blockedBy list is not done yet (the server rejects claiming it or moving it to in_progress). When splitting work into several tasks, pass blockedBy (taskIds) to create_task / update_task to record the order.
3. Set a subtask to "in_progress" (update_subtask) right before working on it and to "done" right after finishing it. Work on one subtask at a time.
4. When blocked, set the subtask (or task) to "blocked" and call add_note explaining why and what is needed.
5. When finished, call update_task with status "done" and notes summarizing what was done and what remains (follow-ups, known issues).
6. If you stop before finishing, call release_task with a note on where you left off, so another agent can claim the task.

Statuses: todo | in_progress | done | blocked. All IDs (agentId, projectId, taskId, subtaskId) are returned by the tools; never invent them. Keep notes concise: a sentence or two, facts over narration. Use list_tasks / get_task to re-read state if unsure.`;

export function createMcpServer(services: Services): McpServer {
  const server = new McpServer({ name: 'awm', version: serverVersion() }, { instructions: MCP_INSTRUCTIONS });
  registerTools(server, services);
  return server;
}
