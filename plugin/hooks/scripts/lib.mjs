// Shared helpers for the AWM Claude Code hooks.
// Plain Node >= 20 ESM, zero dependencies. Hooks must never break the user's session:
// every entry point goes through `main()`, which swallows errors and exits 0.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const OPEN_STATUSES = ['todo', 'in_progress', 'blocked'];
export const DEFAULT_AGENT_NAME = 'claude-code';

/**
 * AWM agent protocol version this plugin implements. Must equal AWM_PROTOCOL_VERSION in @awm/shared
 * (enforced by the server's protocol.test.ts; the plugin is zero-dependency so it cannot import it).
 * Bump together with the plugin's minor version.
 */
export const PROTOCOL_VERSION = 11;
const API_TIMEOUT_MS = 3000;

/**
 * Copy of AGENT_STALE_AFTER_MS in @awm/shared (keep in sync): the server's default stale threshold. An agent
 * silent this long no longer holds its tasks.
 */
export const AGENT_STALE_AFTER_MS = 15 * 60 * 1000;

/**
 * True when the server marked the agent stale (staleAt) or its lastSeenAt is older than AGENT_STALE_AFTER_MS
 * (missing/unparseable = stale), like isAgentStale.
 */
export function isStale(agent, now = Date.now()) {
  if (agent && agent.staleAt) return true;
  const t = Date.parse(agent && agent.lastSeenAt);
  return Number.isNaN(t) || now - t > AGENT_STALE_AFTER_MS;
}

/** One-line diagnostics on stderr, only when AWM_DEBUG=1 (Claude Code sends exit-0 stderr to its debug log). */
export function debug(msg) {
  if (process.env.AWM_DEBUG === '1') process.stderr.write(`[awm] ${msg}\n`);
}

