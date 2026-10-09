// Subagents on the board: one subtask and one agentId per subagent of the session's current task.
// - PreToolUse on Agent / Task: remembers the call's prompt / description / subagent_type in a pending file
//   (SubagentStart carries no prompt).
// - SubagentStart: claims the oldest pending call (same subagent_type first), creates a subtask titled after it,
//   registers the subagent as `<parent agent>/sub-<8 chars of agent_id>`, saves the mapping, sets the subtask
//   in_progress and tells the subagent its agentId and subtask.
// - SubagentStop: records the subagent's final message as the subtask's report note, its effort (seconds since
//   SubagentStart, tokens of its whole transcript) and closes the step (done, or blocked when there is no final
//   message). Every write may be queued in the outbox.
// - `hooks.subagents: false` in .claude/awm.json turns all of it off (e.g. an orchestrator that gives its subagents
//   their own AWM tasks).
import { readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  PROTOCOL_VERSION,
  agentHeaders,
  agentName,
  api,
  debug,
  effortOf,
  emit,
  loadState,
  loadSubagent,
  main,
  pendingDir,
  pendingPath,
  projectIdentity,
  removeSubagent,
  saveSubagent,
  sendOrQueue,
  transcriptUsage,
} from './lib.mjs';
import { hookEnabled } from './settings.mjs';

const PENDING_MAX_AGE_MS = 10 * 60 * 1000;
const PROMPT_MAX = 2000;
const TITLE_MAX = 120;
const REPORT_MAX = 2000;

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
  if (!loadState(sessionId).taskId) return;
  const args = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const str = (v) => (typeof v === 'string' ? v : '');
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
 * Claims the pending call for a starting subagent: the oldest one whose subagentType equals `agentType`
 * (case-insensitive), else the oldest. Claimed = read, then deleted; a file another subagent deleted first
 * (ENOENT) is skipped. Returns the entry or null.
 */
function claimPending(sessionId, agentType) {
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
  const rest = entries.filter((e) => !matching.includes(e));
  for (const e of [...matching, ...rest]) {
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

/** Subtask title: first non-empty prompt line, else the description, else `Subagent (<type>)`; one line, max 120. */
function subtaskTitle(pending, agentType) {
  const firstLine = String((pending && pending.prompt) || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  const description = String((pending && pending.description) || '').trim();
  const raw = firstLine || description || (agentType ? `Subagent (${agentType})` : 'Subagent');
  return clip(raw.replace(/\s+/g, ' ').trim(), TITLE_MAX);
}

async function subagentStart(input) {
  const sessionId = input.session_id;
  const subagentId = input.agent_id;
  if (!subagentId) return;
  const state = loadState(sessionId);
  if (!state.taskId || !state.agentId) return;
  const taskId = state.taskId;
  const agentType = typeof input.agent_type === 'string' ? input.agent_type : '';
  const title = subtaskTitle(claimPending(sessionId, agentType), agentType);

  let subtaskId;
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

  const name = `${state.agentName || agentName(sessionId)}/sub-${subagentSuffix(subagentId)}`;
  const identity = projectIdentity(input.cwd || process.cwd());
  let registered = null;
  try {
    const r = await api('/api/agents/register', {
      method: 'POST',
      body: {
        name,
        project: state.projectName || identity.name,
        rootPath: identity.rootPath || undefined,
        protocolVersion: PROTOCOL_VERSION,
      },
    });
    if (r && typeof r.agentId === 'string') registered = r;
  } catch (err) {
    debug(`subagent register failed: ${errText(err)}`);
  }
  const subAgentId = registered ? registered.agentId : null;

  // Saved before the PATCH: a hook killed during the PATCH (or an outbox replay) still leaves a mapping that
  // SubagentStop can close.
  saveSubagent(sessionId, subagentId, {
    subtaskId,
    taskId,
    agentId: subAgentId,
    agentName: registered ? name : null,
    title,
    startedAt: new Date().toISOString(),
  });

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

  const lines = [];
  if (registered) {
    lines.push(
      `You are registered on the AWM board as agent "${name}" (agentId ${registered.agentId}, projectId ${registered.projectId}) by the AWM plugin: reuse this agentId (pass it to every AWM call) and skip register_agent.`,
    );
  }
  lines.push(
    `Your step is subtask #${subtaskId} '${title}' of task #${taskId}. If your prompt assigns you another AWM task or subtask, work on that one; this step only records your report. Otherwise use subtaskId ${subtaskId} for add_note / add_links and leave the task status to the orchestrator. When you finish, your final message is recorded as the step's report and the step is closed.`,
  );
  emit({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: lines.join(' ') } });
}

async function subagentStop(input) {
  const sessionId = input.session_id;
  const subagentId = input.agent_id;
  const sub = loadSubagent(sessionId, subagentId);
  if (!sub || !sub.subtaskId || !sub.taskId) return;
  const agentId = sub.agentId || loadState(sessionId).agentId;
  const report = typeof input.last_assistant_message === 'string' ? input.last_assistant_message.trim() : '';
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
  const effort = agentId ? effortOf(sub.startedAt, await transcriptUsage(input.agent_transcript_path, null, null)) : null;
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
      rememberCall(input);
      return;
    case 'SubagentStart':
      await subagentStart(input);
      return;
    case 'SubagentStop':
      await subagentStop(input);
  }
});
