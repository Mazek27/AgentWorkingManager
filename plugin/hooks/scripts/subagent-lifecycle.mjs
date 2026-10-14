// Subagents on the board: one subtask and one agentId per subagent of the session's current task.
// - PreToolUse on Agent / Task: remembers the call's prompt / description / subagent_type in a pending file
//   (SubagentStart carries no prompt).
// - SubagentStart: claims its pending call: exactly the one named by Claude Code's `subagents/agent-<id>.meta.json`
//   (toolUseId, polled briefly), else a guess (same subagent_type and description first, then the oldest) whose prompt
//   is replaced by the subagent's own transcript prompt when that is already written; a mapping bound by a guess is
//   checked again on the subagent's first hook (verifySubagent in lib.mjs). Then it creates a subtask titled after it,
//   registers the subagent as `<parent agent>/sub-<8 chars of agent_id>`, saves the mapping, sets the subtask
//   in_progress and tells the subagent its agentId and subtask.
//   Tool-less built-in types (TOOLLESS_AGENT_TYPES, e.g. claude-code-guide) are not registered and get no AWM
//   instruction line; the hook still records their subtask and report. Light plugin agents (LIGHT_AGENT_TYPES:
//   awm:inbox-digest, awm:test-runner) get no subtask and no agentId; inbox-digest is told the parent's agentId.
// - PreToolUse on SubagentHandback (inside a subagent): saves the hand-back message as the subagent's report. A
//   subagent that reports through SubagentHandback (auto mode, background agents) leaves no report in
//   `last_assistant_message`.
// - SubagentStop: records the subagent's report (its SubagentHandback message, saved or read from its transcript, else
//   `last_assistant_message`, else the last assistant text of its transcript) as the subtask's report note, its effort
//   (seconds since SubagentStart, tokens of its whole transcript) and closes the step (done, or blocked when there is
//   no report). Every write may be queued in the outbox.
// - Delegation (/awm:awm-delegate): a prompt line `AWM-Delegate: task=<id> [subtask=<id>] [role=<role>]` names the
//   subagent's own AWM task (no subtask is created; the subagent claims and finishes the task itself) or an existing
//   subtask (used instead of a new one), and the role it is registered with. It works without a current task.
// - `hooks.subagents: false` in .claude/awm.json turns all of it off (e.g. an orchestrator that gives its subagents
//   their own AWM tasks).
import { createReadStream, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  PROTOCOL_VERSION,
  TRANSCRIPT_MAX_BYTES,
  agentHeaders,
  agentName,
  api,
  debug,
  effortOf,
  emit,
  loadState,
  loadSubagent,
  main,
  parentSubagent,
  pendingDir,
  pendingPath,
  projectIdentity,
  readSubagentMeta,
  removeSubagent,
  saveSubagent,
  sendOrQueue,
  subagentFiles,
  subagentPrompt,
  transcriptUsage,
} from './lib.mjs';
import { BOARD_REVIEW_AGENT_TYPE, INBOX_DIGEST_AGENT_TYPE, isToollessAgentType, lightAgentType } from './agent-types.mjs';
import { isDelegateMarkerLine, parseDelegateMarker } from './delegate-marker.mjs';
import { hookEnabled } from './settings.mjs';

const PENDING_MAX_AGE_MS = 10 * 60 * 1000;
const PROMPT_MAX = 2000;
const TITLE_MAX = 120;
const REPORT_MAX = 2000;
const META_WAIT_MS = 1500;
const META_POLL_MS = 100;

const errText = (err) => (err && err.message ? err.message : String(err));

/** `text` cut to `max` chars, the last one being `…` when it was longer. */
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Deletes pending files older than 10 minutes (a call whose subagent never started). Never throws. */
function prunePending(dir, now = Date.now()) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = join(dir, name);
    try {
      if (now - statSync(file).mtimeMs > PENDING_MAX_AGE_MS) unlinkSync(file);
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
  // A delegated call (marker in the prompt) is remembered without a current task: it names its own task.
  if (!loadState(sessionId).taskId && !parseDelegateMarker(str(args.prompt))) return;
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
  };
  writeFileSync(pendingPath(sessionId, toolUseId), JSON.stringify(entry));
}

