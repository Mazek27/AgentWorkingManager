// PostToolUse on AWM MCP tools: remember agentId / projectId / the project's gate settings (`gates`, from
// register_agent) / current task for this session (and, when the current
// task is finished, `lastFinishedTask` {id, title, at} for push-gate's PR checks), flag a
// version check (versionCheckDue) when update_task finishes a task, and record its handoff's open follow-ups
// (followUpsDue) for the Stop hook. Inside a subagent (`input.agent_id`) the session's current task and identity
// stay as they are: a subagent's AWM calls (its own register_agent, get_task, claim_task, ...) must not move the
// orchestrator; a delegated subagent's claim_task moves its own mapping instead (rebindDelegated).
// Subtask statuses in update_subtask results and in sync_subtasks results (only the synced titles) time the
// session's steps (trackSubtaskTransitions: an effort PATCH when a timed step is done); skipped inside a subagent,
// whose step subagent-lifecycle measures.
// Results also tell the pause / stop state (CONTRACT "Agent pause and stop"): `agentControl` of a call with agentId
// (absent = working normally) and the register_agent flags refresh the pause gate's cache (rememberControl).
// A result over Claude Code's token limit arrives as a notice naming the file it was saved to: read that file.
// Tool names: mcp__awm__<tool> (project .mcp.json / `awm init`) or mcp__plugin_awm_awm__<tool> (this plugin).
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import {
  deliveredAnswers,
  FINISHED_STATUSES,
  loadState,
  loadSubagent,
  main,
  normalizeControl,
  plainAgentId,
  rememberControl,
  saveState,
  saveSubagent,
  secretOfCredential,
  secretPatch,
  sessionActor,
  syncedTransitions,
  trackSubtaskTransitions,
} from './lib.mjs';

const TOOL_RE = /^mcp__(?:plugin_awm_)?awm__([A-Za-z0-9_]+)$/;
const TASK_TOOLS = new Set(['create_task', 'get_task', 'update_task', 'sync_subtasks', 'claim_task', 'restore_task']);
// A get_task of a task assigned to another agent is a read, not a switch (foreignRead).
// Deliberately ignored (no task in their result; must not change the current task): list_projects, list_tasks,
// post_message, read_messages, get_project_notes, set_project_notes, list_templates, set_template, delete_template,
// list_milestones, set_milestone, delete_milestone, attach_document, list_documents, get_document (their results
// are document metas: they must not change the current task).
// Results carry { questionId, taskId, status }: asking about / waiting on a task makes it current.
const QUESTION_TOOLS = new Set(['ask_human', 'wait_for_answer', 'cancel_question']);

// Keys a hook firing inside a subagent never writes: the orchestrator's current task, identity and Stop-hook flags.
const SESSION_ONLY_KEYS = [
  'taskId',
  'taskTitle',
  'lastFinishedTask',
  'lastRemindedAt',
  'versionCheckDue',
  'followUpsDue',
  'agentId',
  'agentName',
  'agentSecret',
  'projectId',
  'projectName',
  'gates',
];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function parseText(text) {
  try {
    const v = JSON.parse(text);
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

function fromContent(blocks) {
  for (const b of blocks) {
    if (isObj(b) && b.type === 'text' && typeof b.text === 'string') {
      const v = parseText(b.text);
      if (v) return v;
    }
  }
  return null;
}

const SAVED_RE = /^Error: result \([^)]*\) exceeds maximum allowed tokens\. Output has been saved to (.+?)\.\r?\n/;

/**
 * The `tool_response` itself, or for an oversized result (a string notice instead of it) the parsed content of the
 * saved file. Only a file in a `tool-results` folder next to this session's transcript is read.
 */
function savedResponse(input) {
  const resp = input.tool_response;
  const m = typeof resp === 'string' && SAVED_RE.exec(resp);
  if (!m || typeof input.transcript_path !== 'string') return resp;
  const file = resolve(m[1]);
  if (!file.startsWith(dirname(resolve(input.transcript_path)) + sep) || basename(dirname(file)) !== 'tool-results')
    return resp;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return resp;
  }
}

/**
 * Extracts the tool's JSON result from `tool_response`, which may be a CallToolResult
 * ({content, structuredContent, isError}), a bare content-block array, a JSON string, or the data itself.
 */
function extractResult(resp) {
  const data = rawResult(resp);
  // update_task answers `{ok, task, ...warnings}` since protocol 43 (CONTRACT "MCP task views and acks"): the task
  // with the top-level warnings / agentControl folded in, so older (flat) and newer servers read the same.
  if (isObj(data) && data.ok === true && isObj(data.task)) {
    const { task, ...rest } = data;
    return { ...task, ...rest };
  }
  return data;
}

