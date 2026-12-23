// UserPromptSubmit: one compact line per prompt telling Claude which AWM agent it is and what its current task
// and step are. The identity part only on the first prompt, after a compaction (session-start clears
// `identityShown`) and when the agent, task or step changed; otherwise the task / step sentence alone, or nothing
// without a task (just who it is when it has none: the "no task claimed" reminder moved to the session's first
// Edit / Write, see pretool-reminder.mjs), plus unread direct messages (to the agent or from a human, with the
// read_messages advice). Unread agent broadcasts add one informational digest line, once per newest broadcast, and
// are then marked read when no direct message is waiting. Registers the session's agent when it has none yet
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
  broadcastDigest,
  controlLine,
  emit,
  ensureRegistered,
  FINISHED_STATUSES,
  heartbeatControl,
  inbox,
  inboxSummary,
  loadState,
  main,
  rememberControl,
  saveState,
  settleBroadcasts,
  undeliveredAnswers,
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

const stepOf = (task) =>
  (Array.isArray(task?.subtasks) ? task.subtasks : []).find((s) => s && s.status === 'in_progress');

/** `Current task #T '<title>' [status]; step in progress: '<subtask>'. ...` */
function taskSentence(task) {
  const title = task.title ? ` '${clip(task.title, TITLE_MAX)}'` : '';
  const status = task.status ? ` [${task.status}]` : '';
  const subs = Array.isArray(task.subtasks) ? task.subtasks : [];
  const step = stepOf(task);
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
  const identityKey = `${reg.agentId}|${current?.id ?? ''}|${stepOf(current)?.id ?? ''}`;
  const changed = state.identityShown !== identityKey;
  if (changed) saveState(sessionId, { identityShown: identityKey });
  let text = '';
  if (changed)
    text = current
      ? `AWM: you are ${who} (agentId ${reg.agentId}). ${taskSentence(current)}`
      : `AWM: you are ${who} (agentId ${reg.agentId}${project}).`;
  else if (current) text = `AWM: ${taskSentence(current)}`;
  const addLine = (line) => {
    text = text ? `${text}\n${line}` : line;
  };
  // Direct messages (to this agent or from a human) get the read_messages advice; agent broadcasts only a digest.
  const sum = !reg.result && reg.agentId === state.agentId ? inboxSummary(box) : null;
  const unread = reg.result ? reg.result.unreadMessages : sum ? sum.unreadDirect : 0;
  if (unread > 0) {
    const kind = sum && !sum.legacy ? 'direct' : undefined;
    const advice = inboxAdvice(
      unread,
      inboxDigestMin(input.cwd || process.cwd()),
      agentCredentialOf(reg.agentId),
      current ? current.id : null,
      kind,
    );
    const what = kind ? 'unread direct AWM message(s)' : 'unread AWM message(s)';
    const note = advice.startsWith('Call')
      ? `${unread} ${what}: read_messages${kind ? ` kind "${kind}"` : ''}.`
      : `${unread} ${what}. ${advice}.`;
    text = text ? `${text} ${note}` : `AWM: ${note}`;
  }
  // Once per newest broadcast; settleBroadcasts marks them read when no direct message is waiting.
  const digest = broadcastDigest(sum);
  if (digest) {
    if (sum.latestBroadcast.id !== state.broadcastDigestId) addLine(`AWM: ${digest}`);
    await settleBroadcasts(sessionId, state.agentId, sum);
  }

  // Answers of the human to this agent's questions, once (also see the Stop hook).
  if (reg.agentId === state.agentId) {
    const answers = await undeliveredAnswers(sessionId, state);
    if (answers) addLine(answers);
  }

  // A hook's register call got a new secret (the board rotated it): the model still holds the old credential.
  if (loadState(sessionId).credentialChanged) {
    text = `AWM: your agent credential changed (the board issued a new secret; the old one no longer works): pass agentId ${agentCredentialOf(reg.agentId)} in every AWM call from now on and never share it.${text ? `\n${text}` : ''}`;
    saveState(sessionId, { credentialChanged: null });
  }

  const control = reg.agentId === state.agentId ? heartbeatControl(state.agentId) : undefined;
  if (control !== undefined) rememberControl(sessionId, state.agentId, control);
  if (control) text = text ? `${controlLine(control)}\n${text}` : controlLine(control);

  if (!text) return;
  const out = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } };
  if (reg.status === 'registered')
    out.systemMessage = `AWM: registered as ${reg.agentName} · project ${reg.result.projectName}`;
  emit(out);
});
