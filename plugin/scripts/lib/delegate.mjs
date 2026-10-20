// Pure logic of awm-delegate.mjs (/awm:awm-delegate): the AWM header of a delegated subagent's prompt. The header's
// first line is the delegation marker the SubagentStart hook reads (hooks/scripts/delegate-marker.mjs).
import {
  AGENT_ROLES,
  delegateMarker,
  normalizeRole,
  parseDelegateMarker,
} from '../../hooks/scripts/delegate-marker.mjs';

export { AGENT_ROLES, delegateMarker, normalizeRole, parseDelegateMarker };

/** What each role is asked to do (one line in the header). */
export const ROLE_DUTY = {
  planner:
    'plan the work: break it down into subtasks (add_subtasks) and record decisions; write code only if the brief asks for it',
  implementer: 'implement the brief: change the code, run the tests, commit',
  reviewer:
    'review the changes named in the brief and report findings; do not edit files unless the brief asks for fixes',
  other: 'do what the brief asks',
};

/** The subtask models the board knows (SUBTASK_MODELS in @awm/shared). */
export const SUBTASK_MODELS = ['opus', 'sonnet', 'haiku'];

const clean = (text) =>
  String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
const quoted = (text) => `"${clean(text).replace(/"/g, "'")}"`;

/**
 * The AWM header of a delegated subagent's prompt (Markdown-ish plain text, LF line ends): the marker line, who the
 * subagent is, and how it reports on the board. `task` = `{id, title}`; `subtask` = `{id, title}` or null (the
 * subagent then works on the whole task as its own; with `model` set, the scope line names it as `(model sonnet)` so the
 * caller launches the subagent on that model); `role` must be one of AGENT_ROLES; `project` = the AWM project name (for
 * the register_agent fallback). The implementer role gets only the marker and the scope line (the
 * awm:implementer agent carries the rules) unless `full` is set (a general-purpose subagent). Throws Error on an invalid id or role.
 */
export function buildBrief({ task, subtask = null, role, project = '', full = false }) {
  const r = normalizeRole(role);
  if (!r) throw new Error(`invalid role: ${role} (one of ${AGENT_ROLES.join(', ')})`);
  const marker = delegateMarker({ taskId: task.id, subtaskId: subtask ? subtask.id : null, role: r });
  const model = subtask && SUBTASK_MODELS.includes(subtask.model) ? ` (model ${subtask.model})` : '';
  const scope = subtask
    ? `step subtask #${subtask.id} ${quoted(subtask.title)}${model} of AWM task #${task.id} ${quoted(task.title)}`
    : `AWM task #${task.id} ${quoted(task.title)}`;
  if (r === 'implementer' && !full) {
    // The general rules live in the awm:implementer agent (plugin/agents/implementer.md): only the task part here.
    return [marker, '', `You are the implementer for ${scope}.`].join('\n');
  }
  const lines = [
    marker,
    '',
    `You are the ${r} for ${scope}. Your job: ${ROLE_DUTY[r]}.`,
    'Report on the AWM board (MCP server `awm`; call its tools by their bare names):',
    `- Identity: the AWM plugin registers you with role ${r} and tells you your agentId when you start. If it did not, call register_agent with a short name unique to you${
      project ? `, project ${quoted(project)}` : ''
    }, role "${r}" and the protocolVersion of your AWM instructions. Pass your agentId to every AWM call.`,
  ];
  if (subtask) {
    lines.push(
      `- Scope: work only on subtask ${subtask.id} of task ${task.id}. Record progress and decisions with add_note (subtaskId ${subtask.id}) and changed files with add_links (subtaskId ${subtask.id}; the plugin links your commits). Do not change the status of task ${task.id} or of other subtasks.`,
      `- Questions you cannot decide: ask_human on task ${task.id} (subtaskId ${subtask.id}), then wait_for_answer.`,
      `- Finish: update_subtask ${subtask.id} status "done" (or "blocked" with a note saying why), then end with a short report: what changed, the files, what is left. The plugin records your final message on the subtask.`,
    );
  } else {
    lines.push(
      `- Start: claim_task ${task.id}. Set each subtask "in_progress" before you work on it and "done" right after (update_subtask); add_subtasks when the plan grows. Do not claim or change other tasks.`,
      `- Commits: the plugin links them to task ${task.id}; call add_links yourself only when it says it did not.`,
      `- Questions you cannot decide: ask_human on task ${task.id}, then wait_for_answer.`,
      `- Finish: update_task ${task.id} status "done" (or "in_review" when the project requires review) with summary {changed, files, remaining}: that handoff is what the orchestrator reads. If you stop early, release_task ${task.id} with a note instead. End with a one-paragraph report.`,
    );
  }
  return lines.join('\n');
}

/**
 * The subtask `id` of `task` (`{id, title, model}`; `model` is null when unset or unknown), or null; throws Error when
 * the task has no such live subtask.
 */
export function pickSubtask(task, id) {
  if (!id) return null;
  const sub = (Array.isArray(task.subtasks) ? task.subtasks : []).find((s) => s && s.id === id);
  if (!sub) throw new Error(`subtask ${id} is not a subtask of task ${task.id}`);
  return { id: sub.id, title: sub.title, model: SUBTASK_MODELS.includes(sub.model) ? sub.model : null };
}
