// PreToolUse on Bash / PowerShell: a gate before `git push`, `gh pr create` and `gh pr merge`. With a current
// AWM task it checks the task over REST and lists what is still open (open questions, in_progress subtasks, no
// handoff summary, unconfirmed Definition-of-Done items, unticked acceptance criteria, a red last test run from
// test-result). For a PR step
// without a current task it checks the session's last finished task (`lastFinishedTask` from capture-state, at
// most 24 h old), so a merge while that task waits in review (`in_review`) is flagged; a `gh pr merge <number|URL>`
// only when that PR is linked to the task (its `prs`). Default mode "warn": the
// findings go to Claude as additionalContext; `{"gate": "block"}` in <cwd>/.claude/awm.json denies the command
// instead. No task, an unreachable server or any error: no output (never blocks). Writes no session state, also
// in a subagent. While a human has paused the agent or asked it to stop (CONTRACT "Agent pause and stop") the
// push / PR step is denied in any mode, with or without a task (the control the pause gate and the other hooks
// cached; no extra request).
import {
  api,
  cachedControl,
  controlDenyReason,
  emit,
  gateCommand,
  ghPrMergeTarget,
  loadState,
  main,
  prNumberFrom,
  prUrlFrom,
  readRepoSettings,
  sessionActor,
} from './lib.mjs';

const LABEL = { push: 'git push', 'pr-create': 'gh pr create', 'pr-merge': 'gh pr merge' };
const MAX_TITLES = 3;
// Two sequential fetches (task, project) must fit the 5 s hook timeout.
const GATE_TIMEOUT_MS = 2000;
/** How long after finishing a task its PR steps are still checked against it (no current task). */
const LAST_FINISHED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Findings (short strings) for `kind`. Add new rules here, one `if` each. */
function gateFindings(kind, task, dodItems, lastTestRun) {
  const findings = [];
  const isPr = kind === 'pr-create' || kind === 'pr-merge';
  // A PR may be opened while the task waits in review (that is what gets reviewed); merging it may not.
  if (kind === 'pr-merge' && task.status === 'in_review') findings.push(`task #${task.id} is in_review: waiting for the human's approval`);
  const questions = Number(task.openQuestions) || 0;
  if (questions > 0) findings.push(`${questions} open question(s) to the human`);

  if (isPr) {
    const running = (Array.isArray(task.subtasks) ? task.subtasks : []).filter((s) => s.status === 'in_progress');
    if (running.length > 0) {
      const titles = running.slice(0, MAX_TITLES).map((s) => `'${s.title}'`);
      findings.push(
        `${running.length} subtask(s) still in_progress: ${titles.join(', ')}${running.length > MAX_TITLES ? ', ...' : ''}`,
      );
    }
  }

  if (kind === 'pr-merge') {
    if (!task.summary) findings.push('no handoff summary (update_task done, or in_review under the review gate, + summary first)');
    const confirmed = new Set(((task.dodCheck && task.dodCheck.items) || []).filter((i) => i.confirmed).map((i) => i.id));
    const open = dodItems.filter((i) => !confirmed.has(i.id));
    if (open.length > 0) {
      findings.push(`${open.length} Definition-of-Done item(s) not confirmed: ${open.map((i) => `#${i.id}`).join(', ')}`);
    }
    // Acceptance criteria (GET /api/tasks/:id `criteria`); a server without the field gives no finding.
    const openCriteria = (Array.isArray(task.criteria) ? task.criteria : []).filter((c) => !c.done);
    if (openCriteria.length > 0) {
      const texts = openCriteria.slice(0, MAX_TITLES).map((c) => `'${c.text}'`);
      findings.push(
        `${openCriteria.length} acceptance criteria not ticked: ${texts.join(', ')}${openCriteria.length > MAX_TITLES ? ', ...' : ''}`,
      );
    }
  }

  if (isPr && lastTestRun && lastTestRun.taskId === task.id && lastTestRun.ok === false) {
    findings.push(`last test run failed (${lastTestRun.summary})`);
  }
  return findings;
}

/** A PR URL for comparison: the `https://host/owner/repo/pull/<n>` part, lower case, or ''. */
const normalPrUrl = (url) => prUrlFrom(String(url).toLowerCase());

/**
 * Whether a merge of the PR `arg` (as `gh pr merge` got it) may be checked against the fallback `task`: a PR number
 * or URL must be one of the task's linked `prs` (by number / normalised URL); any other argument (a branch, none)
 * cannot be told apart, so it counts as the task's.
 */
function mergeTargetsTask(arg, task) {
  const prs = Array.isArray(task.prs) ? task.prs.filter((p) => typeof p === 'string') : [];
  if (/^\d+$/.test(arg)) return prs.some((p) => prNumberFrom(p) === arg);
  const url = normalPrUrl(arg);
  if (url) return prs.some((p) => normalPrUrl(p) === url);
  return true;
}

/** The id of the session's last finished task when it was finished less than 24 h ago, else null. */
function recentFinishedTaskId(state) {
  const last = state.lastFinishedTask;
  if (!last || typeof last !== 'object' || typeof last.id !== 'string' || !last.id) return null;
  const at = Date.parse(last.at || '');
  return Number.isFinite(at) && Date.now() - at < LAST_FINISHED_MAX_AGE_MS ? last.id : null;
}

await main(async (input) => {
  const sessionId = input.session_id;
  const kind = gateCommand(input.tool_input && input.tool_input.command);
  if (!sessionId || !kind) return;
  const state = loadState(sessionId);
  const actor = sessionActor(input, state);
  const control = cachedControl(state, actor.agentId, Date.now(), Infinity);
  if (control) {
    emit({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: controlDenyReason(control) },
    });
    return;
  }
  let { taskId } = actor;
  // No current task: a PR step may still belong to the task just finished (e.g. waiting in review).
  const fallback = !taskId && kind !== 'push';
  if (fallback) taskId = recentFinishedTaskId(state);
  if (!taskId) return;

  const task = await api(`/api/tasks/${encodeURIComponent(taskId)}`, { timeoutMs: GATE_TIMEOUT_MS });
  if (!task) return;
  // A merge of a PR named by number / URL is checked against the finished task only when that PR is linked to it.
  if (fallback && kind === 'pr-merge') {
    const target = ghPrMergeTarget(input.tool_input.command);
    if (target && target.arg && !mergeTargetsTask(target.arg, task)) return;
  }
  let dodItems = [];
  if (kind === 'pr-merge' && task.projectId) {
    const project = await api(`/api/projects/${encodeURIComponent(task.projectId)}`, { timeoutMs: GATE_TIMEOUT_MS });
    if (project && Array.isArray(project.definitionOfDone)) dodItems = project.definitionOfDone;
  }

  const findings = gateFindings(kind, task, dodItems, state.lastTestRun);
  if (findings.length === 0) return;
  const msg = `AWM gate (${LABEL[kind]}) for task #${task.id} '${task.title}': ${findings.join('; ')}.`;
  if (readRepoSettings(input.cwd || process.cwd()).gate === 'block') {
    emit({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `${msg} (gate: "block" in .claude/awm.json)`,
      },
    });
  } else {
    emit({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: `${msg} Resolve these or tell the user why it is fine.`,
      },
    });
  }
});