function rawResult(resp) {
  if (typeof resp === 'string') return parseText(resp);
  if (Array.isArray(resp)) return fromContent(resp);
  if (!isObj(resp)) return null;
  if (resp.isError) return null;
  if (isObj(resp.structuredContent)) return resp.structuredContent;
  if (Array.isArray(resp.content)) return fromContent(resp.content);
  if (typeof resp.result === 'string') return parseText(resp.result);
  return resp;
}

// `remaining` values that mean "nothing left" (en, pl, de, es, fr; case-insensitive, optional trailing period and a
// short clause after a dash on the same line). "Brak testów" or a bullet list on the next line stay follow-ups.
const NOTHING = [
  'none|n\\/a|na|nil|null|no|-+|—|–',
  'nothing(?: left| to do| remaining)?',
  'brak|nic(?: do zrobienia| więcej)?|nie dotyczy',
  'nichts(?: zu tun| offen)?|keine[rs]?',
  'nada(?: pendiente)?|ninguno|ninguna|no aplica',
  'rien(?: à faire)?|aucune?|néant|sans objet',
].join('|');
const NONE_RE = new RegExp(`^(?:${NOTHING})\\.?(?:[ \\t]+[-—–][ \\t]+[^\\n]{1,80})?$`, 'iu');
const REMAINING_MAX = 2000;

const TYPED_LISTS = ['followUps', 'ownerActions', 'notVerified'];

/**
 * What a handoff left to file as board tasks, as a followUpsDue entry, or null. A typed handoff (any of TYPED_LISTS,
 * result else call) counts its `followUps` only; an old-style one counts a non-empty `remaining`.
 */
function handoffOpen(result, args) {
  const typed = [result && result.summary, args.summary].find(
    (s) => isObj(s) && TYPED_LISTS.some((k) => Array.isArray(s[k])),
  );
  if (typed) {
    const followUps = (Array.isArray(typed.followUps) ? typed.followUps : [])
      .map((f) => (isObj(f) && typeof f.title === 'string' ? f.title.trim() : ''))
      .filter(Boolean);
    return followUps.length > 0 ? { followUps } : null;
  }
  const remaining = handoffRemaining(result, args);
  return remaining ? { remaining } : null;
}

/** `summary.remaining` of the result, else of the call, or '' when none. */
function handoffRemaining(result, args) {
  const pick = (s) => (isObj(s) && typeof s.remaining === 'string' ? s.remaining.trim() : '');
  const text = pick(result && result.summary) || pick(args.summary);
  return text && !NONE_RE.test(text) ? text.slice(0, REMAINING_MAX) : '';
}

/**
 * Subtask statuses (with the stored effort) a result reports: the update_subtask Subtask (or `results` of a
 * subtaskIds call) and the step its startNext `started`, or the subtasks of a
 * sync_subtasks TaskDetail that the call's items named (never the task's other subtasks, e.g. a subagent's).
 */
function subtaskTransitions(tool, result, args) {
  if (!result) return [];
  if (tool === 'update_subtask') {
    const rows = Array.isArray(result.results) ? result.results : [result];
    return [...rows, result.started]
      .map((r) => isObj(r) && { subtaskId: r.subtaskId ?? r.id, status: r.status, effort: r.effort ?? null })
      .filter((t) => t && typeof t.subtaskId === 'string' && t.status);
  }
  if (tool === 'sync_subtasks') return syncedTransitions(args.items, result);
  return [];
}

/**
 * Inside a delegated subagent with its own task (no subtask): a successful claim_task of another task moves the
 * subagent's mapping to it, so its commits and PRs (posttool-links) follow the task it really works on. The session's
 * current task never changes here.
 */
function rebindDelegated(input, tool, result) {
  if (tool !== 'claim_task' || !result || typeof result.id !== 'string' || !result.id) return;
  const sub = loadSubagent(input.session_id, input.agent_id);
  if (!sub || !sub.delegated || sub.subtaskId || sub.taskId === result.id) return;
  saveSubagent(input.session_id, input.agent_id, { ...sub, taskId: result.id });
}

/**
 * True for a get_task read of a task assigned to another agent (a coordinator reading a child ticket owned by a
 * live orchestrator subagent): a read never makes someone else's task this session's current task.
 */
function foreignRead(tool, result, state, patch) {
  if (tool !== 'get_task') return false;
  const me = patch.agentId || (state.agentId ? plainAgentId(state.agentId) : null);
  return Boolean(me && typeof result.assignedAgentId === 'string' && result.assignedAgentId !== me);
}

