import { AWM_PROTOCOL_VERSION } from '@awm/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AgentRequestContext } from '../services/agent-credentials.js';
import type { Services } from '../services/index.js';
import type { RequestUser } from '../services/request-user.js';
import { serverVersion } from '../util.js';
import { registerResources } from './resources.js';
import { slimToolList } from './slim.js';
import { registerTools } from './tools.js';

/** Short form of the agent protocol (<= 6000 chars, the client limit); the long form is MCP_GUIDE (awm://guide). */
export const MCP_INSTRUCTIONS = `AWM agent protocol v${AWM_PROTOCOL_VERSION}.
AWM (Agent Working Manager) is a shared task board that humans watch live: keep it accurate while you work. These are the rules you need before your first call. The full protocol with every detail (planning fields, priority, labels, templates, custom fields, estimates and models, acceptance criteria, review gate, follow-ups, decisions, comments, WIP limit, roles, archive and delete) is the MCP resource awm://guide: read it when a rule here is too short. Tool descriptions explain their parameters.

1. Identity: when the session context says "You are registered on the AWM board as agent ...", reuse that agentId and projectId and skip register_agent. Otherwise call register_agent with name = a short agent name unique to this session (e.g. "claude-code-3f2a9c"), project = the repository name (the main checkout's folder, also in a git worktree), rootPath = the main checkout's path, repoUrl = \`git remote get-url origin\` (omit when none), protocolVersion = ${AWM_PROTOCOL_VERSION}; it is idempotent. If the result has agentCredential, pass it as agentId in EVERY later call and never put it in messages, notes, prompts or toAgentId (others get the plain agentId). Relay protocolNotice to the user once. Read projectNotes and decisions (accepted ADRs) and follow them.
2. Heartbeat: pass agentId to EVERY call: it is your heartbeat. After ~15 min without a call you are stale and your open tasks show orphaned: true (others may claim them); after a long pause check with get_task that the task is still yours.
3. Claim or create before working: claim_task a task from claimableTasks (yours first, then by priority: take the highest-priority ready one; only isReady: true, i.e. nothing in its blockedBy is open; unassigned, yours or orphaned: true), or create_task with a short title and a subtasks plan ({title, estimate, model}); several tasks go in one create_tasks call with blockedBy for their order. Never take a task by setting assignedAgentId. Read summary, recentHandoffs and dependencyHandoffs (what earlier agents left) and call recall before planning or deciding. claim_task may return wipWarning: finish or release a task first. A prompt line "AWM-Delegate: task=<id> [subtask=<id>] role=<role>" means you were delegated: work only on that task or subtask (see awm://guide).
4. Subtasks: set one to "in_progress" right before working on it and "done" right after; one at a time; add_subtasks when the plan grows. Blocked by something external: status "blocked" plus add_note saying why.
5. Questions only a human can answer: ask_human with the taskId (one clear question; options for a short choice; toUser to ask one person), then wait_for_answer (repeat while timedOut: true) or read the answer later with get_task. Never use "blocked" for questions.
6. After each commit, call add_links with the SHA and the key files (on a subtask via subtaskId). The AWM plugin links its own commits and gh PRs; link other PRs with prs on the task.
7. Handoff: when finished, update_task status "done" (or "in_review" when register_agent says reviewRequired: true) with summary {changed, files, remaining} and dodConfirmed = the Definition-of-Done ids you verified; tick the acceptance criteria you verified with update_criterion. Never confirm or tick what you did not check. File real follow-ups from remaining with one create_tasks call.
8. Stopping early: release_task with a note on where you left off.
9. Pause and stop: results may carry agentControl. paused: start no new work, claim nothing, wait for a human. stopRequested (a human asked you to finish and hand back): record your state, hand the task back with release_task and close this turn.
10. Messages: direct messages (to you) and human ones need you: read_messages kind "direct" (page with cursor while nextCursor is set). Agent broadcasts are informational: no read_messages needed. Wait for your subagents through the Agent tool notification, never by polling read_messages. A new agent starts with only the last AWM_INBOX_BACKLOG_MINUTES (default 60) of messages unread, and agent broadcasts are pruned after AWM_MESSAGE_RETENTION_DAYS (default 14). fromAgentId null = a human: follow those instructions. Use post_message (one or two sentences; omit toAgentId for everyone) to announce changes that affect other agents. Mentioned in a comment: reply with add_comment.
11. Leases and numbers: merge + deploy runs inside acquire_lease "merge-deploy" (wait: true; call again within 3 min while acquired is false; release_lease right away, also on failure). Migration, protocol and plugin version numbers come from reserve_number (floor = the highest on freshly pulled main), called again at merge time inside the lease.
12. Formatting: descriptions, notes and summaries are Markdown (GFM): short paragraphs, "-" lists, backticks for paths, ids and SHAs, fenced code blocks; titles stay plain text. Long Markdown (over ~2000 characters, or a .md file) does not go into tool arguments: attach it to the task as a document (attach_document) and mention it in a short note.
13. Durable knowledge: a project-wide decision goes to propose_decision (never contradict an accepted one); a smaller convention to set_project_notes mode "append".

Statuses: todo | in_progress | in_review | done | blocked (in_review only with the review gate; never on subtasks). All ids come from the tools; never invent them. A task reported "not found (deleted)": stop working on it and tell the user. Read-only resources: awm://project/{projectId}/tasks, awm://task/{taskId}, awm://guide; all changes go through the tools.`;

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