/**
 * Claude Code's `.meta.json` of the starting subagent (it names the Agent call's `toolUseId`). It is written around
 * the time SubagentStart fires, so it is polled for up to META_WAIT_MS; null when the input has no transcript path
 * or the file does not show up.
 */
async function waitForMeta(input) {
  if (!subagentFiles(input)) return null;
  const until = Date.now() + META_WAIT_MS;
  for (;;) {
    const meta = readSubagentMeta(input);
    if (meta && typeof meta.toolUseId === 'string') return meta;
    if (Date.now() >= until) return meta;
    await new Promise((r) => setTimeout(r, META_POLL_MS));
  }
}

/** Claims the pending file of exactly this Agent call (`toolUseId`); null when it is not there (or already claimed). */
function claimExact(sessionId, toolUseId) {
  const file = pendingPath(sessionId, toolUseId);
  let entry;
  try {
    entry = JSON.parse(readFileSync(file, 'utf8'));
    unlinkSync(file);
  } catch {
    return null;
  }
  return entry && typeof entry === 'object' ? entry : null;
}

/**
 * Claims the pending call for a starting subagent. Exact when the subagent's meta names its Agent call
 * (`{entry, exact: true}`). Otherwise a guess (parallel subagents can swap calls here; verifySubagent corrects the
 * mapping later from the subagent's prompt): the oldest one whose subagentType equals `agentType`
 * (case-insensitive) and whose description equals the meta's, then the oldest of that type, else the oldest.
 * Claimed = read, then deleted; a file another subagent deleted first (ENOENT) is skipped. Returns
 * `{entry, exact}` or null.
 */
function claimPending(sessionId, agentType, meta) {
  if (meta && typeof meta.toolUseId === 'string' && meta.toolUseId) {
    const entry = claimExact(sessionId, meta.toolUseId);
    if (entry) return { entry, exact: true };
  }
  const guessed = guessPending(sessionId, agentType, meta && typeof meta.description === 'string' ? meta.description : '');
  return guessed ? { entry: guessed, exact: false } : null;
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
    try {
      const e = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (e && typeof e === 'object') entries.push({ ...e, file: join(dir, name) });
    } catch {
      // vanished or corrupt: skip
    }
  }
  const time = (e) => Date.parse(e.at) || 0;
  entries.sort((a, b) => time(a) - time(b) || a.file.localeCompare(b.file));
  const type = String(agentType || '').toLowerCase();
  const matching = type ? entries.filter((e) => String(e.subagentType || '').toLowerCase() === type) : [];
  const described = description ? matching.filter((e) => e.description === description) : [];
  const rest = entries.filter((e) => !matching.includes(e));
  for (const e of [...described, ...matching.filter((m) => !described.includes(m)), ...rest]) {
    try {
      unlinkSync(e.file);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      debug(`pending claim failed: ${errText(err)}`);
      continue;
    }
    const { file: _file, ...entry } = e;
    return entry;
  }
  return null;
}

/** First 8 chars of the agent_id after a leading `agent-` (real ids may all start with it). */
const subagentSuffix = (id) => String(id).replace(/^agent-/i, '').slice(0, 8) || String(id).slice(0, 8);

/**
 * Subtask title: first non-empty prompt line (a delegation marker line skipped), else the description, else
 * `Subagent (<type>)`; one line, max 120.
 */
function subtaskTitle(pending, agentType) {
  const firstLine = String((pending && pending.prompt) || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !isDelegateMarkerLine(l));
  const description = String((pending && pending.description) || '').trim();
  const raw = firstLine || description || (agentType ? `Subagent (${agentType})` : 'Subagent');
  return clip(raw.replace(/\s+/g, ' ').trim(), TITLE_MAX);
}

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

