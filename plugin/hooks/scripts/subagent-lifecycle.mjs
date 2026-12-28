// Subagents on the board: one subtask and one agentId per subagent of the session's current task.
// - PreToolUse on Agent / Task: remembers the call's prompt / description / subagent_type in a pending file
//   (SubagentStart carries no prompt).
// - SubagentStart: claims its pending call (an atomic rename of `<toolUseId>.json` to `<toolUseId>.claimed`, so each
//   call is claimed once): exactly the one named by Claude Code's `subagents/agent-<id>.meta.json` (toolUseId), else a
//   guess (same subagent_type and description first, then the oldest) whose prompt is replaced by the subagent's own
//   transcript prompt when that is already written. Claude Code writes the meta and the transcript only after
//   SubagentStart returns, so both are read once (no waiting) and in practice every start guesses. A guess is
//   ambiguous when the burst's calls of its type (pending `.json` plus `.claimed` within the last 15 s) name more than
//   one delegation target (a guessed delegated call), or include any delegated call (a guessed unmarked call, or none
//   claimed): a delegated subagent is then told to read its task from the `AWM-Delegate:` line of its own prompt
//   instead of a task id, and registered with a role only when all those delegated calls share it. An ambiguous
//   unmarked guess still gets its subtask of the current task (if any), and is told to prefer an `AWM-Delegate:` line
//   of its prompt; without a current task it is registered and mapped without a task. A mapping bound by a guess is
//   checked again on the subagent's first hook (verifySubagent in lib.mjs). Then it
//   creates a subtask titled after it, registers the subagent as `<parent agent>/sub-<8 chars of agent_id>` (presenting
//   the secret saved in `<sid>.creds/` when Claude Code starts the same subagent again, e.g. a resumed background
//   orchestrator, so the board keeps it), saves the
//   mapping (`autoSubtask` when it created the subtask itself; verifySubagent deletes that subtask when it later
//   rebinds the subagent to another one), sets the subtask in_progress and tells the subagent
//   its agentId and subtask. In a mixed burst of one type, an unmarked subagent that took a delegated call loses
//   its step that way (the delegate that guessed its call deletes the subtask on rebind): verifySubagent flags it
//   `needsStep` and restoreStepSubtask creates a new step for it, titled after its real prompt.
//   A delegate-type start (DELEGATE_AGENT_TYPES: awm:implementer / awm:orchestrator) never claims an unmarked call of
//   another type, and when nothing tells its task (no claimed call, transcript not written yet) it gets no subtask on
//   the session's task: it is registered, its mapping is saved `unbound` (verifySubagent binds it from its prompt's
//   marker on its first hook) and it is told to read its task from its `AWM-Delegate:` line. An undelegated subagent
//   started inside a mapped subagent (parentSubagent: meta parentAgentId, else the call's callerAgentId) becomes a
//   step of that spawner's task, written as the spawner's agent, not of the session's current task.
//   Tool-less built-in types (TOOLLESS_AGENT_TYPES, e.g. claude-code-guide) are not registered and get no AWM
//   instruction line; the hook still records their subtask and report. Light plugin agents (LIGHT_AGENT_TYPES:
//   awm:inbox-digest, awm:test-runner) get no subtask and no agentId; inbox-digest is told the parent's agentId.
// - PreToolUse on SubagentHandback (inside a subagent): saves the hand-back message as the subagent's report. A
//   subagent that reports through SubagentHandback (auto mode, background agents) leaves no report in
//   `last_assistant_message`.
// - SubagentStop: records the subagent's report (its SubagentHandback message, saved or read from its transcript, else
//   `last_assistant_message`, else the last assistant text of its transcript) as the subtask's report note, its effort
//   (seconds since SubagentStart, tokens of its whole transcript) and closes the step (done; blocked when there is no
//   report or its first line is `AWM-Result: blocked`). Every write may be queued in the outbox. A park record of the
//   subagent on the board, or a first line `AWM-Result: parked`, writes nothing and keeps the mapping (of a step or of
//   an own task) without its hand-back; the SubagentStart of the wake moves `startedAt` by the parked time.
// - Delegation (/awm:awm-delegate): a prompt line `AWM-Delegate: task=<id> [subtask=<id>] [role=<role>]` names the
//   subagent's own AWM task (no subtask is created; the subagent claims and finishes the task itself) or an existing
//   subtask (used instead of a new one), and the role it is registered with. It works without a current task.
// - `hooks.subagents: false` in .claude/awm.json turns all of it off (e.g. an orchestrator that gives its subagents
//   their own AWM tasks).
import {
  createReadStream,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  BOARD_REVIEW_AGENT_TYPE,
  INBOX_DIGEST_AGENT_TYPE,
  isDelegateAgentType,
  isToollessAgentType,
  lightAgentType,
  REVIEWER_AGENT_TYPE,
} from './agent-types.mjs';
import { parseDelegateMarker } from './delegate-marker.mjs';
import {
  agentCredentialOf,
  agentHeaders,
  agentName,
  agentSecretFor,
  api,
  debug,
  effortOf,
  emit,
  loadState,
  loadSubagent,
  loadSubagentCredential,
  loadSubagentStep,
  main,
  PROTOCOL_VERSION,
  parentSubagent,
  pendingDir,
  pendingPath,
  plainAgentId,
  projectIdentity,
  readSubagentMeta,
  rememberSecret,
  removeStraySubtask,
  removeSubagent,
  restoreStepSubtask,
  saveSubagent,
  saveSubagentCredential,
  saveSubagentStep,
  secretPatch,
  sendOrQueue,
  subagentPrompt,
  subtaskTitle,
  TRANSCRIPT_MAX_BYTES,
  transcriptUsage,
  verifySubagent,
} from './lib.mjs';
import { hookEnabled } from './settings.mjs';

