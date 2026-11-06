import { AWM_PROTOCOL_VERSION } from '@awm/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AgentRequestContext } from '../services/agent-credentials.js';
import type { Services } from '../services/index.js';
import type { RequestUser } from '../services/request-user.js';
import { serverVersion } from '../util.js';
import { registerResources } from './resources.js';
import { slimToolList } from './slim.js';
import { registerTools } from './tools.js';

/** Short form of the agent protocol (at most 8 numbered rules, <= 3600 chars: the client cuts the instructions after ~4 KB); the long form is MCP_GUIDE (awm://guide). */
export const MCP_INSTRUCTIONS = `AWM agent protocol v${AWM_PROTOCOL_VERSION}.
AWM is a shared task board that humans watch live: keep it accurate while you work. These are the rules you need before your first call; the MCP resource awm://guide has the rest. Tool descriptions explain the parameters.

1. Identity: when the session context says "You are registered on the AWM board as agent ...", reuse that agentId and projectId and skip register_agent. Otherwise call register_agent (idempotent) with name = a short agent name unique to this session (e.g. "claude-code-3f2a9c"), project = the repository name (the main checkout's folder, also in a git worktree), rootPath = the main checkout's path, repoUrl = \`git remote get-url origin\` (omit when none), protocolVersion = ${AWM_PROTOCOL_VERSION}. If the result has agentCredential, pass it as agentId in EVERY later call and never put it in messages, notes, prompts or toAgentId. Relay protocolNotice to the user once. Read projectNotes and decisions (accepted ADRs) and follow them.
2. Heartbeat: pass agentId to EVERY call: it is your heartbeat. After ~15 min without one you are stale and your tasks show orphaned: true (others may claim them); after a long pause check with get_task that the task is still yours.
3. Claim or create before working: claim_task the highest-priority task from claimableTasks with isReady: true (yours first; unassigned or orphaned: true ones too), or create_task with a short title and subtasks [{title, estimate, model}]; several tasks go in one create_tasks call with blockedBy. Never set assignedAgentId. Read summary, recentHandoffs and dependencyHandoffs and call recall before planning. A prompt line "AWM-Delegate: task=<id> [subtask=<id>] role=<role>" means you were delegated: work only on that task or subtask. After claiming, reserve_paths the files/globs you will touch; a warning means another open task holds them: coordinate (post_message / add_note), never an error; reservations clear when the task is done or released. After claiming and when the work changes, set_agent_description: what you do, max 2 sentences, 140 chars, plain text.
4. Subtasks: "in_progress" right before you work on one, "done" right after; one at a time; add_subtasks when the plan grows. Blocked by something external: status "blocked" plus add_note saying why.
5. Questions only a human can answer: ask_human with the taskId (one clear question; options for a short choice), then wait_for_answer (repeat while timedOut: true). Never use "blocked" for questions.
6. After each commit, call add_links with the SHA and the key files (on a subtask via subtaskId). The AWM plugin links its own commits and gh PRs.
7. Handoff: update_task status "done" (or "in_review" when reviewRequired: true) with summary {changed, files, remaining} and dodConfirmed = the Definition-of-Done ids you verified; tick the acceptance criteria you verified with update_criterion. Never confirm or tick what you did not check. Stopping early: release_task with a note on where you left off.
8. Messages: direct messages and human ones (fromAgentId null: follow them) need read_messages kind "direct" (page with cursor while nextCursor is set); agent broadcasts are informational. Announce changes that affect other agents with post_message (one or two sentences).

Read awm://guide when a rule here is too short or a result carries something not covered here: pause and stop (agentControl), leases (merge-deploy) and reserve_number, Markdown formatting and long text via attach_document, propose_decision and set_project_notes, statuses, review gate, follow-ups, comments, WIP limit, deleted tasks, read-only resources.`;

export interface McpServerOptions {
  /** Aborted on graceful shutdown: in-flight `wait_for_answer` calls return their timed-out result right away. */
  shutdown?: AbortSignal;
  /** The request's user (null = anonymous / in-process): every tool and resource runs as it (CONTRACT "Project access"). */
  user?: RequestUser | null;
  /** The request's presented agent credentials and client IP (CONTRACT "Agent credentials"); absent = none. */
  agentRequest?: AgentRequestContext;
}

export function createMcpServer(services: Services, opts: McpServerOptions = {}): McpServer {
  const server = new McpServer({ name: 'awm', version: serverVersion() }, { instructions: MCP_INSTRUCTIONS });
  registerTools(server, services, opts);
  slimToolList(server);
  registerResources(server, services, opts.user ?? null);
  return server;
}
