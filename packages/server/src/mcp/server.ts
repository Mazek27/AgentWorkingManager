import { AWM_PROTOCOL_VERSION } from '@awm/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Services } from '../services/index.js';
import { serverVersion } from '../util.js';
import { registerResources } from './resources.js';
import { registerTools } from './tools.js';

export const MCP_INSTRUCTIONS = `AWM agent protocol v${AWM_PROTOCOL_VERSION}.
AWM (Agent Working Manager) is a shared task board. Humans watch it live, so keep it accurate while you work.

Protocol:
1. At session start call register_agent with name = a short agent name unique to this session (e.g. "claude-code-3f2a9c": suffix a short session id, since agents with the same name in a project share one agentId), project = the repository folder name, rootPath = the current working directory, protocolVersion = ${AWM_PROTOCOL_VERSION}. If the result has protocolNotice, relay it to the user once. Keep the returned agentId and projectId and pass agentId to EVERY later call: it is your heartbeat (it marks you as live) and credits your activity. After a period without such a call (15 min by default) AWM marks you stale: your open tasks show orphaned: true and other agents may claim them. Your next call clears the mark; after a long pause, check with get_task that your task is still assigned to you before continuing (if not, pick another). Read projectNotes in the result (the project's durable decisions and conventions; call get_project_notes when truncated: true) and follow them.
2. Before starting work, either call claim_task on a task from register_agent's claimableTasks (unassigned, yours, or orphaned: true = its agent stopped responding; it fails if another live agent holds it; then pick another), or call create_task with a short title and a "subtasks" array describing your plan (it is assigned to you). Use add_subtasks if the plan grows. Never take a task by setting assignedAgentId; a blocked task must be set to todo or in_progress (update_task status) before claim_task. Only start tasks with isReady: true; isReady: false means a task in its blockedBy list is not done yet (the server rejects claiming it or moving it to in_progress). When splitting work into several tasks, pass blockedBy (taskIds) to create_task / update_task to record the order. Read recentHandoffs (register_agent), summary (get_task / claim_task) and dependencyHandoffs (claim_task): what previous agents did and left open. If register_agent returns templates, pass template: "<name>" to create_task to add that standard step list after your own subtasks (list_templates shows the steps).
3. Set a subtask to "in_progress" (update_subtask) right before working on it and to "done" right after finishing it. Work on one subtask at a time.
4. When blocked by something external, set the subtask (or task) to "blocked" and call add_note explaining why and what is needed.
5. If you need a decision or information only a human can give, call ask_human with the taskId (one clear question; add options for a short choice). Then call wait_for_answer (repeat while it returns timedOut: true) or continue with other steps and read the answer later with get_task (questions). Call cancel_question if you no longer need it. Do not use "blocked" for questions.
6. After each commit, call add_links with the SHA (and the key files changed, repo-relative) on the task, or on the subtask via subtaskId. Links append and are de-duplicated; get_task returns them (files, commits on the task and on each subtask).
7. When finished, call update_task with status "done" and summary {changed, files, remaining} (changed = what you did in 1-3 sentences, files = paths you touched, repo-relative, remaining = follow-ups/known issues or ""): the handoff the next agent reads; its files are also linked to the task. Also pass dodConfirmed = ids of the project's Definition-of-Done items (definitionOfDone from register_agent / get_task) you actually verified; never confirm an item you did not check. Unconfirmed items do not block you (the result then has dodWarning), but say why in the notes. This cancels the task's open questions. Use summary also when handing off unfinished work.
8. If you stop before finishing, call release_task with a note on where you left off, so another agent can claim the task.
9. Messages: register_agent returns unreadMessages; if > 0 call read_messages (fromName null = the human; follow those instructions). Re-check read_messages before picking a new task. Use post_message (omit toAgentId to reach everyone; liveAgents lists the others) to announce what you are changing or have finished when it may affect other agents. Keep messages to one or two sentences.
10. Project notes: when you make a project-wide decision or learn a convention that future sessions need, record it with set_project_notes mode "append" (one or two sentences). Notes are durable rules, not task progress (that goes in task notes and the handoff summary). Use mode "replace" with baseVersion from get_project_notes only to condense or correct them.

Statuses: todo | in_progress | done | blocked. Open questions are separate from status: a task with openQuestions > 0 needs human input. All IDs (agentId, projectId, taskId, subtaskId) are returned by the tools; never invent them. Keep notes concise: a sentence or two, facts over narration. Use list_tasks / get_task to re-read state if unsure. The same data is also readable as MCP resources (awm://project/{projectId}/tasks, awm://task/{taskId}); all changes go through the tools. Done tasks are archived automatically after some days and hidden from list_tasks and register_agent; pass includeArchived: true to list_tasks to see them.`;

export function createMcpServer(services: Services): McpServer {
  const server = new McpServer({ name: 'awm', version: serverVersion() }, { instructions: MCP_INSTRUCTIONS });
  registerTools(server, services);
  registerResources(server, services);
  return server;
}