const PENDING_MAX_AGE_MS = 10 * 60 * 1000;
/** How long a claimed call (`<toolUseId>.claimed`) still counts for the ambiguity check of a parallel start. */
const CLAIMED_KEEP_MS = 15 * 1000;
const PROMPT_MAX = 2000;
const REPORT_MAX = 2000;

const errText = (err) => (err && err.message ? err.message : String(err));

/** `text` cut to `max` chars, the last one being `…` when it was longer. */
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The `.claimed` name of a pending `.json` file. */
const claimedFile = (file) => file.replace(/\.json$/, '.claimed');

/**
 * Deletes pending `.json` files older than 10 minutes (a call whose subagent never started) and `.claimed` files
 * older than CLAIMED_KEEP_MS. Never throws.
 */
function prunePending(dir, now = Date.now()) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const maxAge = name.endsWith('.json') ? PENDING_MAX_AGE_MS : name.endsWith('.claimed') ? CLAIMED_KEEP_MS : null;
    if (maxAge === null) continue;
    const file = join(dir, name);
    try {
      if (now - statSync(file).mtimeMs > maxAge) unlinkSync(file);
    } catch {
      // ignore
    }
  }
}

/** PreToolUse on Agent / Task: one pending file per call, keyed by tool_use_id. */
function rememberCall(input) {
  const sessionId = input.session_id;
  if (!/^(?:Agent|Task)$/.test(String(input.tool_name || '')) || !input.tool_use_id) return;
  const args = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const str = (v) => (typeof v === 'string' ? v : '');
  // A delegated call (marker in the prompt) is remembered without a current task: it names its own task. So is a
  // call made inside a subagent (input.agent_id): the started agent may act for that subagent.
  if (!loadState(sessionId).taskId && !parseDelegateMarker(str(args.prompt)) && !input.agent_id) return;
  const dir = pendingDir(sessionId);
  prunePending(dir);
  mkdirSync(dir, { recursive: true });
  const toolUseId = String(input.tool_use_id);
  const entry = {
    toolUseId,
    subagentType: str(args.subagent_type),
    description: str(args.description),
    prompt: str(args.prompt).slice(0, PROMPT_MAX),
    at: new Date().toISOString(),
    // The subagent making the call (a nested spawn): the parent of a light agent while its meta is not written yet.
    ...(input.agent_id ? { callerAgentId: String(input.agent_id) } : {}),
  };
  writeFileSync(pendingPath(sessionId, toolUseId), JSON.stringify(entry));
}

/**
 * Claims one pending file: an atomic rename of `<toolUseId>.json` to `<toolUseId>.claimed` (its mtime then set to
 * now, the claim time the ambiguity check counts from). Exactly one start wins a file; false when another start took
 * it first (ENOENT) or the rename failed.
 */
function claimFile(file) {
  const claimed = claimedFile(file);
  try {
    renameSync(file, claimed);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') debug(`pending claim failed: ${errText(err)}`);
    return false;
  }
  try {
    const now = new Date();
    utimesSync(claimed, now, now);
  } catch {
    // pruned meanwhile: the claim still holds
  }
  return true;
}

/** A pending entry (`{toolUseId, subagentType, description, prompt, at}`), or null when missing / corrupt. */
function readEntry(file) {
  try {
    const e = JSON.parse(readFileSync(file, 'utf8'));
    return e && typeof e === 'object' && !Array.isArray(e) ? e : null;
  } catch {
    return null;
  }
}

/** Claims the pending file of exactly this Agent call (`toolUseId`); null when it is not there (or already claimed). */
function claimExact(sessionId, toolUseId) {
  const file = pendingPath(sessionId, toolUseId);
  const entry = readEntry(file);
  return entry && claimFile(file) ? entry : null;
}

