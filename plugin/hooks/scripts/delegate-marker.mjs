// The delegation marker of /awm:awm-delegate: one prompt line `AWM-Delegate: task=<id> [subtask=<id>] [role=<role>]`
// that tells the SubagentStart hook which AWM task (or subtask) the subagent works on and which role it registers
// with. Pure and dependency-free: used by subagent-lifecycle.mjs and by plugin/scripts/lib/delegate.mjs.

/** Agent roles the server accepts on register_agent (AGENT_ROLES in @awm/shared; CONTRACT "Agent roles"). */
export const AGENT_ROLES = ['planner', 'implementer', 'reviewer', 'other'];

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MARKER_RE = /^[ \t>*-]*AWM-Delegate:[ \t]*(.*)$/im;

/** `value` when it is a known role (case-insensitive, trimmed), else null. */
export function normalizeRole(value) {
  let role = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (role === 'researcher') role = 'other'; // awm:researcher: the board has no researcher role
  return AGENT_ROLES.includes(role) ? role : null;
}

/** Whether `line` is a delegation marker line (the subtask title must skip it). */
export const isDelegateMarkerLine = (line) => MARKER_RE.test(String(line));

/**
 * The marker line for `{taskId, subtaskId?, role?}`. Throws on an invalid id or role (the skill's script reports it
 * as a usage error).
 */
export function delegateMarker({ taskId, subtaskId, role }) {
  if (!ID_RE.test(String(taskId || ''))) throw new Error(`invalid task id: ${taskId}`);
  const parts = [`task=${taskId}`];
  if (subtaskId !== undefined && subtaskId !== null && subtaskId !== '') {
    if (!ID_RE.test(String(subtaskId))) throw new Error(`invalid subtask id: ${subtaskId}`);
    parts.push(`subtask=${subtaskId}`);
  }
  if (role !== undefined && role !== null && role !== '') {
    const r = normalizeRole(role);
    if (!r) throw new Error(`invalid role: ${role} (one of ${AGENT_ROLES.join(', ')})`);
    parts.push(`role=${r}`);
  }
  return `AWM-Delegate: ${parts.join(' ')}`;
}

/**
 * The first marker line in `text` as `{taskId, subtaskId, role}` (`subtaskId` / `role` null when absent or invalid),
 * or null when there is no marker or it names no valid task id. Never throws.
 */
export function parseDelegateMarker(text) {
  if (typeof text !== 'string' || !text) return null;
  const m = MARKER_RE.exec(text);
  if (!m) return null;
  const fields = {};
  for (const token of m[1].split(/\s+/)) {
    const eq = token.indexOf('=');
    if (eq <= 0) continue;
    const key = token.slice(0, eq).toLowerCase();
    if (!(key in fields)) fields[key] = token.slice(eq + 1).replace(/[`'".,;]+$/, '');
  }
  if (!ID_RE.test(fields.task || '')) return null;
  return {
    taskId: fields.task,
    subtaskId: ID_RE.test(fields.subtask || '') ? fields.subtask : null,
    role: normalizeRole(fields.role),
  };
}
