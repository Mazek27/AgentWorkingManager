// Live tool-call trace (CONTRACT "Tool-call trace", opt-in per project): the tool-trace hook (PostToolUse /
// PostToolUseFailure) appends one line per finished tool call to a per-session, per-agent buffer file and sends the
// buffer as one batch (POST /api/agents/:id/tool-calls) once it holds FLUSH_COUNT calls or its oldest call is
// FLUSH_AGE_MS old; the Stop hook sends what is left. Only {tool, summary, ms, status, at} is ever written: the
// summary is a short safe hint (file basename, command verb, subagent type, MCP tool, URL host), never arguments or
// results. A failed send drops the batch (live data; not queued in the outbox). Nothing here throws.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { agentHeaders, api, debug, safeName, saveState, stateDir } from '../lib.mjs';

export const FLUSH_COUNT = 20;
export const FLUSH_AGE_MS = 5000;
export const SUMMARY_MAX = 120;
/** Max calls per POST (server limit); a buffer that grew past it (send failures) keeps only the newest. */
export const BATCH_MAX = 50;
export const START_TIMEOUT_MS = 1000;
/** How often a session with the trace off asks whether the project has switched it on. */
export const RECHECK_MS = 50_000;

const SUBCOMMAND_TOOLS = new Set(['git', 'gh', 'pnpm', 'npm', 'npx', 'yarn', 'docker', 'kubectl', 'cargo', 'go', 'uv']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'NotebookRead']);

