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
export const SUBTASK_MODELS = ['fable', 'opus', 'sonnet', 'haiku'];

/** Fixed rules of every brief, the short implementer header included: paid in every subagent, keep it under 600 chars. */
export const AGENT_RULES = [
  'Tools: unless loaded, load them with ONE ToolSearch before your first call: `select:Monitor` plus claim_task, get_task, add_subtasks, update_subtask, add_note, add_links, ask_human, wait_for_answer, update_criterion, update_task, release_task, each AWM name with the prefix your deferred list shows (`mcp__plugin_awm_awm__` or `mcp__awm__`).',
  'In a worktree: write files with Write / Edit (no heredocs), do not `cd`, one simple command per call.',
  'To wait: start a background command and use its completion notice, not `sleep` or `pgrep -f`.',
].join('\n');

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
    return [marker, '', `You are the implementer for ${scope}.`, '', AGENT_RULES].join('\n');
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
  lines.push('', AGENT_RULES);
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

/** Cap on the inlined task description (characters). */
export const DESCRIPTION_CAP = 6000;
/** Cap on the inlined notes of one subtask (characters) in the task-level context block. */
export const NOTES_CAP = 300;
/** Cap on the notes of the step in a subtask-level context block. */
export const STEP_NOTES_CAP = 3000;

const cut = (text, cap, note = '') => (text.length > cap ? `${text.slice(0, cap).trimEnd()}${note}` : text);
const flat = (text) =>
  String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * The context block of a prompt (Markdown, LF), shared by awm-delegate and awm-orchestrate, so the subagent does not
 * re-read the task with get_task: task-level (no `subtaskId`) = title, description (capped), Definition of Done,
 * criteria (id, text, done), subtasks (id, status, estimate, model, title, first 300 chars of notes) and answered
 * questions; subtask-level = the step with its notes plus the task's criteria. `task` = the task detail
 * (`GET /api/tasks/:id`), `dod` = the project's `definitionOfDone` (`[{id, text}]`).
 */
export function formatContext(task, { dod = [], subtaskId = null } = {}) {
  const criteria = Array.isArray(task.criteria) ? task.criteria : [];
  const subtasks = Array.isArray(task.subtasks) ? task.subtasks : [];
  const out = [];
  const crit = () => {
    if (!criteria.length) return;
    out.push(
      '',
      '### Acceptance criteria',
      ...criteria.map((c) => `- ${c.id}: ${flat(c.text)} [${c.done ? 'done' : 'open'}]`),
    );
  };
  if (subtaskId) {
    const sub = subtasks.find((s) => s.id === subtaskId);
    if (sub) {
      out.push('## Context (do not re-read the task with get_task before starting)', '');
      out.push(
        `### Your step ${sub.id}: ${flat(sub.title)} (${sub.status}${sub.estimate != null ? `, estimate ${sub.estimate}` : ''}${sub.model ? `, model ${sub.model}` : ''})`,
      );
      const notes = String(sub.notes ?? '').trim();
      if (notes) out.push('', cut(notes, STEP_NOTES_CAP, '... (truncated)'));
    }
    crit();
    return out.join('\n');
  }
  out.push('## Context (do not re-read the task with get_task before starting)', '');
  out.push(`### Task ${task.id}: ${flat(task.title)}`);
  const desc = String(task.description ?? '').trim();
  if (desc) out.push('', cut(desc, DESCRIPTION_CAP, '\n... (truncated, get_task for the rest)'));
  if (Array.isArray(dod) && dod.length)
    out.push('', '### Definition of Done', ...dod.map((d) => `- ${d.id}: ${flat(d.text)}`));
  crit();
  if (subtasks.length) {
    out.push('', '### Subtasks (plan order)');
    for (const s of subtasks) {
      const bits = [
        s.status,
        s.estimate != null ? `estimate ${s.estimate}` : null,
        s.model ? `model ${s.model}` : null,
      ];
      const notes = flat(s.notes);
      out.push(
        `- ${s.id} [${bits.filter(Boolean).join(', ')}] ${flat(s.title)}${notes ? ` - notes: ${cut(notes, NOTES_CAP, '...')}` : ''}`,
      );
    }
  }
  const answered = (Array.isArray(task.questions) ? task.questions : []).filter((q) => q && q.answer);
  if (answered.length) {
    out.push('', '### Answered questions');
    for (const q of answered) out.push(`- ${flat(q.question)} -> ${flat(q.answer)}`);
  }
  return out.join('\n');
}
