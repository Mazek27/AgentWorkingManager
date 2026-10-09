// PostToolUse / PostToolUseFailure on Bash / PowerShell: after a shell command that runs tests (detectRunner in
// test-parsers.mjs), the runner's summary becomes a note on the board, as evidence. Never changes statuses.
// - Text: PostToolUse = the tool output (stdout + stderr), PostToolUseFailure = `error` (`Exit code N` + output;
//   skipped when `is_interrupt`). No parsable summary -> nothing.
// - Target (sessionActor): the subagent's subtask, else the current task's first in_progress subtask
//   (GET /api/tasks/:id), else the task. The note goes through sendOrQueue (outbox when the server is down).
// - Note: `tests: <passed> passed, <failed> failed[, <skipped> skipped][ (<d> s)] — <runner>` plus up to 5 failures;
//   a red run after a green one of the same task starts with `Warning: tests failed after a green run.`
// - State: `lastTestRun: {taskId, ok, at, summary}` (ok = no failures and at least one passed; push-gate reads it).
//   A green run matches the project's Definition-of-Done items (GET /api/projects/:id) against the keywords
//   `test` + `dodAutoConfirm` from .claude/awm.json (case-insensitive substring) and records
//   `dodEvidence: {<taskId>: {itemIds, at, summary}}` (read by stop-reminder and the awm-handoff skill), with a
//   context line naming the items Claude may pass in dodConfirmed. A red run clears that task's evidence.
import { api, debug, emit, loadState, main, outputText, readRepoSettings, saveState, sendOrQueue, sessionActor } from './lib.mjs';
import { detectRunner, formatNote, formatSummary, isGreen, parseTestOutput } from './test-parsers.mjs';

const EVENTS = new Set(['PostToolUse', 'PostToolUseFailure']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
// GET task + GET project + the note (+ an outbox replay) stay inside the hook's 10 s timeout (hooks.json).
const FETCH_TIMEOUT_MS = 2000;
const RED_AFTER_GREEN = 'Warning: tests failed after a green run.';
/** Definition-of-Done items whose text contains one of these (or a `dodAutoConfirm` entry) are evidenced by green tests. */
const DOD_KEYWORDS = ['test'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const enc = encodeURIComponent;

/** The command's output: `error` for PostToolUseFailure, else stdout (outputText) and stderr (jest prints there). */
function commandOutput(input) {
  if (input.hook_event_name === 'PostToolUseFailure') return typeof input.error === 'string' ? input.error : '';
  const resp = input.tool_response;
  const stderr = isObj(resp) && typeof resp.stderr === 'string' ? resp.stderr : '';
  return [outputText(resp), stderr].filter(Boolean).join('\n');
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
function targetSubtask(actor, task) {
  if (actor.subtaskId) return actor.subtaskId;
  const subtasks = task && Array.isArray(task.subtasks) ? task.subtasks : [];
  const running = subtasks.find((s) => s && s.status === 'in_progress' && s.id);
  return running ? running.id : null;
}

/** Ids of the DoD items whose text contains a keyword (case-insensitive). */
function matchDodItems(items, keywords) {
  const keys = keywords.map((k) => String(k).toLowerCase()).filter(Boolean);
  return items
    .filter((i) => i && i.id && typeof i.text === 'string' && keys.some((k) => i.text.toLowerCase().includes(k)))
    .map((i) => i.id);
}

await main(async (input) => {
  const sessionId = input.session_id;
  const event = input.hook_event_name;
  if (!sessionId || !EVENTS.has(event)) return;
  if (input.tool_name && !SHELL_TOOLS.has(input.tool_name)) return;
  if (event === 'PostToolUseFailure' && input.is_interrupt === true) return;
  if (!detectRunner(input.tool_input && input.tool_input.command)) return;
  const run = parseTestOutput(commandOutput(input));
  if (!run) return;

  const state = loadState(sessionId);
  const actor = sessionActor(input, state);
  const taskId = actor.taskId;
  if (!taskId) return;
  const ok = isGreen(run);
  const summary = formatSummary(run);
  const at = new Date().toISOString();
  const prev = isObj(state.lastTestRun) ? state.lastTestRun : null;
  const redAfterGreen = !ok && prev !== null && prev.taskId === taskId && prev.ok === true;

  const task = actor.subtaskId ? null : await fetchJson(`/api/tasks/${enc(taskId)}`);
  const subtaskId = targetSubtask(actor, task);
  const text = `${redAfterGreen ? `${RED_AFTER_GREEN}\n` : ''}${formatNote(run)}`;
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

  const evidence = isObj(state.dodEvidence) ? { ...state.dodEvidence } : {};
  let context = '';
  if (ok) {
    const projectId = (task && task.projectId) || state.projectId;
    const project = projectId ? await fetchJson(`/api/projects/${enc(projectId)}`) : null;
    // DoD unknown (server down): the previous evidence stays as it is.
    if (project && Array.isArray(project.definitionOfDone)) {
      const keywords = [...DOD_KEYWORDS, ...(readRepoSettings(input.cwd || process.cwd()).dodAutoConfirm || [])];
      const itemIds = matchDodItems(project.definitionOfDone, keywords);
      if (itemIds.length > 0) {
        evidence[taskId] = { itemIds, at, summary };
        const refs = itemIds.map((id) => `#${id}`).join(', ');
        context = `AWM: tests green (${summary}). Definition-of-Done item(s) ${refs} can be confirmed via dodConfirmed when you finish the task.`;
      } else {
        delete evidence[taskId];
      }
    }
  } else {
    delete evidence[taskId];
  }
  saveState(sessionId, {
    lastTestRun: { taskId, ok, at, summary },
    dodEvidence: Object.keys(evidence).length > 0 ? evidence : null,
  });
  if (context) emit({ hookSpecificOutput: { hookEventName: event, additionalContext: context } });
});
