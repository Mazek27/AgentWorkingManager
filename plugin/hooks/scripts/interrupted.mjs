// StopFailure (the turn ended on an API error): when a usage limit, an expired login or a billing / account problem
// interrupted the agent, add one note to every in_progress task the interrupted agent (the session's, or the
// subagent's own) holds: what stopped it, the uncommitted file count of its checkout and how to recover
// (/awm:awm-resume --recover). Transient errors (overloaded, server_error, ...) are ignored: the agent goes on.
// One note per task and error kind per hour (six "login expired" in a row write one). Unreachable board: the
// notes are queued in the outbox (sendOrQueue). Claude Code ignores the output of this hook (fire-and-forget).
import { execFileSync } from 'node:child_process';
import { api, debug, loadState, main, saveState, sendOrQueue, sessionActor } from './lib.mjs';

/** The StopFailure `error` values that stop the agent until a human acts (limit reset, login, billing). */
const INTERRUPTING = new Set([
  'rate_limit',
  'authentication_failed',
  'oauth_org_not_allowed',
  'billing_error',
  'account_on_hold',
  'verification_required',
]);
const REPEAT_MS = 60 * 60 * 1000;

/** Number of changed or untracked paths in the checkout at `cwd`, or null when git cannot tell. */
function dirtyCount(cwd) {
  try {
    const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], {
      cwd: cwd || process.cwd(),
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\n').filter((l) => l.trim()).length;
  } catch {
    return null;
  }
}

await main(async (input) => {
  const error = String(input.error || '');
  if (!INTERRUPTING.has(error)) return;
  const state = loadState(input.session_id);
  const actor = sessionActor(input, state);
  if (!actor.agentId) return;

  // The interrupted agent's in_progress tasks; without a project (or an unreachable board) its current task.
  let taskIds = [];
  if (state.projectId) {
    try {
      const open = await api(
        `/api/projects/${encodeURIComponent(state.projectId)}/tasks?agent=${encodeURIComponent(actor.agentId)}&status=in_progress`,
      );
      taskIds = (Array.isArray(open) ? open : []).map((t) => t.id);
    } catch (err) {
      debug(`list tasks failed: ${err && err.message ? err.message : String(err)}`);
    }
  }
  if (taskIds.length === 0 && actor.taskId) taskIds = [actor.taskId];
  if (taskIds.length === 0) return;

  const now = Date.now();
  const noted = { ...(state.interruptNoted || {}) };
  const due = taskIds.filter((id) => {
    const at = Date.parse((noted[`${id}:${error}`] || '').toString());
    return Number.isNaN(at) || now - at >= REPEAT_MS;
  });
  if (due.length === 0) return;

  const dirty = dirtyCount(input.cwd);
  const where = input.cwd ? ` in ${input.cwd}` : '';
  const text =
    `Interrupted by ${error} at ${new Date(now).toISOString()}${actor.inSubagent ? ' (subagent)' : ''}.` +
    (dirty === null ? '' : ` Uncommitted files${where}: ${dirty}.`) +
    ' Next session: /awm:awm-resume --recover (re-claim or release this task, commit the work first).';
  for (const id of due) {
    try {
      await sendOrQueue(`/api/tasks/${encodeURIComponent(id)}/notes`, {
        method: 'POST',
        body: { text },
        agentId: actor.agentId,
        sessionId: input.session_id,
      });
      noted[`${id}:${error}`] = new Date(now).toISOString();
    } catch (err) {
      debug(`note ${id} failed: ${err && err.message ? err.message : String(err)}`);
    }
  }
  saveState(input.session_id, { interruptNoted: noted, interruptedAt: new Date(now).toISOString() });
});