/**
 * Claims the pending call for a starting subagent. Exact when the subagent's meta names its Agent call
 * (`{entry, exact: true}`). Claude Code writes the meta only after SubagentStart returns, so it is read once, not
 * waited for (it helps should Claude Code ever write it earlier). Otherwise a guess (parallel subagents can swap
 * calls here; verifySubagent corrects the mapping later from the subagent's prompt): the oldest one whose
 * subagentType equals `agentType` (case-insensitive) and whose description equals the meta's, then the oldest of that
 * type, else the oldest. Returns `{entry, exact}` or null.
 */
function claimPending(sessionId, agentType, meta) {
  if (meta && typeof meta.toolUseId === 'string' && meta.toolUseId) {
    const entry = claimExact(sessionId, meta.toolUseId);
    if (entry) return { entry, exact: true };
  }
  const guessed = guessPending(
    sessionId,
    agentType,
    meta && typeof meta.description === 'string' ? meta.description : '',
  );
  return guessed ? { entry: guessed, exact: false } : null;
}

/** The entries whose subagentType equals `agentType` (case-insensitive). */
function ofType(entries, agentType) {
  const type = String(agentType || '').toLowerCase();
  return type ? entries.filter((e) => String(e.subagentType || '').toLowerCase() === type) : [];
}

function guessPending(sessionId, agentType, description) {
  const dir = pendingDir(sessionId);
  prunePending(dir);
  let names;
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return null;
  }
  const entries = [];
  for (const name of names) {
    const e = readEntry(join(dir, name));
    if (e) entries.push({ ...e, file: join(dir, name) });
  }
  const time = (e) => Date.parse(e.at) || 0;
  entries.sort((a, b) => time(a) - time(b) || a.file.localeCompare(b.file));
  const matching = ofType(entries, agentType);
  const described = description ? matching.filter((e) => e.description === description) : [];
  // A delegate-type start (awm:implementer / awm:orchestrator) never takes an unmarked call of another type.
  const rest = entries.filter(
    (e) => !matching.includes(e) && (!isDelegateAgentType(agentType) || parseDelegateMarker(e.prompt)),
  );
  for (const e of [...described, ...matching.filter((m) => !described.includes(m)), ...rest]) {
    if (!claimFile(e.file)) continue;
    const { file: _file, ...entry } = e;
    return entry;
  }
  return null;
}

/**
 * The calls a guessed start may belong to: the pending `.json` entries plus the `.claimed` ones claimed within
 * CLAIMED_KEEP_MS (the subagents of the same burst), only those of `agentType` (case-insensitive; all when none is).
 * Each call once; a `.json` claimed between listing and reading is read as `.claimed`.
 */
function burstCandidates(sessionId, agentType, now = Date.now()) {
  const dir = pendingDir(sessionId);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const byCall = new Map();
  for (const name of names) {
    const json = name.endsWith('.json');
    if (!json && !name.endsWith('.claimed')) continue;
    const key = name.replace(/\.(?:json|claimed)$/, '');
    if (byCall.has(key)) continue;
    const file = join(dir, name);
    let entry = null;
    if (json) entry = readEntry(file) || readEntry(claimedFile(file));
    else {
      try {
        if (now - statSync(file).mtimeMs <= CLAIMED_KEEP_MS) entry = readEntry(file);
      } catch {
        // pruned meanwhile
      }
    }
    if (entry) byCall.set(key, entry);
  }
  const all = [...byCall.values()];
  const matching = ofType(all, agentType);
  return matching.length ? matching : all;
}

/** Delegation target of a call: taskId + subtaskId of its AWM-Delegate marker; a call without one is its own. */
const targetOf = (entry, i) => {
  const m = parseDelegateMarker(entry.prompt);
  return m ? `task:${m.taskId}/${m.subtaskId || ''}` : `call:${entry.toolUseId || i}`;
};

/** How a subagent works from its own `AWM-Delegate:` line (the start hook could not tell its task). */
const DELEGATE_LINE_HELP =
  'With a subtask: use its subtaskId for add_note / add_links. With only a task: claim_task it and work through its subtasks.';

