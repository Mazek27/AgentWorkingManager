// Stop: heartbeat the session's agent; nudge (once per newest unread direct message) when the agent has unread
// direct AWM messages (addressed to it or from a human; agent broadcasts never block); task reminders only for a
// current task assigned to this session's agent (never another agent's ticket it merely read); if every subtask of the current in_progress task is done, ask once per task for the handoff
// (update_task done + summary; plus the DoD ids green tests evidenced, dodEvidence from test-result); otherwise,
// if the task has gone quiet, ask Claude (once per 30 min) to update it. No task reminder while the task has open
// questions (waiting on a human). After a finished task (versionCheckDue, set by capture-state) compare the plugin/server versions and, once per distinct change,
// ask for the awm-update skill. When a finished task's handoff left open follow-ups (followUpsDue, set by
// capture-state), ask once per task to file them as unassigned board tasks with one create_tasks call.
// Reasons share one block. In the main session the transcript lines since the last Stop are digested (read only,
// lib/transcript-digest.mjs): the quiet-task reminder then fires only after edits or commits without an AWM call
// and names the files and the current step (edits outside the work tree, e.g. the scratchpad, do not count), edits without an in_progress subtask get a reminder once per task,
// and the handoff reminder mentions edits made after the last commit. No digest (no transcript, a subagent, a read
// error) keeps the time-only rules. Pause / stop (CONTRACT "Agent pause and stop", from the heartbeat answer): a
// paused agent gets no reminders (it may idle); on a stop request the hook releases the agent's open tasks with a
// note, acknowledges the request (POST /api/agents/:id/stop-ack) and never blocks.

import { inboxAdvice } from './agent-types.mjs';
import { headSha, isDirty, openReviewSubtasks, reviewGateState } from './gates.mjs';
import { clearRunning, flushAll } from './lib/tool-trace.mjs';
import { digest, fileList } from './lib/transcript-digest.mjs';
import {
  ApiError,
  agentCredentialOf,
  agentHeaders,
  agentLiveness,
  api,
  debug,
  emit,
  FINISHED_STATUSES,
  gitRevParse,
  heartbeatControl,
  inbox,
  inboxSummary,
  installedPluginVersion,
  isUnknownAgent,
  loadState,
  loadSubagent,
  main,
  messagePreview,
  metaFromSettled,
  plainAgentId,
  pluginVersion,
  pruneLocks,
  readTurn,
  rememberControl,
  saveState,
  undeliveredAnswers,
  versionChanges,
} from './lib.mjs';
import { inboxDigestMin, loadSettings } from './settings.mjs';

const STALE_MS = 10 * 60 * 1000; // default; .claude/awm.json staleReminderMin overrides it
const REMIND_EVERY_MS = 30 * 60 * 1000;

// Rows not written by the working agent (server sweep, the human answering its question); they must not
// reset the quiet timer. (message.posted rows have no taskId, so they never appear in a task's activity.)
const SERVER_ROWS = new Set(['task.orphaned', 'question.answered']);

const age = (iso, now) => {
  const t = Date.parse(iso || '');
  return Number.isNaN(t) ? Infinity : now - t;
};

/**
 * Sentence about unread direct messages (addressed to the agent or from a human), or '' (no agent, none unread,
 * already nudged for this newest direct message). Agent broadcasts alone never block: the prompt context shows them
 * as a one-line digest. An older server's summary is classified by its newest message (`inboxSummary`).
 */
async function inboxReason(sessionId, state, cwd) {
  if (!state.agentId) return '';
  let sum;
  try {
    sum = inboxSummary(await inbox(state.agentId));
  } catch (err) {
    if (isUnknownAgent(err)) saveState(sessionId, { agentId: null, inboxNotifiedId: null });
    return '';
  }
  const latest = sum ? sum.latestDirect : null;
  if (!sum || !(sum.unreadDirect > 0) || !latest || latest.id === state.inboxNotifiedId) return '';
  saveState(sessionId, { inboxNotifiedId: latest.id });
  const n = sum.unreadDirect;
  const advice = inboxAdvice(
    n,
    inboxDigestMin(cwd),
    agentCredentialOf(state.agentId),
    state.taskId,
    sum.legacy ? undefined : 'direct',
  );
  const what = sum.legacy ? 'unread message(s)' : 'unread direct message(s)';
  return `AWM: ${n} ${what} (latest from ${messagePreview(latest)}). ${advice}, then stop.`;
}

