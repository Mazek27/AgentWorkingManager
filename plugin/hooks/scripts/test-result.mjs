// PostToolUse / PostToolUseFailure on Bash / PowerShell: after a shell command that runs tests (detectRunner in
// test-parsers.mjs), the runner's summary becomes a note on the board, as evidence. Never changes statuses.
// - Text: PostToolUse = the tool output (stdout + stderr), PostToolUseFailure = `error` (`Exit code N` + output;
//   skipped when `is_interrupt`). No parsable summary -> nothing.
// - Target (sessionActor): the subagent's subtask, else the current task's first in_progress subtask
//   (GET /api/tasks/:id), else the task. The note goes through sendOrQueue (outbox when the server is down).
// - Note: `tests: <passed> passed, <failed> failed[, <skipped> skipped][ (<d> s)] — <runner>` plus up to 5 failures;
//   a red run after a green one of the same task starts with `Warning: tests failed after a green run.`
// - Verdict: green = no failures, at least one passed and the command succeeded (PostToolUse). A failed command
//   (PostToolUseFailure) is always red, also with a green summary (unhandled errors, a coverage threshold,
//   `pnpm test && pnpm lint`, or 0 passed / 0 failed: a crashed run); its summary then ends with `; exit code N`. A
//   succeeded command with no passed and no failed test (only skipped, `--passWithNoTests`) is neither: the note
//   only, no state. A failed cargo / go command with a compile error (no summary) is a red run (`build failed: <line>`). A failed test command without a parsable summary or compile error clears the task's `dodEvidence` (no note).
// - State: `lastTestRun: {taskId, ok, at, summary}` (push-gate reads it). A green run matches the project's
//   Definition-of-Done items (GET /api/projects/:id) against the keywords `test` + `dodAutoConfirm` from
//   .claude/awm.json (word start, case-insensitive, Unicode-aware) and records `dodEvidence: {<taskId>: {itemIds, at, summary}}`
//   (read by stop-reminder and the awm-handoff skill), with a context line naming the items Claude may pass in
//   dodConfirmed. A red run clears that task's evidence.
// - Inside a subagent (`input.agent_id`): the note only; no session state, no warning, no context (the
//   orchestrator's lastTestRun / dodEvidence stay as they are). Exception: the light agent `awm:test-runner` runs
//   the tests FOR the orchestrator: it has no subagent file, so the run is attributed to the session's current
//   task (sessionActor), and it records lastTestRun / dodEvidence and adds the context like the orchestrator would.
import { lightAgentType } from './agent-types.mjs';
import {
  api,
  debug,
  emit,
  loadState,
  loadSubtaskTimers,
  main,
  outputText,
  readRepoSettings,
  saveState,
  sendOrQueue,
  sessionActor,
} from './lib.mjs';
import {
  detectRunner,
  formatNote,
  formatSummary,
  isGreen,
  parseCompileFailure,
  parseTestOutput,
} from './test-parsers.mjs';

