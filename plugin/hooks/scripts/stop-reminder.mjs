// Stop: heartbeat the session's agent; if the current AWM task is in_progress but has gone quiet, ask Claude
// (once per 30 min) to update it.
import { ApiError, api, emit, heartbeat, loadState, main, saveState } from './lib.mjs';

const STALE_MS = 10 * 60 * 1000;
const REMIND_EVERY_MS = 30 * 60 * 1000;

// Rows the server writes on its own (not progress by an agent); they must not reset the quiet timer.
const SERVER_ROWS = new Set(['task.orphaned']);

const age = (iso, now) => {
  const t = Date.parse(iso || '');
  return Number.isNaN(t) ? Infinity : now - t;
};

await main(async (input) => {
  const sessionId = input.session_id;
  const state = loadState(sessionId);
  // Every turn end keeps this session's agent live (AWM marks silent agents stale). Side effect only.
  await heartbeat(state.agentId);
  if (input.stop_hook_active === true) return; // already continuing because of a Stop hook: never loop
  if (!sessionId || !state.taskId) return;

  let task;
  try {
    task = await api(`/api/tasks/${encodeURIComponent(state.taskId)}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) saveState(sessionId, { taskId: null, taskTitle: null });
    throw err;
  }
  if (!task) return;
  if (task.status === 'done') {
    saveState(sessionId, { taskId: null, taskTitle: null, lastRemindedAt: null });
    return;
  }
  if (task.status !== 'in_progress') return;

  const now = Date.now();
  const rows = Array.isArray(task.activity) ? task.activity.filter((a) => a && !SERVER_ROWS.has(a.type)) : [];
  const lastActivity = (rows[0] && rows[0].createdAt) || task.updatedAt;
  const quietMs = age(lastActivity, now);
  if (quietMs < STALE_MS) return;
  if (age(state.lastRemindedAt, now) < REMIND_EVERY_MS) return;

  saveState(sessionId, { lastRemindedAt: new Date(now).toISOString(), taskTitle: task.title });
  const minutes = Number.isFinite(quietMs) ? Math.floor(quietMs / 60000) : '?';
  emit({
    decision: 'block',
    reason:
      `AWM: task #${task.id} '${task.title}' is in_progress with no update for ${minutes} min. ` +
      'Call update_subtask / add_note with current progress (and update_task status done + notes if finished), then stop.',
  });
});
