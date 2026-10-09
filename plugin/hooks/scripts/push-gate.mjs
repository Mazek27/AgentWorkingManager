// PreToolUse on Bash / PowerShell: a gate before `git push`, `gh pr create` and `gh pr merge`. With a current
// AWM task it checks the task over REST and lists what is still open (open questions, in_progress subtasks, no
// handoff summary, unconfirmed Definition-of-Done items). Default mode "warn": the findings go to Claude as
// additionalContext; `{"gate": "block"}` in <cwd>/.claude/awm.json denies the command instead. No current task,
// an unreachable server or any error: no output (never blocks). Writes no session state, also in a subagent.
import { api, emit, gateCommand, loadState, main, readRepoSettings, sessionActor } from './lib.mjs';

const LABEL = { push: 'git push', 'pr-create': 'gh pr create', 'pr-merge': 'gh pr merge' };
const MAX_TITLES = 3;
// Two sequential fetches (task, project) must fit the 5 s hook timeout.
const GATE_TIMEOUT_MS = 2000;

/** Findings (short strings) for `kind`. Add new rules here, one `if` each. */
function gateFindings(kind, task, dodItems) {
  const findings = [];
  const questions = Number(task.openQuestions) || 0;
  if (questions > 0) findings.push(`${questions} open question(s) to the human`);

  if (kind === 'pr-create' || kind === 'pr-merge') {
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
  }
  return findings;
}

await main(async (input) => {
  const sessionId = input.session_id;
  const kind = gateCommand(input.tool_input && input.tool_input.command);
  if (!sessionId || !kind) return;
  const { taskId } = sessionActor(input, loadState(sessionId));
  if (!taskId) return;

  const task = await api(`/api/tasks/${encodeURIComponent(taskId)}`, { timeoutMs: GATE_TIMEOUT_MS });
  if (!task) return;
  let dodItems = [];
  if (kind === 'pr-merge' && task.projectId) {
    const project = await api(`/api/projects/${encodeURIComponent(task.projectId)}`, { timeoutMs: GATE_TIMEOUT_MS });
    if (project && Array.isArray(project.definitionOfDone)) dodItems = project.definitionOfDone;
  }

  const findings = gateFindings(kind, task, dodItems);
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