// The five rules of a subagent's start context, in the variant of what it owns (a task, a step, or not known yet).
const GUIDE_POINTER = 'Everything else: MCP resource awm://guide.';
const RULE_HEARTBEAT = '1 heartbeat: every AWM call carries your agentId; make one at least every 10 min.';
const RULE_NOTE = '3 add_note for blockers (a subtask "blocked" plus the note when something external stops you).';
const RULE_LINKS = '4 add_links after commits (the plugin links its own).';
const RULES = {
  task: `Rules: ${RULE_HEARTBEAT} 2 update_subtask in_progress before, done after each subtask. ${RULE_NOTE} ${RULE_LINKS} 5 handoff: update_task status "done" ("in_review" when the project requires review) with summary {changed, files, remaining}. ${GUIDE_POINTER}`,
  step: `Rules: ${RULE_HEARTBEAT} 2 update_subtask: leave statuses to the orchestrator. ${RULE_NOTE} ${RULE_LINKS} 5 handoff: your final message is the step's report. ${GUIDE_POINTER}`,
  either: `Rules: ${RULE_HEARTBEAT} 2 update_subtask in_progress/done only for a task you own (a step: leave statuses to the orchestrator). ${RULE_NOTE} ${RULE_LINKS} 5 handoff: update_task summary {changed, files, remaining} for a task you own; for a step your final message is the report. ${GUIDE_POINTER}`,
};

/** The role every delegated candidate names, or null when they differ or name none. */
function sharedRole(candidates) {
  const roles = new Set();
  for (const e of candidates) {
    const m = parseDelegateMarker(e.prompt);
    if (m) roles.add(m.role || '');
  }
  const [role] = roles;
  return roles.size === 1 && role ? role : null;
}

/** First 8 chars of the agent_id after a leading `agent-` (real ids may all start with it). */
const subagentSuffix = (id) =>
  String(id)
    .replace(/^agent-/i, '')
    .slice(0, 8) || String(id).slice(0, 8);

/**
 * PreToolUse on SubagentHandback inside a known subagent: keeps the hand-back message (the subagent's report) in its
 * mapping for SubagentStop.
 */
function rememberHandback(input) {
  const sub = loadSubagent(input.session_id, input.agent_id);
  if (!sub) return;
  const args = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const message = typeof args.message === 'string' ? args.message.trim() : '';
  if (!message) return;
  saveSubagent(input.session_id, input.agent_id, { ...sub, handback: clip(message, REPORT_MAX) });
}

/** Text of an assistant message's content (string, or the joined text blocks). */
function contentText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

/**
 * The report in a subagent transcript: `{handback, text}` = the message of its last SubagentHandback call and its
 * last non-empty assistant text ('' when none). Never throws; a missing or oversized file gives empty strings.
 */
async function transcriptReport(path, { maxBytes = TRANSCRIPT_MAX_BYTES } = {}) {
  const found = { handback: '', text: '' };
  if (!path) return found;
  try {
    if (statSync(path).size > maxBytes) return found;
    const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.includes('"assistant"')) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || entry.type !== 'assistant' || !entry.message) continue;
      const { content } = entry.message;
      const text = contentText(content);
      if (text) found.text = text;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        const message = b && b.type === 'tool_use' && b.name === 'SubagentHandback' && b.input ? b.input.message : null;
        if (typeof message === 'string' && message.trim()) found.handback = message.trim();
      }
    }
  } catch {
    // unreadable: whatever was found so far
  }
  return found;
}

/** `parked` / `done` / `blocked` of the report's first non-empty line `AWM-Result: <value> ...`, else null. */
function resultOf(report) {
  const m = /^AWM-Result:[ \t]*(parked|done|blocked)(?![\w-])/.exec(report.trimStart());
  return m ? m[1] : null;
}

/**
 * Whether the board holds a park record of `agentId` on the task. False when the board cannot be read: the report's
 * result line then decides alone.
 */
async function parkRecord(taskId, agentId) {
  if (!agentId) return null;
  try {
    const found = await api(`/api/tasks/${encodeURIComponent(taskId)}`, { headers: agentHeaders(agentId) });
    return found?.parked?.find((p) => p.agentId === plainAgentId(agentId)) ?? null;
  } catch (err) {
    debug(`park record not read: ${errText(err)}`);
    return null;
  }
}

/** The whole SubagentStart context of a subagent the board gave no credential: it must not call AWM tools (AWM-545). */
export const NO_AWM_IDENTITY =
  'You have no AWM identity in this run: do not call AWM tools (they will fail with 403); report progress and results to your parent in your final message.';

function emitContext(additionalContext) {
  emit({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext } });
}

/**
 * SubagentStart of a light plugin agent (LIGHT_AGENT_TYPES): no subtask, no agent. inbox-digest is told to act as the
 * parent agent (the inbox is the parent's); test-runner gets nothing (its result goes back to the parent). The parent is
 * the subagent that spawned it when that one has its own AWM agent (a nested spawn, e.g. from an orchestrator), else
 * the session's agent.
 */