await main(async (input) => {
  const m = TOOL_RE.exec(String(input.tool_name || ''));
  const sessionId = input.session_id;
  if (!m || !sessionId) return;
  const tool = m[1];
  const args = isObj(input.tool_input) ? input.tool_input : {};
  const result = extractResult(savedResponse(input));
  const state = loadState(sessionId);
  const patch = {};

  // The model passes its credential `<agentId>.<secret>` as agentId: the state keeps the plain id and the secret apart.
  if (typeof args.agentId === 'string' && args.agentId && !state.agentId) {
    patch.agentId = plainAgentId(args.agentId);
    const secret = secretOfCredential(args.agentId);
    if (secret) patch.agentSecret = secret;
  }

  // The pause gate's cache: register_agent's flags, else the result's agentControl (absent = normal).
  if (tool === 'register_agent' && result && typeof result.agentId === 'string' && 'paused' in result) {
    rememberControl(sessionId, result.agentId, normalizeControl(result));
  } else if (result && typeof args.agentId === 'string' && args.agentId) {
    rememberControl(sessionId, plainAgentId(args.agentId), normalizeControl(result.agentControl));
  }

  // The model has this answer: the UserPromptSubmit / Stop hooks must not deliver it again. A pending provisional one
  // is the agent's own advice: the owner's confirm / overturn under the same id must still arrive.
  const answered = tool === 'wait_for_answer' && result && result.status === 'answered' && result.questionId;
  if (answered && result.provisional !== 'pending') {
    patch.answersDelivered = deliveredAnswers(state, [result.questionId]);
  }

  if (tool === 'register_agent' && result && result.agentId) {
    patch.agentId = result.agentId;
    Object.assign(patch, secretPatch(result));
    patch.projectId = result.projectId;
    patch.projectName = result.projectName;
    // The project's gate settings (push-gate's fallback when it cannot fetch the project); older servers send none.
    if (isObj(result.gates)) patch.gates = result.gates;
    // Tool-call trace opt-in (CONTRACT "Tool-call trace"): the tool-trace hook sends nothing unless it is true.
    patch.toolTrace = result.toolTrace === true;
  } else if (TASK_TOOLS.has(tool) && result && result.id && result.title) {
    if (result.projectId) patch.projectId = result.projectId;
    // done, or in_review (finished, waiting for the human's review: CONTRACT "Review gate").
    const done = FINISHED_STATUSES.includes(result.status);
    if (done && (tool === 'update_task' || result.id === state.taskId)) {
      // Finished (or found finished): no current task any more.
      patch.taskId = null;
      patch.taskTitle = null;
      patch.lastRemindedAt = null;
      // push-gate falls back to it for a later `gh pr create` / `gh pr merge` (e.g. while it waits in review).
      patch.lastFinishedTask = { id: result.id, title: result.title, at: new Date().toISOString() };
      // A task loop ended: the next Stop checks plugin/server versions (awm-update skill).
      if (tool === 'update_task') patch.versionCheckDue = true;
      // Open follow-ups in its handoff: the next Stop asks to file them as board tasks (once per task).
      const open = tool === 'update_task' ? handoffOpen(result, args) : null;
      const nudged = Array.isArray(state.followUpsNudged) ? state.followUpsNudged : [];
      if (open && !nudged.includes(result.id)) {
        patch.followUpsDue = {
          ...(isObj(state.followUpsDue) ? state.followUpsDue : {}),
          [result.id]: { title: result.title, ...open },
        };
      }
    } else if (!done && !foreignRead(tool, result, state, patch)) {
      if (result.id !== state.taskId) patch.lastRemindedAt = null;
      patch.taskId = result.id;
      patch.taskTitle = result.title;
    }
  } else if (tool === 'release_task') {
    // Handed back: it is no longer this session's current task (only if it was the current one).
    if (result && args.taskId && args.taskId === state.taskId) {
      patch.taskId = null;
      patch.taskTitle = null;
      patch.lastRemindedAt = null;
    }
  } else if (
    tool === 'update_subtask' ||
    tool === 'add_subtasks' ||
    tool === 'add_links' ||
    tool === 'add_note' ||
    tool === 'update_criterion' ||
    QUESTION_TOOLS.has(tool)
  ) {
    // Result is a Subtask (or {subtasks}, an add_links / add_note / update_criterion ack or a question result) carrying
    // taskId: its task becomes current. An older server's add_note answered the task (no taskId): args.taskId.
    const sub = tool === 'add_subtasks' ? result && Array.isArray(result.subtasks) && result.subtasks[0] : result;
    // A failed question call (no result) must not switch tasks, e.g. ask_human on a done task.
    const taskId = (sub && sub.taskId) || (QUESTION_TOOLS.has(tool) ? null : args.taskId);
    if (taskId && taskId !== state.taskId) {
      patch.taskId = taskId;
      patch.taskTitle = null;
      patch.lastRemindedAt = null;
    }
  }

  const inSubagent = sessionActor(input, state).inSubagent;
  if (inSubagent) {
    for (const k of SESSION_ONLY_KEYS) delete patch[k];
    rebindDelegated(input, tool, result);
  }
  if (Object.keys(patch).length > 0) saveState(sessionId, patch);
  if (!inSubagent)
    await trackSubtaskTransitions(sessionId, subtaskTransitions(tool, result, args), input.transcript_path);
});
