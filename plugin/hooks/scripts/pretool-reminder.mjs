// PreToolUse on Bash / PowerShell: a `git commit` is a checkpoint. With a current AWM task, remind Claude
// (at most once per 10 min) to update the task's subtasks first, and that the PostToolUse hook links the
// commit to the task. Registered but no current task: a one-time tip. No network, never blocks or asks:
// the output is only `hookSpecificOutput.additionalContext` (no permissionDecision / decision).
// Inside a subagent (`input.agent_id`) it writes no session state: a known subagent gets a subtask-scoped line
// (never "finish the task"), an unknown one nothing. Nothing while the agent is paused or asked to stop (the cached
// control of the pause gate): it should not be committing at all.
import { cachedControl, emit, isGitCommit, loadState, main, saveState, sessionActor } from './lib.mjs';
import { hookEnabled } from './settings.mjs';

const REMIND_EVERY_MS = 10 * 60 * 1000;

function context(text) {
  emit({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } });
}

await main(async (input) => {
  if (!hookEnabled(input.cwd || process.cwd(), 'commitReminder')) return;
  const sessionId = input.session_id;
  const command = input.tool_input && input.tool_input.command;
  if (!sessionId || !isGitCommit(command)) return;
  const state = loadState(sessionId);
  if (cachedControl(state, sessionActor(input, state).agentId, Date.now(), Infinity)) return;

  if (input.agent_id) {
    const actor = sessionActor(input, state);
    if (actor.subtaskId && actor.taskId) {
      context(
        `AWM: the plugin links this commit to subtask #${actor.subtaskId} of task #${actor.taskId} unless your prompt gave you another AWM task (then put [awm:<thatTaskId>] in the commit message); record progress with add_note (subtaskId ${actor.subtaskId} for this step) and leave this task's status to the orchestrator.`,
      );
    }
    return;
  }

  if (state.taskId) {
    const last = Date.parse(state.lastCommitRemindedAt || '');
    const now = Date.now();
    if (!Number.isNaN(last) && now - last < REMIND_EVERY_MS) return;
    saveState(sessionId, { lastCommitRemindedAt: new Date(now).toISOString() });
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
