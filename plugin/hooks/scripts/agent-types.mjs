// Subagent types that subagent-lifecycle treats specially (dependency-free, imported by the hook and its tests).
// A Claude Code `agent_type` / `subagent_type` is the agent's name: `general-purpose`, `Explore`, ... for built-ins and
// `<plugin>:<name>` for plugin agents (`awm:inbox-digest`). Matching is case-insensitive and tolerant of the prefix:
// `inbox-digest`, `awm:inbox-digest` and `plugin:awm:inbox-digest` all match; `other:inbox-digest` does not.
// Observed live (Claude Code 2.1.299): hooks get `awm:inbox-digest` / `awm:test-runner`, as in the subagent's meta `agentType`.

/**
 * Lightweight AWM plugin agents: SubagentStart creates no subtask and registers no agent for them.
 * - `awm:inbox-digest` reads the parent agent's inbox, so it is told to use the PARENT's agentId.
 * - `awm:test-runner` gets no board entry at all (its result goes back to the parent, which reports it).
 * - `awm:board-review` comments on the board as the PARENT agent (its notes and message are not a step of a task).
 * - `awm:reviewer` files its findings (awm-review.mjs apply) as the PARENT agent; it has no AWM tools of its own.
 */
export const LIGHT_AGENT_TYPES = Object.freeze([
  'awm:inbox-digest',
  'awm:test-runner',
  'awm:board-review',
  'awm:reviewer',
]);

/**
 * Delegate agents: always started with an `AWM-Delegate:` first line naming their AWM task (their agent definitions
 * say so). When SubagentStart cannot match such a start to its Agent call, it must not invent a subtask on the
 * session's task; the subagent reads its task from its own prompt instead.
 */
export const DELEGATE_AGENT_TYPES = Object.freeze(['awm:implementer', 'awm:orchestrator', 'awm:researcher']);

/** The light agent that works with the parent's agentId (the inbox belongs to the parent). */
export const INBOX_DIGEST_AGENT_TYPE = 'awm:inbox-digest';

/** The light agent that reviews the board as the parent agent (`get_board_review`, notes, one message). */
export const BOARD_REVIEW_AGENT_TYPE = 'awm:board-review';

/** The light agent that reviews a task's diff and files the findings as the parent agent. */
export const REVIEWER_AGENT_TYPE = 'awm:reviewer';

/**
 * Built-in agent types without MCP tools: SubagentStart still records their subtask and report, but gives them no
 * AWM instruction line (they cannot call add_note / add_links).
 */
export const TOOLLESS_AGENT_TYPES = Object.freeze(['claude-code-guide', 'statusline-setup']);

/** `{plugin, name}` of an agent type, lower-cased; plugin '' for a bare name. */
function parse(type) {
  const parts = String(type || '')
    .trim()
    .toLowerCase()
    .split(':')
    .map((p) => p.trim())
    .filter(Boolean);
  const name = parts.pop() || '';
  return { prefix: parts, name };
}

/** True when `type` names the plugin agent `canonical` (`awm:<name>`), with or without the `awm:` prefix. */
export function sameAgentType(type, canonical) {
  const a = parse(type);
  const b = parse(canonical);
  if (!a.name || a.name !== b.name) return false;
  if (a.prefix.length === 0 || b.prefix.length === 0) return true;
  // `plugin:awm:x` or `awm:x`: the canonical plugin name must be one of the prefix segments.
  return b.prefix.every((seg) => a.prefix.includes(seg));
}

/** The canonical light agent type (`awm:inbox-digest` / `awm:test-runner`) that `type` names, else null. */
export function lightAgentType(type) {
  return LIGHT_AGENT_TYPES.find((t) => sameAgentType(type, t)) || null;
}

/** True when `type` names a delegate agent (`awm:implementer` / `awm:orchestrator`), tolerant like lightAgentType. */
export function isDelegateAgentType(type) {
  return DELEGATE_AGENT_TYPES.some((t) => sameAgentType(type, t));
}

/** Default for `inboxDigestMin` in .claude/awm.json: more unread messages than this suggest the digest agent. */
export const INBOX_DIGEST_DEFAULT_MIN = 10;

/**
 * What to do about `unread` AWM messages: the plain `read_messages` advice, or (more than `threshold` unread;
 * threshold 0 = never) spawn the `awm:inbox-digest` subagent so the messages stay out of the main context.
 * An agent without a current task (`taskId` empty) always gets the plain advice: the digest needs a task to judge
 * what matters, and a spawn for messages about other work wastes a subagent (AWM-559). `taskId` goes into
 * the sentence (`agentId` is accepted but never put in it); `kind` (e.g. "direct") is the read_messages kind filter to name in the plain advice (omitted: no
 * filter, for an older server without kinds).
 */
export function inboxAdvice(unread, threshold, agentId, taskId, kind) {
  if (!taskId || !(threshold > 0) || !(unread > threshold))
    return kind ? `Call read_messages with kind "${kind}" and act on them` : 'Call read_messages and act on them';
  // Never the credential: protocol rule 1 forbids it in prompts, and the SubagentStart hook hands the digest agent the
  // parent's identity itself (AWM-545), so the prompt names only the task.
  const ids = `current task #${taskId} (plus branch and key paths)`;
  return `Do not read them yourself: spawn the ${INBOX_DIGEST_AGENT_TYPE} subagent (Agent tool, subagent_type "${INBOX_DIGEST_AGENT_TYPE}") with ${ids} in the prompt (no agentId or credential: the hook supplies your identity), then act on its digest (it marks your whole inbox read)`;
}

/** True for an agent type without AWM tools (exact built-in name, case-insensitive). */
export function isToollessAgentType(type) {
  const t = String(type || '')
    .trim()
    .toLowerCase();
  return TOOLLESS_AGENT_TYPES.includes(t);
}