/**
 * SubagentStart of a light plugin agent (LIGHT_AGENT_TYPES): no subtask, no agent. inbox-digest is told to act as the
 * parent agent (the inbox is the parent's); test-runner gets nothing (its result goes back to the parent). The parent is
 * the subagent that spawned it when that one has its own AWM agent (a nested spawn, e.g. from an orchestrator), else
 * the session's agent.
 */
function lightStart(light, state) {
  if ((light !== INBOX_DIGEST_AGENT_TYPE && light !== BOARD_REVIEW_AGENT_TYPE) || !state.agentId) return;
  const who = state.agentName ? ` "${state.agentName}"` : '';
  const project = state.projectId ? ` (projectId ${state.projectId})` : '';
  const what =
    light === INBOX_DIGEST_AGENT_TYPE
      ? '(read_messages and the like); the inbox belongs to it'
      : 'unless your prompt names another agentId; your notes and message are written as it';
  emit({
    hookSpecificOutput: {
      hookEventName: 'SubagentStart',
      additionalContext: `You work on the AWM board as your parent agent${who}: pass its agentId ${state.agentId}${project} to every AWM call ${what}. Skip register_agent; the AWM plugin creates no subtask for you.`,
    },
  });
}

async function subagentStart(input) {
  const sessionId = input.session_id;
  const subagentId = input.agent_id;
  if (!subagentId) return;
  const state = loadState(sessionId);
  const agentType = typeof input.agent_type === 'string' ? input.agent_type : '';
  const meta = await waitForMeta(input);
  const claimed = claimPending(sessionId, agentType, meta);
  let pending = claimed ? claimed.entry : null;
  // Light plugin agents: matched by agent_type, else by the subagent_type of the call (tolerant of the format).
  const light = lightAgentType(agentType) || lightAgentType(pending && pending.subagentType);
  if (light) {
    const parent = parentSubagent(input, meta);
    const identity =
      parent && parent.agentId ? { ...state, agentId: parent.agentId, agentName: parent.agentName || null } : state;
    lightStart(light, identity);
    return;
  }
  // The subagent's own prompt (its transcript), when already written, beats a guessed pending call: parallel
  // subagents starting at once can claim each other's call.
  const prompt = claimed && claimed.exact ? null : subagentPrompt(input);
  if (prompt !== null) pending = { ...(pending || {}), prompt: prompt.slice(0, PROMPT_MAX) };
  const verified = Boolean((claimed && claimed.exact) || prompt !== null);
  const toolless = isToollessAgentType(agentType);
  const delegated = parseDelegateMarker(pending && pending.prompt);
  // Without a delegation marker the subagent becomes a step of the session's current task.
  if (!delegated && (!state.taskId || !state.agentId)) return;
  const taskId = delegated ? delegated.taskId : state.taskId;
  const title = subtaskTitle(pending, agentType);

  // Delegated: its own task (no subtask) or the named subtask; otherwise a new subtask of the current task.
  let subtaskId = delegated ? delegated.subtaskId : null;
  if (!delegated) {
    try {
      const created = await api(`/api/tasks/${encodeURIComponent(taskId)}/subtasks`, {
        method: 'POST',
        body: { titles: [title] },
        headers: agentHeaders(state.agentId),
      });
      subtaskId = Array.isArray(created) && created[0] && typeof created[0].id === 'string' ? created[0].id : '';
    } catch (err) {
      debug(`subagent subtask not created: ${errText(err)}`);
      return;
    }
    if (!subtaskId) return;
  }

  const name = `${state.agentName || agentName(sessionId)}/sub-${subagentSuffix(subagentId)}`;
  const identity = projectIdentity(input.cwd || process.cwd());
  let registered = null;
  // A tool-less agent could not use its agentId: no registration, its subtask is written as the parent.
  if (!toolless) {
    try {
      const r = await api('/api/agents/register', {
        method: 'POST',
        body: {
          name,
          project: state.projectName || identity.name,
          rootPath: identity.rootPath || undefined,
          protocolVersion: PROTOCOL_VERSION,
          ...(delegated && delegated.role ? { role: delegated.role } : {}),
        },
      });
      if (r && typeof r.agentId === 'string') registered = r;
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
    agentName: registered ? name : null,
    title,
    startedAt: new Date().toISOString(),
    ...(delegated ? { delegated: true, role: delegated.role } : {}),
    // Bound from the exact Agent call or the subagent's own prompt: verifySubagent need not check it again.
    ...(verified ? { verified: true } : {}),
  });

  if (subtaskId) {
    try {
      await sendOrQueue(`/api/subtasks/${encodeURIComponent(subtaskId)}`, {
        method: 'PATCH',
        body: { status: 'in_progress' },
        agentId: subAgentId || state.agentId,
        sessionId,
      });
    } catch (err) {
      debug(`subagent subtask not set in_progress: ${errText(err)}`);
    }
  }

  // A tool-less agent cannot call AWM: no instruction line (the hook records its subtask and report itself).
  if (toolless) return;
  const lines = [];
  if (registered) {
    const role = delegated && delegated.role ? ` with role ${delegated.role}` : '';
    lines.push(
      `You are registered on the AWM board as agent "${name}" (agentId ${registered.agentId}, projectId ${registered.projectId})${role} by the AWM plugin: reuse this agentId (pass it to every AWM call) and skip register_agent.`,
    );
  }
  if (delegated && !subtaskId) {
    lines.push(
      `Your AWM task is #${taskId} (delegated to you): claim_task it, work through its subtasks, and finish with update_task status "done" (or "in_review" when the project requires review) and a summary {changed, files, remaining}; the orchestrator reads that handoff. The plugin links your commits to this task.`,
    );
  } else if (delegated) {
    lines.push(
      `Your step is subtask #${subtaskId} of task #${taskId} (delegated to you): use subtaskId ${subtaskId} for add_note / add_links and leave the task status to the orchestrator. When you finish, your final message is recorded as the step's report and the step is closed.`,
    );
  } else {
    lines.push(
      `Your step is subtask #${subtaskId} '${title}' of task #${taskId}. If your prompt assigns you another AWM task or subtask, work on that one; this step only records your report. Otherwise use subtaskId ${subtaskId} for add_note / add_links and leave the task status to the orchestrator. If you have no AWM tools, just return your report. When you finish, your final message is recorded as the step's report and the step is closed.`,
    );
  }
  emit({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: lines.join(' ') } });
}

async function subagentStop(input) {
  const sessionId = input.session_id;
  const subagentId = input.agent_id;
  const sub = loadSubagent(sessionId, subagentId);
  if (!sub) return;
  // A delegated subagent with its own task reports through that task's handoff: only forget the mapping.
  // A mapping without a subtask (e.g. a delegated one that verifySubagent found unmarked) has nothing to close either.
  if (!sub.subtaskId || !sub.taskId) {
    removeSubagent(sessionId, subagentId);
    return;
  }
  const agentId = sub.agentId || loadState(sessionId).agentId;
  // The SubagentHandback message is the report (last_assistant_message then holds only closing text, if any).
  const last = typeof input.last_assistant_message === 'string' ? input.last_assistant_message.trim() : '';
  const saved = typeof sub.handback === 'string' ? sub.handback.trim() : '';
  const fromTranscript = saved ? null : await transcriptReport(input.agent_transcript_path);
  const report = saved || (fromTranscript && fromTranscript.handback) || last || (fromTranscript && fromTranscript.text) || '';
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
  const effort = agentId ? effortOf(sub.startedAt, await transcriptUsage(input.agent_transcript_path, null, null, { sidechain: true })) : null;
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
      body: { status: report ? 'done' : 'blocked' },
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
