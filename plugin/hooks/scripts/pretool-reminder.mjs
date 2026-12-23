// PreToolUse on Bash / PowerShell: a `git commit` is a checkpoint. With a current AWM task, remind Claude
// (once per session; per subagent inside one) to update the task's subtasks first, and that the PostToolUse hook links the
// commit to the task. Registered but no current task: a one-time tip. No network, never blocks or asks:
// the output is only `hookSpecificOutput.additionalContext` (no permissionDecision / decision).
// PreToolUse on Edit / Write / MultiEdit / NotebookEdit: the first file edit of a session without a current task
// (registered agent, not in a subagent) gets a one-time tip (`editTipShown`) to claim or create a task. Not gated by
// `hooks.commitReminder`. Inside a subagent (`input.agent_id`) it writes no session state (only `commitReminded` on its mapping): a known subagent gets a subtask-scoped line
// (never "finish the task"), an unknown one nothing. Nothing while the agent is paused or asked to stop (the cached
// control of the pause gate): it should not be committing at all.
import {
  cachedControl,
  emit,
  isGitCommit,
  loadState,
  loadSubagent,
  main,
  saveState,
  saveSubagent,
  sessionActor,
} from './lib.mjs';
import { hookEnabled } from './settings.mjs';

function context(text) {
  emit({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } });
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

await main(async (input) => {
  const sessionId = input.session_id;
  if (!sessionId) return;
  if (EDIT_TOOLS.has(input.tool_name)) {
    if (input.agent_id) return;
    const state = loadState(sessionId);
    if (state.taskId || !state.agentId || state.editTipShown) return;
    if (cachedControl(state, sessionActor(input, state).agentId, Date.now(), Infinity)) return;
    saveState(sessionId, { editTipShown: true });
    context('AWM: no task claimed — claim_task or create_task (/awm:awm-plan) before changing code.');
    return;
  }
  if (!hookEnabled(input.cwd || process.cwd(), 'commitReminder')) return;
  const command = input.tool_input && input.tool_input.command;
  if (!isGitCommit(command)) return;
  const state = loadState(sessionId);
  if (cachedControl(state, sessionActor(input, state).agentId, Date.now(), Infinity)) return;

  if (input.agent_id) {
    const actor = sessionActor(input, state);
    const mapping = loadSubagent(sessionId, input.agent_id);
    if (actor.subtaskId && actor.taskId && !mapping?.commitReminded) {
      if (mapping) saveSubagent(sessionId, input.agent_id, { ...mapping, commitReminded: true });
      context(
        `AWM: the plugin links this commit to subtask #${actor.subtaskId} of task #${actor.taskId} unless your prompt gave you another AWM task (then put [awm:<thatTaskId>] in the commit message); record progress with add_note (subtaskId ${actor.subtaskId} for this step) and leave this task's status to the orchestrator.`,
      );
    }
    return;
  }

  if (state.taskId) {
    if (state.lastCommitRemindedAt) return;
    saveState(sessionId, { lastCommitRemindedAt: new Date().toISOString() });
    const title = state.taskTitle ? ` '${state.taskTitle}'` : '';
    context(
      `AWM: before this commit, update task #${state.taskId}${title}: update_subtask done for the finished steps ` +
        '(or update_task status "done" + summary {changed, files, remaining} if the task is finished; status "in_review" instead of "done" when the project requires review). ' +
        'After the commit the AWM hook links its SHA and files to this task (put [awm:<taskId>] in the message to link another task), so no add_links is needed for it.',
    );
    return;
  }
  if (state.agentId && !state.tipShown) {
    saveState(sessionId, { tipShown: true });
    context(
      'AWM: no current AWM task, so this commit will not be linked to one; claim_task or create_task first ' +
        '(or put [awm:<taskId>] in the commit message).',
    );
  }
});