function lightStart(light, state, sessionId) {
  if (!light || light === 'awm:test-runner' || !state.agentId) return;
  const credential = agentSecretFor(state.agentId, sessionId) ? agentCredentialOf(state.agentId, sessionId) : '';
  if (!credential) {
    emitContext(NO_AWM_IDENTITY);
    return;
  }
  const who = state.agentName ? ` "${state.agentName}"` : '';
  const project = state.projectId ? ` (projectId ${state.projectId})` : '';
  const what =
    light === INBOX_DIGEST_AGENT_TYPE
      ? '(read_messages and the like); the inbox belongs to it'
      : light === REVIEWER_AGENT_TYPE
        ? 'and pass it as --agent to awm-review.mjs apply; the review subtasks are filed as it'
        : 'unless your prompt names another agentId; your notes and message are written as it';
  emit({
    hookSpecificOutput: {
      hookEventName: 'SubagentStart',
      additionalContext: `You work on the AWM board as your parent agent${who}: pass its agentId ${credential}${project} to every AWM call ${what}. Skip register_agent; the AWM plugin creates no subtask for you.`,
    },
  });
}

/**
 * The AWM agentId of the agent that started this subagent (sent as `parentAgentId` on registration, CONTRACT "Agent parent"):
 * the mapped subagent that spawned it (Claude Code meta `parentAgentId`, else the call's callerAgentId), else the
 * session's own agent; plain id (never a credential), null when none is known.
 */
function subagentParentAgentId(input, meta, callerId, state) {
  const parent = parentSubagent(input, meta, callerId);
  const id = (parent && parent.agentId) || (state && state.agentId) || '';
  return id ? plainAgentId(id) : null;
}