const clip = (s, max = SUMMARY_MAX) => {
  const t = String(s || '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** Basename of a path (either separator), without anything that looks like a query. */
const fileName = (p) => (typeof p === 'string' && p ? basename(p.replace(/\\/g, '/')) : '');

/**
 * The command verb of a shell command: the first word that is not an env assignment (`FOO=bar`, could carry a
 * secret), as a basename, plus the subcommand for git / gh / pnpm / ... (`git commit`). Nothing else of the command.
 */
export function commandVerb(command) {
  const words = String(command || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
  const first = words[i];
  if (!first) return '';
  const verb = fileName(first.replace(/^["'&(]+|["';)]+$/g, ''));
  if (!/^[\w.+-]{1,40}$/.test(verb)) return '';
  const sub = words[i + 1];
  if (SUBCOMMAND_TOOLS.has(verb.replace(/\.exe$/i, '')) && sub && /^[a-z][a-z0-9:-]{0,24}$/.test(sub)) {
    return `${verb} ${sub}`;
  }
  return verb;
}

/** The short safe hint for one call (<= SUMMARY_MAX chars); '' when the tool has none. */
export function summarize(toolName, toolInput) {
  const tool = String(toolName || '');
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (FILE_TOOLS.has(tool)) return clip(fileName(ti.file_path || ti.notebook_path));
  if (SHELL_TOOLS.has(tool)) return clip(commandVerb(ti.command));
  if (tool === 'Agent' || tool === 'Task') return clip(typeof ti.subagent_type === 'string' ? ti.subagent_type : '');
  if (tool === 'Skill') return clip(typeof ti.skill === 'string' ? ti.skill : '');
  if (tool === 'WebFetch') {
    try {
      return clip(new URL(String(ti.url)).hostname);
    } catch {
      return '';
    }
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (mcp) return clip(`${mcp[1].replace(/^plugin_[^_]+_/, '')}: ${mcp[2]}`);
  return '';
}

/** The call's duration in ms from the hook input when Claude Code provides one; else null. */
export function durationOf(input) {
  const r = input && input.tool_response && typeof input.tool_response === 'object' ? input.tool_response : {};
  for (const v of [input && input.duration_ms, input && input.tool_duration_ms, r.duration_ms, r.durationMs]) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.round(v);
  }
  return null;
}

/** ok / error for a hook input: PostToolUseFailure, or a tool_response flagged as an error. */
export function statusOf(input) {
  if (input && input.hook_event_name === 'PostToolUseFailure') return 'error';
  const r = input && input.tool_response;
  if (r && typeof r === 'object' && (r.is_error === true || r.isError === true || r.interrupted === true))
    return 'error';
  return 'ok';
}

// Its PostToolUse fires after SubagentStop removed the subagent's mapping, so the end lands on the parent.
const UNTRACED_TOOLS = new Set(['SubagentHandback']);

/** The trace record of one hook input (never the input's arguments or the response); null for an untraced tool. */
export function traceRecord(input, now = Date.now()) {
  if (UNTRACED_TOOLS.has(input.tool_name)) return null;
  return {
    tool: clip(input.tool_name, 200) || 'unknown',
    summary: summarize(input.tool_name, input.tool_input),
    ms: durationOf(input),
    status: statusOf(input),
    at: new Date(now).toISOString(),
    ...(toolUseIdOf(input) ? { toolUseId: toolUseIdOf(input) } : {}),
  };
}

/** Claude Code's id of the call, when the hook input has a usable one. */
export function toolUseIdOf(input) {
  const id = input && input.tool_use_id;
  return typeof id === 'string' && id.length > 0 && id.length <= 200 ? id : null;
}

/** What a PreToolUse hook sends for one call; null for an untraced tool or a call whose end could never be paired. */
export function startRecord(input, now = Date.now()) {
  const toolUseId = toolUseIdOf(input);
  // `notes_names_*` (memory_list / memory_read at subagent start) never gets a PostToolUse.
  if (!toolUseId || toolUseId.startsWith('notes_names_') || UNTRACED_TOOLS.has(input.tool_name)) return null;
  return {
    toolUseId,
    tool: clip(input.tool_name, 200) || 'unknown',
    summary: summarize(input.tool_name, input.tool_input),
    at: new Date(now).toISOString(),
  };
}

/**
 * Whether the session's project has the trace on now, so a switch in Settings reaches a running session: with the
 * flag off, `GET /api/projects/:id` at most every RECHECK_MS. Switching off needs no poll (`enabled: false`).
 * Never throws.
 */
export async function traceEnabled(sessionId, state, now = Date.now()) {
  if (state.toolTrace === true) return true;
  if (!state.projectId || now - (Date.parse(state.toolTraceCheckedAt || '') || 0) < RECHECK_MS) return false;
  // Stamped before the request: an unreachable board costs one timeout per interval, not one per call.
  saveState(sessionId, { toolTraceCheckedAt: new Date(now).toISOString() });
  try {
    const project = await api(`/api/projects/${encodeURIComponent(state.projectId)}`, {
      headers: agentHeaders(state.agentId, sessionId),
      timeoutMs: START_TIMEOUT_MS,
    });
    if (project?.toolTrace !== true) return false;
    saveState(sessionId, { toolTrace: true });
    return true;
  } catch (err) {
    debug(`tool-trace: flag check failed: ${err && err.message ? err.message : String(err)}`);
    return false;
  }
}

/** Tells the server a call has started. An answer `enabled: false` clears `toolTrace`, as `flushBuffer` does. Never throws. */
export async function sendStart(sessionId, agentId, record) {
  try {
    const res = await api(`/api/agents/${encodeURIComponent(agentId)}/tool-calls/start`, {
      method: 'POST',
      body: record,
      headers: agentHeaders(agentId, sessionId),
      // The tool waits for this hook: a slow board costs a missing bubble, not a slow tool.
      timeoutMs: START_TIMEOUT_MS,
    });
    if (res && res.enabled === false) saveState(sessionId, { toolTrace: false });
  } catch (err) {
    debug(`tool-trace: start dropped: ${err && err.message ? err.message : String(err)}`);
  }
}

/** Tells the server none of the agent's calls is running any more (Stop hook). Never throws. */
export async function clearRunning(sessionId, agentId) {
  try {
    await api(`/api/agents/${encodeURIComponent(agentId)}/tool-calls/running`, {
      method: 'DELETE',
      headers: agentHeaders(agentId, sessionId),
    });
  } catch (err) {
    debug(`tool-trace: clear dropped: ${err && err.message ? err.message : String(err)}`);
  }
}

const bufferPrefix = (sessionId) => `${safeName(sessionId)}.trace.`;

/** The buffer file of one agent in one session: `<stateDir>/<sid>.trace.<agentId>.jsonl`. */
export function bufferPath(sessionId, agentId) {
  return join(stateDir(), `${bufferPrefix(sessionId)}${safeName(agentId)}.jsonl`);
}

/** Appends one record to the agent's buffer. Returns false on an fs error. */
export function appendRecord(sessionId, agentId, record) {
  try {
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    appendFileSync(bufferPath(sessionId, agentId), `${JSON.stringify(record)}\n`, { mode: 0o600 });
    return true;
  } catch (err) {
    debug(`tool-trace: append failed: ${err && err.message ? err.message : String(err)}`);
    return false;
  }
}

const readRecords = (file) => {
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r.tool === 'string' && typeof r.at === 'string') out.push(r);
    } catch {
      /* torn line: skipped */
    }
  }
  return out;
};

/** True when a buffer with these records is due: FLUSH_COUNT calls, or the oldest is FLUSH_AGE_MS old. */
export function isDue(records, now = Date.now()) {
  if (records.length === 0) return false;
  if (records.length >= FLUSH_COUNT) return true;
  const oldest = Date.parse(records[0].at);
  return Number.isFinite(oldest) && now - oldest >= FLUSH_AGE_MS;
}

/**
 * Sends the agent's buffer when due (or always with `force`). The file is claimed first by a rename, so parallel
 * hooks never send the same calls twice; calls appended meanwhile go to a fresh buffer. Send failure: dropped.
 * A server answer `enabled: false` (the project turned the trace off) clears `toolTrace` in the session state, so
 * later hooks stop buffering. Returns the number of calls sent.
 */
export async function flushBuffer(sessionId, agentId, { force = false, now = Date.now() } = {}) {
  const file = bufferPath(sessionId, agentId);
  if (!force && !isDue(readRecords(file), now)) return 0;
  const claimed = `${file}.${process.pid}.${now}.sending`;
  try {
    renameSync(file, claimed);
  } catch {
    return 0; // nothing buffered, or another hook claimed it first
  }
  const calls = readRecords(claimed).slice(-BATCH_MAX);
  try {
    unlinkSync(claimed);
  } catch {
    /* ignore */
  }
  if (calls.length === 0) return 0;
  try {
    const res = await api(`/api/agents/${encodeURIComponent(agentId)}/tool-calls`, {
      method: 'POST',
      body: { calls },
      headers: agentHeaders(agentId, sessionId),
    });
    if (res && res.enabled === false) saveState(sessionId, { toolTrace: false });
    return calls.length;
  } catch (err) {
    debug(`tool-trace: batch dropped: ${err && err.message ? err.message : String(err)}`);
    return 0;
  }
}

/** The agent ids with a buffer in this session. */
export function bufferedAgents(sessionId) {
  const prefix = bufferPrefix(sessionId);
  try {
    return readdirSync(stateDir())
      .filter((f) => f.startsWith(prefix) && f.endsWith('.jsonl'))
      .map((f) => f.slice(prefix.length, -'.jsonl'.length));
  } catch {
    return [];
  }
}

/** Sends every buffer of the session (Stop hook). Returns the number of calls sent. */
export async function flushAll(sessionId, { now = Date.now() } = {}) {
  let sent = 0;
  for (const agentId of bufferedAgents(sessionId)) sent += await flushBuffer(sessionId, agentId, { force: true, now });
  return sent;
}
