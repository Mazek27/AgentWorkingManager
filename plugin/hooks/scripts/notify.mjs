// Notification (any type: Claude Code waits for input or permission, or went idle): one desktop toast per open
// question to the human on the session's current AWM task, so a question asked with ask_human is not missed.
// Session state `toastedQuestionIds` (last 20) remembers the questions already toasted. No stdout output.
// Off with `hooks.notify: false` in .claude/awm.json or AWM_NOTIFY=0.
import { api, loadState, main, saveState } from './lib.mjs';
import { hookEnabled } from './settings.mjs';
import { showToast } from './toast.mjs';

const TOASTED_MAX = 20;

await main(async (input) => {
  if (!hookEnabled(input.cwd || process.cwd(), 'notify')) return;
  const session = input.session_id;
  if (!session) return;
  const state = loadState(session);
  if (!state.taskId) return;

  // Errors (server down, task gone) end here; main() swallows them.
  const task = await api(`/api/tasks/${encodeURIComponent(state.taskId)}?activityLimit=0`);
  const prev = Array.isArray(state.toastedQuestionIds) ? state.toastedQuestionIds : [];
  const open = (Array.isArray(task && task.questions) ? task.questions : []).filter((q) => q && q.status === 'open'); // newest first
  const q = open.find((x) => !prev.includes(x.id));
  if (!q) return;

  const options = Array.isArray(q.options) && q.options.length ? ` [${q.options.join(' / ')}]` : '';
  showToast(`AWM: input needed on #${state.taskId}`, `${q.question}${options}`);
  saveState(session, { toastedQuestionIds: [...prev, q.id].slice(-TOASTED_MAX) });
});
