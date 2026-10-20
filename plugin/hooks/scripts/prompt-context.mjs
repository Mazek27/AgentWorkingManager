// UserPromptSubmit: one compact line per prompt telling Claude which AWM agent it is and what its current task
// and step are (or that it has none), plus unread messages. Registers the session's agent when it has none yet
// (server down at session start, plugin installed mid-session). The heartbeat, the task and the inbox are
// read in parallel; silent when the server is unreachable or there is no agent. A paused / stopping agent (the
// heartbeat answer, CONTRACT "Agent pause and stop") gets the PAUSED / STOP line first. When a hook's register call
// replaced the stored secret (`credentialChanged`), the line names the new credential once.
import { inboxAdvice } from './agent-types.mjs';
import {
  ApiError,
  agentCredentialOf,
  agentLiveness,
  api,
  controlLine,
  emit,
  ensureRegistered,
  FINISHED_STATUSES,
  heartbeatControl,
  inbox,
  loadState,
  main,
  rememberControl,
  saveState,
} from './lib.mjs';
import { inboxDigestMin } from './settings.mjs';

const TITLE_MAX = 80;
const STEP_MAX = 60;

const clip = (text, max) => {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** The current task when it is still open and not held by another agent; forgets a deleted or finished (done / in review) one. */
function currentTask(sessionId, state, task, agentId) {
  if (task === 'gone' || (task && FINISHED_STATUSES.includes(task.status))) {
    saveState(sessionId, { taskId: null, taskTitle: null, lastRemindedAt: null });
    return null;
  }
  // Unreadable (server hiccup): trust the session state.
  if (!task) return state.taskId ? { id: state.taskId, title: state.taskTitle || '' } : null;
  if (task.archivedAt || (task.assignedAgentId && task.assignedAgentId !== agentId)) return null;
  return task;
}

/** `Current task #T '<title>' [status]; step in progress: '<subtask>'. ...` */
function taskSentence(task) {
  const title = task.title ? ` '${clip(task.title, TITLE_MAX)}'` : '';
  const status = task.status ? ` [${task.status}]` : '';
  const subs = Array.isArray(task.subtasks) ? task.subtasks : [];
  const step = subs.find((s) => s && s.status === 'in_progress');
  let stepPart = '';
  if (step) stepPart = `; step in progress: '${clip(step.title, STEP_MAX)}'`;
  else if (subs.some((s) => s && (s.status === 'todo' || s.status === 'blocked'))) stepPart = '; no step in progress';
  return `Current task #${task.id}${title}${status}${stepPart}. Keep subtask statuses current.`;
}

await main(async (input) => {
  const sessionId = input.session_id;
  if (!sessionId) return;
  const state = loadState(sessionId);
  const taskReq = state.taskId
    ? api(`/api/tasks/${encodeURIComponent(state.taskId)}`).catch((err) =>
        err instanceof ApiError && err.status === 404 ? 'gone' : null,
      )
    : null;
  const [live, task, box] = await Promise.all([
    agentLiveness(state.agentId),
    taskReq,
    state.agentId ? inbox(state.agentId).catch(() => null) : null,
  ]);
  const reg = await ensureRegistered(input, state, { liveness: live });
  if (reg.status === 'unreachable' || !reg.agentId) return;

  const who = reg.agentName ? `agent "${reg.agentName}"` : 'agent';
  const project = reg.projectId ? `, projectId ${reg.projectId}` : '';
  const current = currentTask(sessionId, state, task, reg.agentId);
  let text = current
    ? `AWM: you are ${who} (agentId ${reg.agentId}). ${taskSentence(current)}`
    : `AWM: you are ${who} (agentId ${reg.agentId}${project}); no task claimed — claim_task or create_task (/awm:awm-plan) before changing code.`;
  const unread = reg.result ? reg.result.unreadMessages : reg.agentId === state.agentId && box ? box.unread : 0;
  if (unread > 0) {
    const advice = inboxAdvice(
      unread,
      inboxDigestMin(input.cwd || process.cwd()),
      agentCredentialOf(reg.agentId),
      current ? current.id : null,
    );
    text += advice.startsWith('Call')
      ? ` ${unread} unread AWM message(s): read_messages.`
      : ` ${unread} unread AWM message(s). ${advice}.`;
  }

  // A hook's register call got a new secret (the board rotated it): the model still holds the old credential.
  if (loadState(sessionId).credentialChanged) {
    text = `AWM: your agent credential changed (the board issued a new secret; the old one no longer works): pass agentId ${agentCredentialOf(reg.agentId)} in every AWM call from now on and never share it.\n${text}`;
    saveState(sessionId, { credentialChanged: null });
  }

  const control = reg.agentId === state.agentId ? heartbeatControl(state.agentId) : undefined;
  if (control !== undefined) rememberControl(sessionId, state.agentId, control);
  if (control) text = `${controlLine(control)}\n${text}`;

  const out = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } };
  if (reg.status === 'registered')
    out.systemMessage = `AWM: registered as ${reg.agentName} · project ${reg.result.projectName}`;
  emit(out);
});