/** Reads the hook payload (JSON on stdin). Returns {} on empty/invalid input. */
export async function readStdin() {
  if (process.stdin.isTTY) return {};
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** AWM server origin (env AWM_URL, default http://localhost:4000), without a trailing slash or /mcp suffix. */
export function baseUrl() {
  const raw = (process.env.AWM_URL || 'http://localhost:4000').trim();
  return raw.replace(/\/+$/, '').replace(/\/mcp$/, '');
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The `error` field of an AWM JSON error body, or '' when absent/unparseable. */
async function errorText(res) {
  try {
    const body = JSON.parse(await res.text());
    return body && typeof body.error === 'string' ? body.error : '';
  } catch {
    return '';
  }
}

/**
 * fetch() against the AWM REST API with a 3 s timeout. Returns parsed JSON (null for 204).
 * Throws on network errors, and ApiError (with the server's `error` text in the message) on HTTP errors.
 */
export async function api(path, init = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), API_TIMEOUT_MS);
  try {
    const headers = { accept: 'application/json', ...(init.headers || {}) };
    if (init.body !== undefined && typeof init.body !== 'string') {
      init = { ...init, body: JSON.stringify(init.body) };
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(baseUrl() + path, { ...init, headers, signal: ctrl.signal });
    if (!res.ok) {
      const detail = await errorText(res);
      throw new ApiError(res.status, `${init.method || 'GET'} ${path} -> HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    if (res.status === 204) return null;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } finally {
    clearTimeout(timer);
  }
}

/** Header attributing a REST mutation to an agent (CONTRACT "Agent attribution from REST"). */
export function agentHeaders(agentId) {
  return agentId ? { 'x-awm-agent-id': agentId } : {};
}

/**
 * `POST /api/agents/:id/heartbeat`: keeps the agent live (and un-marks it when the server marked it stale).
 * Never throws: true on success, false for a missing agentId, an unknown agent (404) or any failure.
 */
export async function heartbeat(agentId) {
  if (!agentId) return false;
  try {
    await api(`/api/agents/${encodeURIComponent(agentId)}/heartbeat`, { method: 'POST' });
    return true;
  } catch (err) {
    debug(`heartbeat failed: ${err && err.message ? err.message : String(err)}`);
    return false;
  }
}

/**
 * `GET /api/agents/:id/inbox`: `{ unread, latest }` (latest = newest unread message or null). Does not mark
 * anything read. Throws like `api` (ApiError 404 with "Agent not found" for an unknown agent).
 */
export async function inbox(agentId) {
  return api(`/api/agents/${encodeURIComponent(agentId)}/inbox`);
}

/** True for the ApiError of an inbox/heartbeat call naming an unknown agent (not an old server's route 404). */
export function isUnknownAgent(err) {
  return err instanceof ApiError && err.status === 404 && /Agent not found/.test(err.message);
}

/** `<name|human>: "<text, at most max chars>"` for a message (one line). */
export function messagePreview(m, max = 60) {
  const who = m && m.fromName ? m.fromName : 'human';
  const flat = String((m && m.text) || '').replace(/\s+/g, ' ').trim();
  const text = flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  return `${who}: "${text}"`;
}

/** Directory holding per-session state: $AWM_HOME/sessions or ~/.awm/sessions. */
export function stateDir() {
  const home = process.env.AWM_HOME || join(homedir(), '.awm');
  return join(home, 'sessions');
}

export function statePath(sessionId) {
  const safe = String(sessionId || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_') || 'unknown';
  return join(stateDir(), `${safe}.json`);
}

/**
 * Per-session state. Fields: agentId, projectId, projectName, taskId, taskTitle,
 * lastRemindedAt, tipShown, waitWarnedTaskId, inboxNotifiedId (id of the newest unread message the Stop hook
 * already nudged about), updatedAt. Missing/corrupt file -> {}.
 */
export function loadState(sessionId) {
  if (!sessionId) return {};
  try {
    const parsed = JSON.parse(readFileSync(statePath(sessionId), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Merges `patch` into the stored state (undefined values are dropped, null clears) and writes atomically. */
export function saveState(sessionId, patch) {
  if (!sessionId) return {};
  const next = { ...loadState(sessionId) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) delete next[k];
    else next[k] = v;
  }
  next.updatedAt = new Date().toISOString();
  const file = statePath(sessionId);
  mkdirSync(stateDir(), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2));
  renameSync(tmp, file);
  return next;
}

/**
 * Per-session agent name for register_agent: `claude-code-<first 6 chars of session_id>`.
 * The server merges agents with the same name per project, so a distinct name per session keeps
 * parallel sessions apart. Falls back to `claude-code` when there is no session id.
 */
export function agentName(sessionId) {
  const short = String(sessionId ?? '').trim().slice(0, 6);
  return short ? `${DEFAULT_AGENT_NAME}-${short}` : DEFAULT_AGENT_NAME;
}

/** Copy of PROJECT_NOTES_SHORT_MAX in @awm/shared (keep in sync): size of the notes' short form. */
export const NOTES_SHORT_MAX = 1500;

/**
 * Mirror of shortenProjectNotes in @awm/shared (the plugin is dependency-free): text up to `max` chars as-is;
 * longer text cut at the last line break before `max` when it lies in the last third, else hard-cut at
 * `max`, with trailing whitespace trimmed. Returns { text, truncated }.
 */
export function shortenNotes(text, max = NOTES_SHORT_MAX) {
  const s = String(text ?? '');
  if (s.length <= max) return { text: s, truncated: false };
  const nl = s.lastIndexOf('\n', max - 1);
  const cut = nl >= (max * 2) / 3 ? nl : max;
  return { text: s.slice(0, cut).trimEnd(), truncated: true };
}

/** Copy of TEMPLATE_NAMES_SHOWN_MAX in @awm/shared (keep in sync): template names listed at session start. */
export const TEMPLATE_NAMES_MAX = 10;

/**
 * `Templates: a, b — create_task template: "<name>" appends their steps.` for the project's templates (by
 * name; at most `max` names, then `…`); '' when there are none or the response is not a list.
 */
export function templatesLine(templates, max = TEMPLATE_NAMES_MAX) {
  const names = (Array.isArray(templates) ? templates : [])
    .map((t) => (t && typeof t.name === 'string' ? t.name : ''))
    .filter(Boolean);
  if (names.length === 0) return '';
  const shown = names.slice(0, max).join(', ') + (names.length > max ? ', …' : '');
  return `Templates: ${shown} — create_task template: "<name>" appends their steps.`;
}

/**
 * `Definition of done (confirm via update_task dodConfirmed):` + `- <text> #<id>` per item of the project's
 * Definition of Done; [] when there is none or the value is not a list (older servers).
 */
export function dodLines(items) {
  const list = (Array.isArray(items) ? items : []).filter(
    (i) => i && typeof i.id === 'string' && typeof i.text === 'string',
  );
  if (list.length === 0) return [];
  return ['Definition of done (confirm via update_task dodConfirmed):', ...list.map((i) => `- ${i.text} #${i.id}`)];
}

/** Agent protocol reminder injected at session start; `name` is this session's agent name (see agentName). */
export function protocolLines(name) {
  return [
    `Protocol v${PROTOCOL_VERSION} (AWM MCP tools):`,
    `1. register_agent (name "${name}", project = folder name, rootPath = cwd, protocolVersion ${PROTOCOL_VERSION}); keep agentId and pass it to EVERY AWM call; relay protocolNotice to the user once.`,
    '2. claim_task an open task with isReady (orphaned ones too: their agent stopped responding; fails if a live agent holds it or a blockedBy task is not done: pick another) or create_task with a short "subtasks" plan (+ template: "<name>" when a project template fits: its steps are appended; blockedBy = task ids it waits on); read recentHandoffs (register_agent), summary and dependencyHandoffs (get_task / claim_task) first: what previous agents did and left open.',
    '3. update_subtask -> in_progress before each step, -> done right after it.',
    '4. Stuck on something external: set the subtask/task to blocked and add_note why.',
    '5. Need a human decision: ask_human (taskId, question, options?), then wait_for_answer (repeat on timeout) or keep working; read answers via get_task; cancel_question if no longer needed.',
    '6. After each commit: add_links (commit SHA + key files, repo-relative) on the task, or on the step with subtaskId.',
    '7. Finished: update_task status "done" + summary {changed, files, remaining} (the handoff the next agent reads; its files are linked to the task; also when handing off unfinished work) + dodConfirmed (ids of the Definition-of-Done items you verified; never unchecked ones; explain unmet items in the notes).',
    '8. Stopping unfinished: release_task with a note.',
    '9. Messages: read_messages when register_agent shows unreadMessages > 0 (and before a new task; fromName null = the human, follow it); post_message (no toAgentId = everyone) to tell others what you change/finish.',
    '10. agentId is your heartbeat: ~15 min without AWM calls marks you stale and your tasks orphaned (others may claim them); after a long pause check with get_task that your task is still yours.',
    '11. Project notes hold durable decisions/conventions: follow them (projectNotes in register_agent; get_project_notes when truncated); record new ones with set_project_notes mode "append" (one or two sentences; not task progress).',
  ];
}

/**
 * Line warning about a protocol mismatch between the AWM server (`serverProtocol`, 0 for a server
 * without /api/meta) and this plugin; empty string when they match.
 */
export function protocolMismatchLine(serverProtocol, pluginProtocol = PROTOCOL_VERSION) {
  if (serverProtocol === pluginProtocol) return '';
  if (serverProtocol > pluginProtocol) {
    return `AWM server speaks protocol ${serverProtocol}, this plugin ${pluginProtocol}: update the plugin (/plugin → awm → update, then /reload-plugins). Follow the MCP server instructions where they differ.`;
  }
  return `AWM server is older than the plugin (protocol ${serverProtocol} < ${pluginProtocol}): rebuild and restart AWM (pnpm build && pnpm serve).`;
}

/** Folder name of the working directory (handles both / and \ separators). */
export function projectNameFromCwd(cwd) {
  if (!cwd) return '';
  return String(cwd).split(/[\\/]+/).filter(Boolean).pop() || '';
}

/** Normalizes a path for comparison (slashes, trailing separator, case on Windows-like paths). */
export function normalizePath(p) {
  if (!p) return '';
  let s = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[A-Za-z]:/.test(s) || process.platform === 'win32') s = s.toLowerCase();
  return s;
}

export function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

/** Runs a hook body; any failure is swallowed (optionally logged with AWM_DEBUG=1) and the process exits 0. */
export async function main(fn) {
  try {
    const input = await readStdin();
    await fn(input);
  } catch (err) {
    debug(err && err.message ? err.message : String(err));
  }
  process.exitCode = 0;
}
