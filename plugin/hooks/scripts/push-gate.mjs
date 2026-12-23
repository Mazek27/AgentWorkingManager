// PreToolUse on Bash / PowerShell: a gate before `git push`, `gh pr create` and `gh pr merge`. With a current
// AWM task it checks the task over REST and lists what is still open (open questions, in_progress subtasks, no
// handoff summary when the project requires review, unconfirmed before-merge Definition-of-Done items, unticked acceptance criteria, a red last test run from
// test-result). For a PR step
// without a current task it checks the session's last finished task (`lastFinishedTask` from capture-state, at
// most 24 h old), so a merge while that task waits in review (`in_review`) is flagged; a `gh pr merge <number|URL>`
// only when that PR is linked to the task (its `prs`).
// Project gates (`Project.gates`, CONTRACT "Gates"): the project is fetched in parallel with the task
// (`state.projectId`; else after it via `task.projectId`); `state.gates` (session-start / capture-state) stands in
// when that fetch fails. Only when `gates.enabled` and the step is in `gates.steps`: the static gates (size,
// protectedPaths, testChange) run on `git diff <base>...HEAD` in the hook's cwd and the command gates (build, test)
// are checked against `task.gateCheck` (recorded by awm-gate.mjs) for HEAD. With commits ahead of the base the check
// is recorded (POST /api/tasks/:id/gate-check; the server dedupes identical checks); with none (e.g. `gh pr merge 12`
// on main) the task's last recorded check decides. Gate findings start with `gate`.
// Review gate (`gates.review`, second-model review): findings `gate review: ...` from `reviewGateFindings` (the task's
// recorded verdict for HEAD and its open `review:` subtasks); the hook never records a review.
// Mode: "warn" by default (the findings go to Claude as additionalContext). Denied instead: `{"gate": "block"}` in
// <cwd>/.claude/awm.json (any finding, as before the gates) or project gates mode "block" (at least one gate finding).
// Fail-open: no task, an unreachable server or any error: no output (never blocks). Gates off or missing (older
// server), a failed project fetch, not a git repository, git missing or any git error / timeout: no gate finding.
// Timing: the fetches take at most 2 s each, the git calls share a ~4 s budget with short per-call timeouts and the
// record POST gets at most 1 s, all inside an 8.5 s budget (hook timeout 10 s).
// Once per session: a "warn" message identical to the last one for the same task and command is not repeated
// (`state.gateReported`); a denial always repeats. Inside a subagent nothing is deduped and no session state is
// written (its context has not seen the main session's messages).
// While a human has paused the agent or asked it to stop (CONTRACT "Agent pause and stop") the push / PR step is
// denied in any mode, with or without a task (the control the pause gate and the other hooks cached; no extra
// request). In a worker run (env AWM_WORKER_RUN) `gh pr merge` is always denied.

import {
  aheadCount,
  COMMAND_CHANGED,
  commandGateFindings,
  diffStats,
  FULL_SHA_RE,
  GATES,
  GitError,
  gateCommands,
  gateFindingLines,
  headSha,
  isDirty,
  ranWithOtherCommand,
  resolveGateBase,
  reviewGateFindings,
  staticGateResults,
} from './gates.mjs';
import {
  agentHeaders,
  api,
  cachedControl,
  controlDenyReason,
  debug,
  emit,
  GATE_SCRIPT_PATH,
  GATE_STEP_LABELS,
  gateCommand,
  ghPrMergeTarget,
  loadState,
  main,
  prNumberFrom,
  prUrlFrom,
  readRepoSettings,
  saveState,
  sessionActor,
} from './lib.mjs';

const HOOK_STARTED_AT = Date.now();
const LABEL = GATE_STEP_LABELS;
const MAX_TITLES = 3;
// Task and project are fetched in parallel; a second project fetch only when state.projectId is not the task's.
const GATE_TIMEOUT_MS = 2000;
/** How long after finishing a task its PR steps are still checked against it (no current task). */
const LAST_FINISHED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Everything (fetches, git, the record POST) stays inside this; the hook timeout is 10 s. */
const HOOK_BUDGET_MS = 8500;
/** All git calls of one gate evaluation together. */
const GIT_BUDGET_MS = 4000;
/** Per git call: a `rev-parse` while resolving the base (up to 7 of them), any other call. */
const BASE_GIT_TIMEOUT_MS = 400;
const GIT_CALL_TIMEOUT_MS = 1500;
const RECORD_TIMEOUT_MS = 1000;
const DETAIL_MAX = 500;
const RESULT_STATUSES = new Set(['pass', 'fail', 'skip']);
const DEFAULT_COMMAND_TIMEOUT_SEC = 600;