const EVENTS = new Set(['PostToolUse', 'PostToolUseFailure']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
// GET task + GET project + the note (+ an outbox replay) stay inside the hook's 10 s timeout (hooks.json).
const FETCH_TIMEOUT_MS = 2000;
const RED_AFTER_GREEN = 'Warning: tests failed after a green run.';
/** Definition-of-Done items with a word starting with one of these (or a `dodAutoConfirm` entry) are evidenced by green tests. */
const DOD_KEYWORDS = ['test'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const enc = encodeURIComponent;
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The command's output: `error` for PostToolUseFailure; else the strings `stdout` and `stderr` of the Bash response
 * (jest prints to stderr), and outputText only for other response shapes.
 */
function commandOutput(input) {
  if (input.hook_event_name === 'PostToolUseFailure') return typeof input.error === 'string' ? input.error : '';
  const resp = input.tool_response;
  if (isObj(resp) && (typeof resp.stdout === 'string' || typeof resp.stderr === 'string')) {
    return [resp.stdout, resp.stderr].filter((s) => typeof s === 'string' && s).join('\n');
  }
  return outputText(resp);
}

/** GET with the short timeout; null on any failure. */
async function fetchJson(path) {
  try {
    return await api(path, { timeoutMs: FETCH_TIMEOUT_MS });
  } catch (err) {
    debug(`test-result: GET ${path} failed: ${err && err.message ? err.message : String(err)}`);
    return null;
  }
}

/** The subtask the note goes to: the subagent's, else the task's first in_progress subtask, else null (the task). */
function targetSubtask(actor, task, sessionId, state) {
  if (actor.subtaskId) return actor.subtaskId;
  if (!task) return lastRunningSubtask(sessionId, state);
  const subtasks = Array.isArray(task.subtasks) ? task.subtasks : [];
  const running = subtasks.find((s) => s && s.status === 'in_progress' && s.id);
  return running ? running.id : null;
}

/** The task fetch failed: the step this session set in_progress most recently (its subtask timers), else null. */
function lastRunningSubtask(sessionId, state) {
  const timers = Object.entries(loadSubtaskTimers(sessionId, state));
  let best = null;
  let bestAt = -Infinity;
  for (const [id, t] of timers) {
    const at = Date.parse(t && t.startedAt);
    if (Number.isFinite(at) && at >= bestAt) {
      best = id;
      bestAt = at;
    }
  }
  return best;
}

/**
 * Ids of the DoD items with a word starting with a keyword (case-insensitive, Unicode-aware: `test` matches "Tests",
 * not "latest"; `łączenie` matches "Łączenie gałęzi"). A word starts where no letter, digit or `_` precedes.
 */
function matchDodItems(items, keywords) {
  const res = keywords
    .filter((k) => typeof k === 'string' && k)
    .map((k) => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(k)}`, 'iu'));
  return items
    .filter((i) => i && i.id && typeof i.text === 'string' && res.some((re) => re.test(i.text)))
    .map((i) => i.id);
}

/** True when the hook may write the session's test state: the orchestrator itself, or the awm:test-runner agent working for it. */
function ownsSessionState(input, actor) {
  return !actor.inSubagent || (!actor.subtaskId && lightAgentType(input.agent_type) === 'awm:test-runner');
}

/** Drops the current task's `dodEvidence` entry (outside a subagent only). */
function clearEvidence(sessionId, input) {
  const state = loadState(sessionId);
  const actor = sessionActor(input, state);
  if (
    !ownsSessionState(input, actor) ||
    !actor.taskId ||
    !isObj(state.dodEvidence) ||
    !(actor.taskId in state.dodEvidence)
  )
    return;
  const { [actor.taskId]: _dropped, ...rest } = state.dodEvidence;
  saveState(sessionId, { dodEvidence: Object.keys(rest).length > 0 ? rest : null });
}

await main(async (input) => {
  const sessionId = input.session_id;
  const event = input.hook_event_name;
  if (!sessionId || !EVENTS.has(event)) return;
  if (input.tool_name && !SHELL_TOOLS.has(input.tool_name)) return;
  const commandFailed = event === 'PostToolUseFailure';
  if (commandFailed && input.is_interrupt === true) return;
  if (!detectRunner(input.tool_input && input.tool_input.command)) return;
  const output = commandOutput(input);
  // A cargo / go compile failure has no summary: it is still a red run.
  const runner = detectRunner(input.tool_input && input.tool_input.command);
  const run = parseTestOutput(output) || (commandFailed ? parseCompileFailure(output, runner) : null);
  if (!run) {
    // A test command that failed without a summary (crashed, compile error) leaves no evidence standing.
    if (commandFailed) clearEvidence(sessionId, input);
    return;
  }

  const state = loadState(sessionId);
  const actor = sessionActor(input, state);
  const taskId = actor.taskId;
  if (!taskId) return;
  // A failed command is always a verdict (red, also at 0 passed / 0 failed: the run crashed); a passed one is
  // neither green nor red when nothing ran (only skipped, --passWithNoTests).
  const verdict = commandFailed || run.passed + run.failed > 0;
  const ok = verdict && !commandFailed && isGreen(run);
  const exitCode = commandFailed ? (/^Exit code (\d+)/.exec(input.error || '') || [])[1] : undefined;
  const exitText = commandFailed && run.failed === 0 ? `; exit code ${exitCode || 'non-zero'}` : '';
  const summary = `${formatSummary(run)}${exitText}`;
  const at = new Date().toISOString();
  // Session state belongs to the orchestrator: a subagent's run only leaves its note.
  const record = verdict && ownsSessionState(input, actor);
  const prev = isObj(state.lastTestRun) ? state.lastTestRun : null;
  const redAfterGreen = record && !ok && prev !== null && prev.taskId === taskId && prev.ok === true;

  const task = actor.subtaskId ? null : await fetchJson(`/api/tasks/${enc(taskId)}`);
  const subtaskId = targetSubtask(actor, task, sessionId, state);
  const note = formatNote(run).replace(/^[^\n]*/, () => summary);
  const text = `${redAfterGreen ? `${RED_AFTER_GREEN}\n` : ''}${note}`;
  try {
    await sendOrQueue(`/api/tasks/${enc(taskId)}/notes`, {
      method: 'POST',
      body: subtaskId ? { text, subtaskId } : { text },
      agentId: actor.agentId,
      sessionId,
    });
  } catch (err) {
    debug(`test-result: note not sent: ${err && err.message ? err.message : String(err)}`);
  }
  if (!record) return;

  let context = '';
  // Per-task writes of one entry: set (itemIds) or delete (null), applied to the evidence as stored at write time.
  let evidenceUpdate;
  if (ok) {
    const projectId = (task && task.projectId) || state.projectId;
    const project = projectId ? await fetchJson(`/api/projects/${enc(projectId)}`) : null;
    // DoD unknown (server down): the previous evidence stays as it is.
    if (project && Array.isArray(project.definitionOfDone)) {
      const keywords = [...DOD_KEYWORDS, ...(readRepoSettings(input.cwd || process.cwd()).dodAutoConfirm || [])];
      const itemIds = matchDodItems(project.definitionOfDone, keywords);
      if (itemIds.length > 0) {
        evidenceUpdate = { itemIds, at, summary };
        const refs = itemIds.map((id) => `#${id}`).join(', ');
        context = `AWM: tests green (${summary}). Definition-of-Done item(s) ${refs} can be confirmed via dodConfirmed when you finish the task.`;
      } else {
        evidenceUpdate = null;
      }
    }
  } else {
    evidenceUpdate = null;
  }
  // Re-read the state: a parallel test run may have written its own task's entry while this one was fetching.
  const stored = loadState(sessionId).dodEvidence;
  const evidence = isObj(stored) ? { ...stored } : {};
  if (evidenceUpdate) evidence[taskId] = evidenceUpdate;
  else if (evidenceUpdate === null) delete evidence[taskId];
  saveState(sessionId, {
    lastTestRun: { taskId, ok, at, summary },
    dodEvidence: Object.keys(evidence).length > 0 ? evidence : null,
  });
  if (context) emit({ hookSpecificOutput: { hookEventName: event, additionalContext: context } });
});