/**
 * The current task when it is in_progress, held by this session's agent and not waiting on a human, else null.
 * A task assigned to another agent (or to none) is never "mine", however it became current (a coordinator reading
 * or noting a child ticket owned by a live orchestrator subagent): no reminder about it. Forgets a deleted task and
 * clears the current task once it is done or in review (finished elsewhere, e.g. in the web UI), recording it as
 * `lastFinishedTask` for push-gate like capture-state does. Inside a subagent the session state is left alone
 * (the current task belongs to the orchestrating session).
 */
async function currentTask(sessionId, state, inSubagent) {
  if (!state.taskId) return null;
  let task;
  try {
    task = await api(`/api/tasks/${encodeURIComponent(state.taskId)}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404 && !inSubagent)
      saveState(sessionId, { taskId: null, taskTitle: null });
    return null;
  }
  if (!task) return null;
  if (FINISHED_STATUSES.includes(task.status)) {
    if (!inSubagent) {
      const finished = { id: task.id, title: task.title, at: new Date().toISOString() };
      saveState(sessionId, { taskId: null, taskTitle: null, lastRemindedAt: null, lastFinishedTask: finished });
    }
    return null;
  }
  if (task.status !== 'in_progress') return null;
  if (state.agentId && task.assignedAgentId !== plainAgentId(state.agentId)) return null; // someone else's task
  if (task.openQuestions > 0) return null; // legitimately waiting on a human answer
  return task;
}

/** Sentence asking for the handoff when every subtask is done but the task is still open (once per task), or ''. */
function handoffReason(sessionId, state, task, turn = null, cwd = process.cwd()) {
  const c = task.subtaskCounts;
  if (!c || !(c.total > 0) || c.done !== c.total) return '';
  if (state.handoffRemindedTaskId === task.id) return '';
  saveState(sessionId, { handoffRemindedTaskId: task.id, taskTitle: task.title });
  return (
    `AWM: all ${c.total} subtasks of task #${task.id} '${task.title}' are done but the task is still in_progress. ` +
    'If it is finished, call update_task status "done" with summary {changed, files, remaining} (and dodConfirmed for the ' +
    'Definition-of-Done items you verified; status "in_review" instead of "done" when the project requires review); ' +
    `otherwise add_subtasks for the remaining work. Then stop.${testEvidence(state, task.id)}${uncommitted(turn)}${reviewHint(state, task, cwd)}`
  );
}

/**
 * ` The project's review gate is on: run /awm:awm-review first (state: <s>), ...` when the cached gates require the
 * second-model review and the task's recorded review is not ok; '' otherwise (no gates, git unavailable: fail-open).
 */
function reviewHint(state, task, cwd) {
  try {
    const gates = state.gates;
    if (!gates || gates.enabled !== true || !gates.review || gates.review.enabled !== true) return '';
    let sha = null;
    let dirty = false;
    try {
      sha = headSha(cwd);
      dirty = isDirty(cwd);
    } catch {
      sha = null;
    }
    const record = task.gateCheck ? task.gateCheck.review : null;
    const rs = reviewGateState(gates.review, record, openReviewSubtasks(task), sha, dirty);
    if (rs.state === 'ok') return '';
    if (rs.problem) return ` Do not finish the task: ${rs.problem} (state: ${rs.state}).`;
    const on = rs.model ? ` on model ${rs.model}` : '';
    return ` The project's review gate is on: run /awm:awm-review${on} first (state: ${rs.state}), fix the review: subtasks, then write the handoff.`;
  } catch {
    return '';
  }
}

/** ` Uncommitted edits this turn (a, b): commit them or list them in remaining.` from the digest, or ''. */
function uncommitted(turn) {
  if (!turn || turn.uncommittedEdits.length === 0) return '';
  return ` Uncommitted edits this turn (${fileList(turn.uncommittedEdits, turn.cwd)}): commit them or list them in remaining.`;
}

/** The task's in_progress subtask, or null. */
const currentStep = (task) =>
  (Array.isArray(task.subtasks) ? task.subtasks.find((s) => s && s.status === 'in_progress') : null) || null;

/**
 * Sentence when the turn edited files but the task has no in_progress subtask and no TodoWrite ran (once per
 * task, noStepRemindedTaskId), or ''. Needs the digest.
 */
function noStepReason(sessionId, state, task, turn) {
  if (!turn || turn.edits.length === 0 || turn.todoWrites > 0) return '';
  if (!Array.isArray(task.subtasks) || currentStep(task)) return '';
  if (state.noStepRemindedTaskId === task.id) return '';
  saveState(sessionId, { noStepRemindedTaskId: task.id, taskTitle: task.title });
  return (
    `AWM: you edited files this turn (${fileList(turn.edits, turn.cwd)}) on task #${task.id} '${task.title}' but none of ` +
    'its subtasks is in_progress. Set the step you are working on to in_progress with update_subtask (or add_subtasks ' +
    'if it is missing), then stop.'
  );
}

/** ` Test evidence: <summary> at <at>; confirm #a, #b in dodConfirmed.` from test-result's dodEvidence, or ''. */
function testEvidence(state, taskId) {
  const e = state.dodEvidence && typeof state.dodEvidence === 'object' ? state.dodEvidence[taskId] : null;
  const ids = e && Array.isArray(e.itemIds) ? e.itemIds.filter((id) => typeof id === 'string' && id) : [];
  if (ids.length === 0) return '';
  return ` Test evidence: ${e.summary} at ${e.at}; confirm ${ids.map((id) => `#${id}`).join(', ')} in dodConfirmed.`;
}

/** Sentence about the quiet in_progress task, or '' (also for staleMs 0: no quiet-task reminder). */
function staleReason(sessionId, state, task, staleMs = STALE_MS, turn = null) {
  if (!(staleMs > 0)) return '';
  // With a digest: only after real work (edits or commits) in a turn that made no AWM call.
  if (turn && ((turn.edits.length === 0 && turn.bashCommits === 0) || turn.awmCalls.length > 0)) return '';
  const now = Date.now();
  const rows = Array.isArray(task.activity) ? task.activity.filter((a) => a && !SERVER_ROWS.has(a.type)) : [];
  const lastActivity = (rows[0] && rows[0].createdAt) || task.updatedAt;
  const quietMs = age(lastActivity, now);
  if (quietMs < staleMs) return '';
  if (age(state.lastRemindedAt, now) < REMIND_EVERY_MS) return '';

  saveState(sessionId, { lastRemindedAt: new Date(now).toISOString(), taskTitle: task.title });
  const minutes = Number.isFinite(quietMs) ? Math.floor(quietMs / 60000) : '?';
  const step = currentStep(task);
  const work = turn
    ? (turn.edits.length > 0 ? ` This turn edited ${fileList(turn.edits, turn.cwd)}.` : '') +
      (turn.bashCommits > 0 ? ` This turn made ${turn.bashCommits} commit(s).` : '') +
      (step ? ` Current step: '${step.title}'.` : '')
    : '';
  return (
    `AWM: task #${task.id} '${task.title}' is in_progress with no update for ${minutes} min.${work} ` +
    'Call update_subtask / add_note with current progress (and update_task status done + summary {changed, files, remaining} if finished; status in_review instead of done when the project requires review), then stop.'
  );
}

/**
 * Sentence asking for the awm-update skill when a task was finished since the last Stop and the versions
 * drifted (newer installed plugin, protocol mismatch, server redeployed), once per distinct drift; else ''.
 */
async function versionReason(sessionId, state, cwd) {
  if (!state.versionCheckDue) return '';
  saveState(sessionId, { versionCheckDue: null });
  const [metaRes] = await Promise.allSettled([api('/api/meta')]);
  const changes = versionChanges({
    running: pluginVersion(),
    installed: installedPluginVersion(cwd),
    meta: metaFromSettled(metaRes),
    baseline: state.versionBaseline || null,
  });
  if (changes.length === 0) return '';
  const key = changes.join('; ');
  if (key === state.versionNotifiedKey) return '';
  saveState(sessionId, { versionNotifiedKey: key });
  return (
    `AWM: versions changed (${key}). Run the awm-update skill (/awm:awm-update): tell the user what changed and ` +
    'what to do, and refresh how you use AWM. Then stop.'
  );
}

/** The task reason: the handoff request first, else the no-step reminder, else the quiet-task reminder, or ''. */
async function taskReason(sessionId, state, staleMs, inSubagent, turn, cwd) {
  const task = await currentTask(sessionId, state, inSubagent);
  if (!task) return '';
  return (
    handoffReason(sessionId, state, task, turn, cwd) ||
    noStepReason(sessionId, state, task, turn) ||
    staleReason(sessionId, state, task, staleMs, turn)
  );
}

/** The work tree's top level for `cwd` (git), else `cwd` itself, without trailing separators. */
function workTreeRoot(cwd) {
  const top = String(gitRevParse(cwd) || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)[1];
  return String(top || cwd || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
}

/**
 * Only the files inside the work tree `root`: relative paths count as inside; absolute ones outside it (the session
 * scratchpad, /tmp, ~/.claude) are not work on the task and never trigger a task reminder.
 */
function repoFiles(files, root) {
  if (!root) return files;
  return files.filter((f) => {
    const p = String(f).replace(/\\/g, '/');
    if (!/^(?:[A-Za-z]:)?\//.test(p)) return true;
    return p === root || p.startsWith(`${root}/`);
  });
}

/**
 * Digest of the main-session transcript lines since the last Stop (`transcriptOffset` in session state, reset for
 * another transcript file), plus `cwd`; null in a subagent, without a transcript or on any read error. Edits
 * outside the work tree of `cwd` are dropped (repoFiles).
 */
function turnDigest(sessionId, state, input, cwd) {
  if (input.agent_id || typeof input.transcript_path !== 'string' || !input.transcript_path) return null;
  try {
    const sameFile = state.transcriptPath === input.transcript_path;
    const turn = readTurn(input.transcript_path, sameFile ? state.transcriptOffset : 0);
    if (!turn) return null;
    saveState(sessionId, { transcriptPath: input.transcript_path, transcriptOffset: turn.offset });
    const d = digest(turn.lines);
    if (d.edits.length > 0 || d.uncommittedEdits.length > 0) {
      const root = workTreeRoot(cwd);
      d.edits = repoFiles(d.edits, root);
      d.uncommittedEdits = repoFiles(d.uncommittedEdits, root);
    }
    return { ...d, cwd };
  } catch {
    return null;
  }
}

const NUDGED_KEEP = 50;
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** True when the AWM server answers (any HTTP status), judged by the heartbeat or else GET /api/health. */
async function serverReachable(live) {
  if (live !== 'none') return live !== 'unreachable';
  try {
    await api('/api/health');
    return true;
  } catch (err) {
    return err instanceof ApiError;
  }
}

/**
 * Sentence asking to file the open follow-ups (handoff `followUps`, else old-style `remaining`; recorded by
 * capture-state as followUpsDue)
 * of finished tasks as unassigned board tasks with one create_tasks call; once per task (followUpsNudged).
 * '' when nothing is due or the server is unreachable (kept for a later Stop).
 */
async function followUpReason(sessionId, state, live) {
  const due = state.followUpsDue && typeof state.followUpsDue === 'object' ? state.followUpsDue : {};
  const nudged = Array.isArray(state.followUpsNudged) ? state.followUpsNudged : [];
  const ids = Object.keys(due).filter((id) => !nudged.includes(id));
  if (ids.length === 0 || !(await serverReachable(live))) return '';
  saveState(sessionId, { followUpsDue: null, followUpsNudged: [...nudged, ...ids].slice(-NUDGED_KEEP) });
  const name = (id) => `#${id} '${clip(String((due[id] && due[id].title) || ''), 80)}'`;
  const titles = ids.flatMap((id) => (due[id] && due[id].followUps) || []);
  // Typed handoffs name their follow-ups; old-style ones only have the free-text `remaining`.
  const listed = titles.length > 0 ? ` Follow-ups: ${titles.map((t) => `'${clip(t, 80)}'`).join(', ')}.` : '';
  const source = ids.every((id) => due[id] && due[id].followUps) ? 'followUps' : 'remaining';
  const refs = ids.map((id) => `#${id}`).join(' / ');
  const which =
    ids.length === 1
      ? `Task ${name(ids[0])} was finished with open follow-ups in its handoff (${source}).`
      : `Tasks ${ids.map(name).join(', ')} were finished with open follow-ups in their handoffs (${source}).`;
  return (
    `AWM: ${which}${listed} Before stopping, put the ones that need work on the AWM board with ONE create_tasks call: ` +
    `pass your agentId and assign: false (your project; unassigned and claimable), give each a short description that references ${refs}, ` +
    'a few subtasks, and blockedBy keys where order matters; skip items that already have a task (list_tasks; max 25 compact items per page, limit + cursor = nextCursor) or ' +
    'need no work, and tell the user which tasks you created (ids). Then stop.'
  );
}

/**
 * A human asked the agent to stop: release its open tasks (with a note naming the reason) and acknowledge the
 * request with the released ids. Errors are logged by main() and leave the request for the next Stop.
 */
async function windDown(state, control) {
  const agentId = state.agentId;
  let projectId = state.projectId;
  if (!projectId)
    projectId = (await api(`/api/agents/${encodeURIComponent(agentId)}`, { headers: agentHeaders(agentId) })).projectId;
  const open = await api(
    `/api/projects/${encodeURIComponent(projectId)}/tasks?agent=${encodeURIComponent(agentId)}&status=todo,in_progress,blocked`,
  );
  const note = `Stopped by a human on the board${control.stopReason ? `: ${control.stopReason}` : ''}. Released by the AWM plugin's Stop hook.`;
  const released = [];
  for (const task of Array.isArray(open) ? open : []) {
    try {
      await api(`/api/tasks/${encodeURIComponent(task.id)}/release`, {
        method: 'POST',
        headers: agentHeaders(agentId),
        body: { note },
      });
      released.push(task.id);
    } catch (err) {
      debug(`release ${task.id} failed: ${err && err.message ? err.message : String(err)}`);
    }
  }
  await api(`/api/agents/${encodeURIComponent(agentId)}/stop-ack`, {
    method: 'POST',
    headers: agentHeaders(agentId),
    body: { releasedTaskIds: released },
  });
  return released;
}

/**
 * The state the task reminders read. In the main session: the session state (its current task is one it claimed,
 * created or read as its own, see capture-state). In a subagent: the task named by its AWM-Delegate line (saved at
 * SubagentStart) with the subagent's own agentId, never the orchestrating session's current task; no delegated task,
 * no task reminder.
 */
function taskState(sessionId, state, input) {
  if (!input.agent_id) return state;
  const sub = loadSubagent(sessionId, input.agent_id);
  if (!sub || !sub.taskId) return { ...state, taskId: null };
  return { ...state, taskId: sub.taskId, taskTitle: sub.title || state.taskTitle, agentId: sub.agentId || null };
}

await main(async (input) => {
  const sessionId = input.session_id;
  const state = loadState(sessionId);
  // Tool-call trace (opt-in): the turn ended, send the calls still buffered (CONTRACT "Tool-call trace").
  // None of this agent's calls runs any more either; a subagent's Stop event does not end the main agent's calls.
  const traced =
    sessionId && state.toolTrace === true
      ? Promise.all([
          flushAll(sessionId),
          state.agentId && !input.agent_id ? clearRunning(sessionId, state.agentId) : null,
        ])
      : null;
  // Every turn end keeps this session's agent live (AWM marks silent agents stale). Side effect only.
  const live = await agentLiveness(state.agentId);
  await traced;
  const control = state.agentId ? heartbeatControl(state.agentId) : undefined;
  if (sessionId && control !== undefined) rememberControl(sessionId, state.agentId, control);
  if (control && control.stopRequested && !input.agent_id) {
    const released = await windDown(state, control);
    if (released.includes(state.taskId)) saveState(sessionId, { taskId: null, taskTitle: null, lastRemindedAt: null });
    rememberControl(
      sessionId,
      state.agentId,
      control.paused ? { ...control, stopRequested: false, stopReason: null } : null,
    );
    return; // never block a stop
  }
  if (control && control.paused) return; // paused: no reminders, the agent may idle
  if (input.stop_hook_active === true) return; // already continuing because of a Stop hook: never loop
  if (!sessionId) return;
  pruneLocks();
  const settings = loadSettings(input.cwd || process.cwd());
  if (!settings.hooks.stopReminder) return; // switched off in .claude/awm.json (the heartbeat above still ran)

  const turn = turnDigest(sessionId, state, input, input.cwd || process.cwd());
  const reasons = [
    await taskReason(
      sessionId,
      taskState(sessionId, state, input),
      settings.staleReminderMin * 60000,
      Boolean(input.agent_id),
      turn,
      input.cwd || process.cwd(),
    ),
    await followUpReason(sessionId, state, live),
    // A worker run (env AWM_WORKER_RUN) is unattended: no /awm:awm-update nudge, the handoff reminders stay.
    process.env.AWM_WORKER_RUN ? '' : await versionReason(sessionId, state, input.cwd || process.cwd()),
    await inboxReason(sessionId, state, input.cwd || process.cwd()),
    input.agent_id ? '' : await undeliveredAnswers(sessionId, state),
  ].filter(Boolean);
  if (reasons.length > 0) emit({ decision: 'block', reason: reasons.join(' ') });
});