/** Findings (short strings) for `kind`. Add new rules here, one `if` each. */
function gateFindings(kind, task, project, lastTestRun) {
  const findings = [];
  const isPr = kind === 'pr-create' || kind === 'pr-merge';
  // A PR may be opened while the task waits in review (that is what gets reviewed); merging it may not.
  if (kind === 'pr-merge' && task.status === 'in_review')
    findings.push(`task #${task.id} is in_review: waiting for the human's approval`);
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
    // Without the review gate the handoff is written after the merge and deploy.
    if (!task.summary && project?.reviewRequired === true)
      findings.push('no handoff summary (update_task done, or in_review under the review gate, + summary first)');
    // Confirmed, or marked not applicable with a reason.
    const settled = new Set(
      ((task.dodCheck && task.dodCheck.items) || []).filter((i) => i.confirmed || i.notApplicable).map((i) => i.id),
    );
    // `after-merge` items cannot be true yet.
    const dodItems = Array.isArray(project?.definitionOfDone) ? project.definitionOfDone : [];
    const open = dodItems.filter((i) => i.phase !== 'after-merge' && !settled.has(i.id));
    if (open.length > 0) {
      findings.push(
        `${open.length} Definition-of-Done item(s) not confirmed: ${open.map((i) => `#${i.id}`).join(', ')}`,
      );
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

// ---------------------------------------------------------------------------------------------------------------
// Project gates

/** `{ok: true, value}` / `{ok: false, error}`: a promise that never rejects. */
const settle = (promise) =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
const sha7 = (sha) => String(sha ?? '').slice(0, 7);
const budgetLeft = () => HOOK_STARTED_AT + HOOK_BUDGET_MS - Date.now();

/** True when the project gates run before `kind`. */
function gatesApply(gates, kind) {
  return Boolean(
    gates &&
      typeof gates === 'object' &&
      gates.enabled === true &&
      Array.isArray(gates.steps) &&
      gates.steps.includes(kind),
  );
}

/**
 * Timeout options for the next git call: at most `cap` ms and what is left of the git budget (which also leaves room
 * for the record POST). Throws GitError when the budget is spent, so the gates are skipped (fail-open).
 */
function gitBudget() {
  const deadline = Math.min(Date.now() + GIT_BUDGET_MS, HOOK_STARTED_AT + HOOK_BUDGET_MS - RECORD_TIMEOUT_MS);
  return (cap) => {
    const left = deadline - Date.now();
    if (left < 50) throw new GitError('gate git budget spent');
    return { timeoutMs: Math.min(cap, left) };
  };
}

/**
 * The command gate results to record for HEAD `sha`: those of `gateCheck` when it ran on `sha` (a check made on
 * uncommitted changes or with another command counts as failed), else `fail: not run for HEAD <sha7>`. One per
 * configured command gate.
 */
function commandResultsFor(gates, gateCheck, sha) {
  const fresh =
    Boolean(gateCheck) &&
    typeof gateCheck.sha === 'string' &&
    gateCheck.sha.toLowerCase() === sha &&
    Array.isArray(gateCheck.results);
  const out = [];
  for (const g of GATES) {
    if (g.kind !== 'command' || !g.command(gates)) continue;
    const r = fresh ? gateCheck.results.find((x) => x && x.gate === g.name) : null;
    if (!r) out.push({ gate: g.name, status: 'fail', detail: `not run for HEAD ${sha7(sha)}` });
    else if (ranWithOtherCommand(gateCheck, g.name, g.command(gates)))
      out.push({ gate: g.name, status: 'fail', detail: COMMAND_CHANGED });
    else if (gateCheck.dirty === true) out.push({ gate: g.name, status: 'fail', detail: 'ran on uncommitted changes' });
    else {
      const status = RESULT_STATUSES.has(r.status) ? r.status : 'fail';
      out.push({ gate: g.name, status, detail: String(r.detail ?? '').slice(0, DETAIL_MAX) });
    }
  }
  return out;
}

/** The base branch the gates look for, for a "not found" finding. */
const baseLabel = (gates) =>
  typeof gates.baseBranch === 'string' && gates.baseBranch.trim()
    ? gates.baseBranch.trim()
    : '(auto: origin/HEAD, origin/main, origin/master, main, master)';

/**
 * Evaluates the project gates for `kind` in the repository at `cwd`: `{findings, commandFindings, record}` where
 * `record` is the RecordGateCheckInput body to POST (null: nothing to record). Throws GitError on any git problem
 * (not a repository, git missing, timeout): the caller skips the gates.
 */
function evaluateGates(kind, gates, task, cwd) {
  const budget = gitBudget();
  // HEAD first: outside a repository (or without git) this throws, instead of a "base not found" finding.
  const sha = headSha(cwd, budget(GIT_CALL_TIMEOUT_MS)).toLowerCase();
  const base = resolveGateBase(cwd, gates.baseBranch, budget(BASE_GIT_TIMEOUT_MS));
  if (!base) return { findings: [`gate: base branch ${baseLabel(gates)} not found`], commandFindings: 0, record: null };
  const ahead = aheadCount(cwd, base.ref, budget(GIT_CALL_TIMEOUT_MS));
  const check = task.gateCheck && typeof task.gateCheck === 'object' ? task.gateCheck : null;

  if (ahead === 0) {
    // Nothing of this branch to measure (e.g. `gh pr merge 12` from main): the task's last recorded check decides.
    // The review gate then looks at the verdict and the open review: subtasks only (no sha compare).
    const review = reviewGateFindings(gates, task, { sha, dirty: false, kind, ahead });
    if (!check)
      return { findings: ['gate: no gate check recorded for this task', ...review], commandFindings: 0, record: null };
    if (check.ok === false) {
      const failed = (Array.isArray(check.results) ? check.results : [])
        .filter((r) => r && r.status === 'fail')
        .map((r) => r.gate);
      return {
        findings: [`gate: last check failed at ${sha7(check.sha)}: ${failed.join(', ') || 'unknown gates'}`, ...review],
        commandFindings: 0,
        record: null,
      };
    }
    return { findings: review, commandFindings: 0, record: null };
  }

  const stats = diffStats(cwd, base.ref, budget(GIT_CALL_TIMEOUT_MS));
  const dirty = isDirty(cwd, budget(GIT_CALL_TIMEOUT_MS));
  const staticResults = staticGateResults(gates, stats);
  const commandFindings = commandGateFindings(gates, check, sha);
  const results = [...staticResults, ...commandResultsFor(gates, check, sha)];
  const record =
    results.length > 0 && FULL_SHA_RE.test(sha)
      ? {
          step: kind,
          sha,
          base: base.ref,
          dirty,
          mode: gates.mode === 'block' ? 'block' : 'warn',
          results,
          commands: gateCommands(gates),
        }
      : null;
  const review = reviewGateFindings(gates, task, { sha, dirty, kind, ahead });
  return {
    findings: [...gateFindingLines(staticResults), ...commandFindings, ...review],
    commandFindings: commandFindings.length,
    record,
  };
}

/** `run node "<awm-gate.mjs>" --task <id> --agent <agentId> (Bash timeout >= N s)`: how to refresh the command gates. */
function gateScriptHint(gates, taskId, agentId) {
  const sec =
    typeof gates.commandTimeoutSec === 'number' && gates.commandTimeoutSec > 0
      ? Math.ceil(gates.commandTimeoutSec)
      : DEFAULT_COMMAND_TIMEOUT_SEC;
  const agent = agentId ? ` --agent ${agentId}` : '';
  return `run node "${GATE_SCRIPT_PATH}" --task ${taskId}${agent} (Bash timeout >= ${sec} s)`;
}

await main(async (input) => {
  const sessionId = input.session_id;
  const kind = gateCommand(input.tool_input && input.tool_input.command);
  if (!sessionId || !kind) return;
  // Worker mode (`awm worker`, README "Worker mode"): the run stops at in_review, a human merges. Any gate mode.
  if (process.env.AWM_WORKER_RUN && kind === 'pr-merge') {
    emit({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'AWM worker runs stop at in_review: a human reviews and merges the PR.',
      },
    });
    return;
  }
  const state = loadState(sessionId);
  const actor = sessionActor(input, state);
  const control = cachedControl(state, actor.agentId, Date.now(), Infinity);
  if (control) {
    emit({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: controlDenyReason(control),
      },
    });
    return;
  }
  let { taskId } = actor;
  // No current task: a PR step may still belong to the task just finished (e.g. waiting in review).
  const fallback = !taskId && kind !== 'push';
  if (fallback) taskId = recentFinishedTaskId(state);
  if (!taskId) return;

  // The project (gates, Definition of Done) is fetched alongside the task; its failure is handled below.
  const stateProjectId = typeof state.projectId === 'string' && state.projectId ? state.projectId : null;
  const fetchProject = (id) => settle(api(`/api/projects/${encodeURIComponent(id)}`, { timeoutMs: GATE_TIMEOUT_MS }));
  const [task, stateProject] = await Promise.all([
    api(`/api/tasks/${encodeURIComponent(taskId)}`, { timeoutMs: GATE_TIMEOUT_MS }),
    stateProjectId ? fetchProject(stateProjectId) : Promise.resolve(null),
  ]);
  if (!task) return;
  // A merge of a PR named by number / URL is checked against the finished task only when that PR is linked to it.
  if (fallback && kind === 'pr-merge') {
    const target = ghPrMergeTarget(input.tool_input.command);
    if (target && target.arg && !mergeTargetsTask(target.arg, task)) return;
  }
  const taskProjectId = typeof task.projectId === 'string' && task.projectId ? task.projectId : null;
  const projectRes =
    taskProjectId && taskProjectId !== stateProjectId ? await fetchProject(taskProjectId) : stateProject;
  // As before the gates: a failed project fetch ends a merge gate without output.
  if (kind === 'pr-merge' && taskProjectId && !projectRes.ok) throw projectRes.error;
  const project = projectRes && projectRes.ok ? projectRes.value : null;
  const sameProject = !taskProjectId || !stateProjectId || taskProjectId === stateProjectId;
  const gates = (project && project.gates) || (sameProject && state.gates) || null;

  const findings = gateFindings(kind, task, project, state.lastTestRun);
  const cwd = input.cwd || process.cwd();
  let gateFound = false;
  let recording = null;
  if (gatesApply(gates, kind)) {
    try {
      process.env.GIT_OPTIONAL_LOCKS = '0'; // no index refresh lock next to the user's own git command
      const evaluated = evaluateGates(kind, gates, task, cwd);
      if (evaluated.findings.length > 0) {
        gateFound = true;
        findings.push(...evaluated.findings);
        if (evaluated.commandFindings > 0) findings.push(gateScriptHint(gates, task.id, actor.agentId));
      }
      const timeoutMs = Math.min(RECORD_TIMEOUT_MS, budgetLeft());
      if (evaluated.record && timeoutMs >= 100) {
        recording = settle(
          api(`/api/tasks/${encodeURIComponent(task.id)}/gate-check`, {
            method: 'POST',
            body: evaluated.record,
            headers: agentHeaders(actor.agentId),
            timeoutMs,
          }),
        );
      }
    } catch (err) {
      debug(`gates skipped: ${err && err.message ? err.message : String(err)}`);
    }
  }

  const reportKey = `${task.id}:${kind}`;
  let advisory = null;
  if (findings.length > 0) {
    const msg = `AWM gate (${LABEL[kind]}) for task #${task.id} '${task.title}': ${findings.join('; ')}.`;
    const repoBlock = readRepoSettings(cwd).gate === 'block';
    const projectBlock = gateFound && gates.mode === 'block';
    if (repoBlock || projectBlock) {
      const source = repoBlock ? '(gate: "block" in .claude/awm.json)' : '(gates mode "block" in the project settings)';
      emit({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `${msg} ${source}`,
        },
      });
    } else {
      advisory = msg;
      if (actor.inSubagent || state.gateReported?.[reportKey] !== msg) {
        emit({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: `${msg} Resolve these or tell the user why it is fine.`,
          },
        });
      }
    }
  }
  // Cleared when there is nothing to report, so a finding that comes back is reported again.
  if (!actor.inSubagent && (state.gateReported?.[reportKey] ?? null) !== advisory) {
    const reported = { ...loadState(sessionId).gateReported, [reportKey]: advisory ?? undefined };
    saveState(sessionId, { gateReported: reported });
  }
  if (recording) {
    const res = await recording;
    if (!res.ok)
      debug(`gate check not recorded: ${res.error && res.error.message ? res.error.message : String(res.error)}`);
  }
});