async function subagentStart(input) {
  const sessionId = input.session_id;
  const subagentId = input.agent_id;
  if (!subagentId) return;
  // The wake of a parked subagent: it keeps its mapping, identity and history, so nothing to claim, register or say.
  // Its effort must not count the parked time.
  const parked = loadSubagent(sessionId, subagentId);
  if (parked?.parkedAt) {
    const { parkedAt, parkDeadline, ...rest } = parked;
    const startedAt = new Date(Date.parse(rest.startedAt) + Date.now() - Date.parse(parkedAt)).toISOString();
    saveSubagent(sessionId, subagentId, { ...rest, startedAt });
    return;
  }
  const state = loadState(sessionId);
  const agentType = typeof input.agent_type === 'string' ? input.agent_type : '';
  // Read once: Claude Code writes it after SubagentStart returns, so it is (so far) never there yet.
  const meta = readSubagentMeta(input);
  const claimed = claimPending(sessionId, agentType, meta);
  let pending = claimed ? claimed.entry : null;
  // Light plugin agents: matched by agent_type, else by the subagent_type of the call (tolerant of the format).
  const light = lightAgentType(agentType) || lightAgentType(pending && pending.subagentType);
  const callerId = pending && typeof pending.callerAgentId === 'string' ? pending.callerAgentId : null;
  if (light) {
    const parent = parentSubagent(input, meta, callerId);
    const identity =
      parent && parent.agentId ? { ...state, agentId: parent.agentId, agentName: parent.agentName || null } : state;
    lightStart(light, identity, sessionId);
    return;
  }
  // The subagent's own prompt (its transcript), when already written, beats a guessed pending call: parallel
  // subagents starting at once can claim each other's call.
  const prompt = claimed && claimed.exact ? null : subagentPrompt(input);
  if (prompt !== null) {
    const own = prompt.slice(0, PROMPT_MAX);
    // A guessed call with another prompt is a sibling's: its description would mistitle this step.
    const description = pending && pending.prompt === own ? pending.description : '';
    pending = { ...(pending || {}), prompt: own, description };
  }
  const verified = Boolean((claimed && claimed.exact) || prompt !== null);
  const toolless = isToollessAgentType(agentType);
  const delegated = parseDelegateMarker(pending && pending.prompt);
  // A delegate-type agent whose task nothing tells: never a step of the session's task (it may belong to another
  // orchestrator of the same session); it reads its task from its own prompt.
  const unbound =
    !delegated && !verified && (isDelegateAgentType(agentType) || isDelegateAgentType(pending && pending.subagentType));
  // Without a delegation marker the subagent becomes a step of its spawner's task: the mapped subagent that started
  // it (a nested spawn, e.g. an Explore from an implementer), else the session's current task.
  const spawner = delegated || unbound ? null : parentSubagent(input, meta, callerId);
  const owner =
    spawner && spawner.taskId ? { taskId: spawner.taskId, agentId: spawner.agentId || state.agentId } : state;
  // A guessed binding is ambiguous when the burst's calls of this type could belong to another delegated subagent: a
  // delegated guess when they name more than one target, an unmarked guess (or no claimed call) when any of them is
  // delegated (this start may be one of those delegates). The subagent then reads its task from its own prompt, and
  // the role is used only when all delegated calls share it.
  const candidates = !verified && !unbound ? burstCandidates(sessionId, agentType) : [];
  const ambiguous = delegated
    ? new Set(candidates.map(targetOf)).size > 1
    : candidates.some((e) => parseDelegateMarker(e.prompt));
  const hasOwner = Boolean(owner.taskId && owner.agentId);
  if (!delegated && !unbound && !ambiguous && !hasOwner) return;
  // An ambiguous unmarked start without a current task: registered and mapped, but no task until its prompt tells.
  const orphan = !delegated && !unbound && !hasOwner;
  const taskId = delegated ? delegated.taskId : unbound || orphan ? null : owner.taskId;
  const title = subtaskTitle(pending, agentType);
  const role = ambiguous ? sharedRole(candidates) : delegated ? delegated.role : unbound ? 'implementer' : null;
  if (ambiguous)
    debug(`subagent ${subagentId}: ambiguous binding (${candidates.length} parallel calls), guessed task ${taskId}`);

  // Delegated: its own task (no subtask) or the named subtask; otherwise a new subtask of the current task.
  let subtaskId = delegated ? delegated.subtaskId : null;
  if (!delegated && !unbound && !orphan) {
    // Claude Code fires SubagentStart again when it resumes a subagent (SubagentStop closed its step and removed the
    // mapping): the earlier step of the same task is reopened below instead of creating a second one.
    const earlier = loadSubagentStep(sessionId, subagentId);
    if (earlier && earlier.taskId === taskId) subtaskId = earlier.subtaskId;
  }
  if (!delegated && !unbound && !orphan && !subtaskId) {
    try {
      const created = await api(`/api/tasks/${encodeURIComponent(taskId)}/subtasks`, {
        method: 'POST',
        body: { titles: [title] },
        headers: agentHeaders(owner.agentId),
      });
      subtaskId = Array.isArray(created) && created[0] && typeof created[0].id === 'string' ? created[0].id : '';
    } catch (err) {
      debug(`subagent subtask not created: ${errText(err)}`);
      if (!toolless) emitContext(NO_AWM_IDENTITY);
      return;
    }
    if (!subtaskId) {
      if (!toolless) emitContext(NO_AWM_IDENTITY);
      return;
    }
    saveSubagentStep(sessionId, subagentId, { taskId, subtaskId });
  }

  const name = `${state.agentName || agentName(sessionId)}/sub-${subagentSuffix(subagentId)}`;
  const identity = projectIdentity(input.cwd || process.cwd());
  let registered = null;
  let noCredential = false;
  // A tool-less agent could not use its agentId: no registration, its subtask is written as the parent.
  if (!toolless) {
    // A start of a subagent the hook registered before (Claude Code fires SubagentStart again when it resumes a
    // background subagent) presents its secret, so the board keeps it (`kept`) instead of withholding or rotating it.
    const prior = loadSubagentCredential(sessionId, subagentId);
    const priorSecret = prior && prior.agentName === name ? prior.agentSecret : '';
    const parentAgentId = subagentParentAgentId(input, meta, callerId, state);
    const register = (withParent) =>
      api('/api/agents/register', {
        method: 'POST',
        headers: priorSecret ? { 'x-awm-agent-secret': priorSecret } : {},
        body: {
          name,
          project: state.projectName || identity.name,
          rootPath: identity.rootPath || undefined,
          protocolVersion: PROTOCOL_VERSION,
          ...(role ? { role } : {}),
          ...(withParent && parentAgentId ? { parentAgentId } : {}),
        },
      });
    try {
      // A parent the board rejects (400: not an agent of this project) never costs the subagent its identity.
      const r = await register(true).catch((err) => {
        if (!parentAgentId || !err || err.status !== 400) throw err;
        debug(`subagent parent ${parentAgentId} rejected: ${errText(err)}`);
        return register(false);
      });
      if (r && typeof r.agentId === 'string') {
        // The issued secret, else (kept / withheld) the one this subagent already had.
        const agentSecret = secretPatch(r).agentSecret || (prior && prior.agentId === r.agentId ? priorSecret : '');
        registered = agentSecret ? { ...r, agentSecret } : r;
        // An answer that names a credential state but leaves no secret in hand (withheld): no usable identity.
        noCredential = Boolean(r.credential) && !agentSecret;
        rememberSecret(r.agentId, agentSecret);
        saveSubagentCredential(sessionId, subagentId, { agentId: r.agentId, agentName: name, agentSecret });
      }
    } catch (err) {
      debug(`subagent register failed: ${errText(err)}`);
    }
  }
  const subAgentId = registered ? registered.agentId : null;

  // Saved before the PATCH: a hook killed during the PATCH (or an outbox replay) still leaves a mapping that
  // SubagentStop can close. A delegated subagent with its own task has subtaskId null (nothing to close).
  saveSubagent(sessionId, subagentId, {
    subtaskId: subtaskId || null,
    taskId,
    agentId: subAgentId,
    ...(registered && registered.agentSecret ? { agentSecret: registered.agentSecret } : {}),
    agentName: registered ? name : null,
    title,
    startedAt: new Date().toISOString(),
    // Its own type (not the claimed call's): verifySubagent decides from it whether a dropped delegation needs a step.
    ...(agentType ? { agentType } : {}),
    ...(delegated ? { delegated: true, role: delegated.role } : {}),
    // Bound from the exact Agent call or the subagent's own prompt: verifySubagent need not check it again.
    ...(verified ? { verified: true } : {}),
    // A guess among several targets: verifySubagent rebinds it from the subagent's prompt on its first hook.
    ...(ambiguous ? { ambiguous: true } : {}),
    // The hook created this subtask itself (no marker): verifySubagent deletes it when it rebinds the subagent elsewhere.
    ...(!delegated && subtaskId ? { autoSubtask: true } : {}),
    // A delegate-type start the plugin could not match to its call: bound from its prompt on its first hook.
    ...(unbound ? { unbound: true } : {}),
  });

  if (subtaskId) {
    try {
      await sendOrQueue(`/api/subtasks/${encodeURIComponent(subtaskId)}`, {
        method: 'PATCH',
        body: { status: 'in_progress' },
        agentId: subAgentId || owner.agentId,
        sessionId,
      });
    } catch (err) {
      debug(`subagent subtask not set in_progress: ${errText(err)}`);
    }
  }

  // A tool-less agent cannot call AWM: no instruction line (the hook records its subtask and report itself).
  if (toolless) return;
  if (!registered || noCredential) {
    emitContext(NO_AWM_IDENTITY);
    return;
  }
  const lines = [];
  if (registered) {
    const withRole = role ? ` with role ${role}` : '';
    lines.push(
      `You are registered on the AWM board as agent "${name}" (agentId ${agentCredentialOf(registered.agentId)}, projectId ${registered.projectId})${withRole} by the AWM plugin: reuse this agentId (pass it to every AWM call) and skip register_agent.`,
    );
  }
  let rules = RULES.either;
  if (ambiguous && !delegated) {
    // An unmarked guess in a burst with delegated calls: this start may be one of the delegates.
    const own = subtaskId
      ? `Otherwise your step is subtask #${subtaskId} '${title}' of task #${taskId}: use subtaskId ${subtaskId} for add_note / add_links.`
      : 'Otherwise the plugin records no AWM step for you: just return your report.';
    lines.push(
      `Several subagents started at once, some of them delegated, so the plugin cannot tell which Agent call is yours. If your prompt has an "AWM-Delegate:" line at the top, your AWM task (and subtask, if the line names one) is named on the "AWM-Delegate:" line at the top of your prompt: ${DELEGATE_LINE_HELP} ${own}`,
    );
  } else if (ambiguous || unbound) {
    // No task id: the guess may be another delegate's task.
    const why = unbound
      ? 'the plugin could not match you to its Agent call'
      : 'several delegated subagents started at once, so the plugin cannot tell which one is yours';
    lines.push(
      `Your AWM task (and subtask, if the line names one) is named on the "AWM-Delegate:" line at the top of your prompt; ${why}. ${DELEGATE_LINE_HELP}`,
    );
  } else if (delegated && !subtaskId) {
    rules = RULES.task;
    lines.push(
      `Your AWM task is #${taskId} (delegated to you): claim_task it and work through its subtasks; the orchestrator reads your handoff. The plugin links your commits to it.`,
    );
  } else if (delegated) {
    rules = RULES.step;
    lines.push(
      `Your step is subtask #${subtaskId} of task #${taskId} (delegated to you): use subtaskId ${subtaskId} for add_note / add_links.`,
    );
  } else {
    rules = RULES.step;
    lines.push(
      `Your step is subtask #${subtaskId} '${title}' of task #${taskId}. If your prompt assigns you another AWM task or subtask, work on that one instead (this step only records your report). Otherwise use subtaskId ${subtaskId} for add_note / add_links. With no AWM tools, just return your report.`,
    );
  }
  lines.push(rules);
  emit({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: lines.join(' ') } });
}

