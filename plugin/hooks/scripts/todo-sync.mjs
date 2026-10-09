// PostToolUse on TodoWrite / TaskCreate / TaskUpdate: mirror Claude's own task list onto the
// current AWM task's subtasks (PUT /api/tasks/:id/subtasks/sync, which only adds/updates matched titles).
// An unreachable server -> the sync is queued in the outbox (sendOrQueue) and replayed later.
// Skipped inside a subagent (`input.agent_id`): its todos are not the orchestrator's plan.
// The statuses the sync returns for the synced titles time the steps (trackSubtaskTransitions, subtask effort).
import { ApiError, emit, loadState, main, saveState, sendOrQueue, trackSubtaskTransitions } from './lib.mjs';

const STATUS_MAP = { pending: 'todo', in_progress: 'in_progress', completed: 'done' };
const MAX_ITEMS = 100;
const MAX_TITLE = 300;

const title = (s) => String(s || '').trim().slice(0, MAX_TITLE);

/** Claude's numeric task id from a TaskCreate response ("Task #3 created successfully: ..." or a structured object). */
function createdTaskId(resp) {
  if (resp && typeof resp === 'object') {
    const t = resp.task && typeof resp.task === 'object' ? resp.task : resp;
    if (t.id !== undefined && t.id !== null && /^\d+$/.test(String(t.id))) return String(t.id);
  }
  const text = typeof resp === 'string' ? resp : JSON.stringify(resp ?? '');
  const m = /#(\d+)/.exec(text);
  return m ? m[1] : null;
}

/** Returns the sync items for this tool call, recording Claude task titles/statuses in state. Null = nothing to sync. */
function itemsFor(input, sessionId, state) {
  const tool = input.tool_name;
  const args = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};

  if (tool === 'TaskCreate') {
    const subject = title(args.subject);
    if (!subject) return null;
    const n = createdTaskId(input.tool_response);
    if (n) {
      saveState(sessionId, {
        claudeTasks: { ...(state.claudeTasks || {}), [n]: subject },
        claudeTaskStatus: { ...(state.claudeTaskStatus || {}), [n]: 'pending' },
      });
    }
    return [{ title: subject, status: 'todo' }];
  }

  if (tool === 'TaskUpdate') {
    const n = args.taskId !== undefined && args.taskId !== null ? String(args.taskId) : '';
    if (args.status === 'deleted') {
      // No board change; just drop it from the snapshot used by precompact-note.
      if (n && state.claudeTasks && n in state.claudeTasks) {
        const { [n]: _t, ...claudeTasks } = state.claudeTasks;
        const { [n]: _s, ...claudeTaskStatus } = state.claudeTaskStatus || {};
        saveState(sessionId, { claudeTasks, claudeTaskStatus });
      }
      return null;
    }
    const subject = title(args.subject) || title((state.claudeTasks || {})[n]);
    if (!subject) return null;
    const known = (state.claudeTaskStatus || {})[n];
    const status = args.status || known || 'pending';
    if (n) {
      saveState(sessionId, {
        claudeTasks: { ...(state.claudeTasks || {}), [n]: subject },
        claudeTaskStatus: { ...(state.claudeTaskStatus || {}), [n]: status },
      });
    }
    return [{ title: subject, status: STATUS_MAP[status] || 'todo' }];
  }

  // TodoWrite: the full list.
  const todos = Array.isArray(args.todos) ? args.todos : [];
  return todos
    .map((t) => ({ title: title(t && t.content), status: STATUS_MAP[t && t.status] || 'todo' }))
    .filter((i) => i.title)
    .slice(0, MAX_ITEMS);
}

/**
 * The statuses a sync result (TaskDetail) reports for the synced titles: each item takes the next live subtask with
 * the same trimmed title, in board order (the server matches the same way).
 */
function syncedTransitions(items, detail) {
  const subtasks = detail && Array.isArray(detail.subtasks) ? detail.subtasks : [];
  const used = new Set();
  const out = [];
  for (const item of items) {
    const sub = subtasks.find((s) => s && !used.has(s.id) && String(s.title || '').trim() === item.title);
    if (!sub || typeof sub.id !== 'string') continue;
    used.add(sub.id);
    out.push({ subtaskId: sub.id, status: sub.status });
  }
  return out;
}

await main(async (input) => {
  const sessionId = input.session_id;
  if (!sessionId || input.agent_id) return;
  const items = itemsFor(input, sessionId, loadState(sessionId));
  const state = loadState(sessionId); // re-read: itemsFor may have saved

  if (!state.taskId) {
    if (!state.tipShown) {
      saveState(sessionId, { tipShown: true });
      emit({
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: 'Tip: create an AWM task (create_task) so your todos are mirrored to the board.',
        },
      });
    }
    return;
  }
  if (!items || items.length === 0) return;

  let sent;
  try {
    sent = await sendOrQueue(`/api/tasks/${encodeURIComponent(state.taskId)}/subtasks/sync`, {
      method: 'PUT',
      body: { items },
      agentId: state.agentId,
      sessionId,
    });
  } catch (err) {
    // Task deleted on the board: forget it so we stop syncing into the void.
    if (err instanceof ApiError && err.status === 404) saveState(sessionId, { taskId: null, taskTitle: null });
    // Task not ready (a blockedBy task is not done): tell the agent once per task; keep the task.
    if (err instanceof ApiError && err.status === 409) {
      if (state.waitWarnedTaskId !== state.taskId) {
        saveState(sessionId, { waitWarnedTaskId: state.taskId });
        emit({
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: `AWM: task #${state.taskId} is waiting on unfinished dependencies; subtasks were not synced. Finish the blocking tasks or pick a ready one.`,
          },
        });
      }
      return;
    }
    throw err;
  }
  if (sent.status === 'sent') await trackSubtaskTransitions(sessionId, syncedTransitions(items, sent.result), input.transcript_path);
});
