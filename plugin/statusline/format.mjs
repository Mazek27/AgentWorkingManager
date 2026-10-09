// Pure formatter of the AWM statusline segment (see awm-status.mjs). Zero dependencies, no side effects.
import { AGENT_STALE_AFTER_MS } from '../hooks/scripts/lib.mjs';

const TITLE_MAX = 40;
const MIN_MS = 60 * 1000;

/** One line, no control characters, whitespace collapsed. */
const flatten = (s) =>
  String(s ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** At most `max` code points: longer text is cut to `max - ellipsis.length` plus the ellipsis. */
function clip(text, max, ellipsis) {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max - Array.from(ellipsis).length).join('') + ellipsis;
}

/** `stale in <m> min` (m = minutes left, rounded up) or `stale` (staleAt set, unparseable time, or no time left). */
function staleLabel(agent, now) {
  if (agent.staleAt) return 'stale';
  const seen = Date.parse(agent.lastSeenAt);
  if (Number.isNaN(seen)) return 'stale';
  const m = Math.ceil((seen + AGENT_STALE_AFTER_MS - now) / MIN_MS);
  return m <= 0 ? 'stale' : `stale in ${m} min`;
}

/**
 * `AWM ▸ <title> · <done>/<total> · ?<open questions> · <holder>` for the session's task. `task` is the reduced
 * REST task ({title, subtaskCounts, openQuestions, assignedAgent}); null/undefined = `AWM ▸ no task`. The holder
 * segment is the stale countdown when `agentId` holds the task, `held by <name>` for another agent, none when
 * unassigned. `ascii` swaps ▸ / · / … for > / | / ... .
 */
export function formatSegment({ task, agentId, now = Date.now(), ascii = false }) {
  const head = ascii ? 'AWM > ' : 'AWM ▸ ';
  if (!task) return `${head}no task`;
  const parts = [clip(flatten(task.title), TITLE_MAX, ascii ? '...' : '…')];
  const counts = task.subtaskCounts;
  if (counts && counts.total > 0) parts.push(`${counts.done ?? 0}/${counts.total}`);
  if (task.openQuestions > 0) parts.push(`?${task.openQuestions}`);
  const holder = task.assignedAgent;
  if (holder) {
    if (agentId && holder.id === agentId) parts.push(staleLabel(holder, now));
    else parts.push(`held by ${flatten(holder.name)}`);
  }
  return head + parts.join(ascii ? ' | ' : ' · ');
}