async function subagentStop(input) {
  const sessionId = input.session_id;
  const subagentId = input.agent_id;
  const loaded = loadSubagent(sessionId, subagentId);
  if (!loaded) return;
  // At stop the transcript exists: a mapping not verified yet is checked now (a rebind sends the report to the marker's
  // subtask), and the subtask the start hook created for a rebound mapping is deleted before main()'s after-step,
  // which no longer finds the mapping once it is removed here. An unmarked subagent that had taken a delegated call
  // gets its step subtask restored first, so its report is recorded.
  const sub = await restoreStepSubtask(input, await removeStraySubtask(input, verifySubagent(input, loaded)));
  // A mapping without a task has nothing to park or close.
  if (!sub.taskId) {
    removeSubagent(sessionId, subagentId);
    return;
  }
  const agentId = sub.agentId || loadState(sessionId).agentId;
  // The SubagentHandback message is the report (last_assistant_message then holds only closing text, if any).
  const last = typeof input.last_assistant_message === 'string' ? input.last_assistant_message.trim() : '';
  const saved = typeof sub.handback === 'string' ? sub.handback.trim() : '';
  const fromTranscript = saved ? null : await transcriptReport(input.agent_transcript_path);
  // The transcript still ends its hand-backs with the parked one when the woken agent answers in plain text.
  const stale = fromTranscript && clip(fromTranscript.handback, REPORT_MAX) === sub.parkedHandback;
  const handback = fromTranscript && !stale ? fromTranscript.handback : '';
  const report = saved || handback || last || (fromTranscript && fromTranscript.text) || '';
  const result = resultOf(report);
  // Parked (AWM-679): an interim stop, so the step stays in_progress and the mapping stays for the next one. Only the
  // subagent's own record counts, never that of the session's agent.
  const record = await parkRecord(sub.taskId, sub.agentId);
  if (result === 'parked' || record) {
    const { handback: _read, ...rest } = sub;
    const seen = fromTranscript || (await transcriptReport(input.agent_transcript_path));
    const parkedHandback = clip(seen.handback || saved, REPORT_MAX);
    const parkedAt = new Date().toISOString();
    // parkDeadline keeps the mapping past the 24 h prune (pruneSubagentFiles).
    saveSubagent(sessionId, subagentId, { ...rest, parkedAt, parkDeadline: record?.deadline, parkedHandback });
    return;
  }
  // A delegated subagent with its own task reports through that task's handoff: only forget the mapping. Its task is not
  // released here: an orchestrator also stops each time it waits for its background subagents and is started again
  // (AWM-816); the board orphans the task of an agent that stays silent.
  // A mapping without a subtask (e.g. a delegated one that verifySubagent found unmarked) has nothing to close either.
  if (!sub.subtaskId) {
    removeSubagent(sessionId, subagentId);
    return;
  }
  const agentType = typeof input.agent_type === 'string' && input.agent_type ? input.agent_type : 'subagent';
  const text = report
    ? `Subagent report (${agentType}):\n\n${clip(report, REPORT_MAX)}`
    : 'Subagent ended without a final report (error or interrupted).';
  try {
    await sendOrQueue(`/api/tasks/${encodeURIComponent(sub.taskId)}/notes`, {
      method: 'POST',
      body: { text, subtaskId: sub.subtaskId },
      agentId,
      sessionId,
    });
  } catch (err) {
    debug(`subagent report note failed: ${errText(err)}`);
  }
  const effort = agentId
    ? effortOf(sub.startedAt, await transcriptUsage(input.agent_transcript_path, null, null, { sidechain: true }))
    : null;
  if (!agentId) debug('no agentId for the subagent or its session: subagent effort not sent');
  if (effort) {
    try {
      await sendOrQueue(`/api/subtasks/${encodeURIComponent(sub.subtaskId)}`, {
        method: 'PATCH',
        body: { effort },
        agentId,
        sessionId,
      });
    } catch (err) {
      debug(`subagent effort not sent: ${errText(err)}`);
    }
  }
  try {
    await sendOrQueue(`/api/subtasks/${encodeURIComponent(sub.subtaskId)}`, {
      method: 'PATCH',
      body: { status: report && result !== 'blocked' ? 'done' : 'blocked' },
      agentId,
      sessionId,
    });
  } catch (err) {
    debug(`subagent subtask not closed: ${errText(err)}`);
  }
  removeSubagent(sessionId, subagentId);
}

await main(async (input) => {
  if (!input.session_id) return;
  // Repo setting hooks.subagents: false turns the whole hook off (no pending files, no subtask, no registration).
  if (!hookEnabled(input.cwd || process.cwd(), 'subagents')) return;
  switch (input.hook_event_name) {
    case 'PreToolUse':
      if (input.tool_name === 'SubagentHandback') rememberHandback(input);
      else rememberCall(input);
      return;
    case 'SubagentStart':
      await subagentStart(input);
      return;
    case 'SubagentStop':
      await subagentStop(input);
  }
});
