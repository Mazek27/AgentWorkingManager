// Shared helpers for the AWM Claude Code hooks.
// Plain Node >= 20 ESM, zero dependencies. Hooks must never break the user's session:
// every entry point goes through `main()`, which swallows errors and exits 0.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDelegateAgentType } from './agent-types.mjs';
import { isDelegateMarkerLine, parseDelegateMarker } from './delegate-marker.mjs';
import { outboxHasEntries, outboxReplayedThisRun, replayOutbox, sendOrQueue } from './outbox.mjs';

export {
  enqueue,
  outboxFailedPath,
  outboxHasEntries,
  outboxPath,
  replayOutbox,
  sendOrQueue,
  withOutboxLock,
} from './outbox.mjs';

export const OPEN_STATUSES = ['todo', 'in_progress', 'blocked'];
/** Statuses that end this session's work on a task: done, or finished and waiting for the human's review. */
export const FINISHED_STATUSES = ['done', 'in_review'];
export const DEFAULT_AGENT_NAME = 'claude-code';

/**
 * AWM agent protocol version this plugin implements. Must equal AWM_PROTOCOL_VERSION in @awm/shared
 * (enforced by the server's protocol.test.ts; the plugin is zero-dependency so it cannot import it).
 * Bump together with the plugin's minor version.
 */
export const PROTOCOL_VERSION = 60;
/** Script path in protocolLines' default (machine-independent; the protocol fingerprint is taken with it). */
export const DOC_SCRIPT_TEMPLATE = '${CLAUDE_PLUGIN_ROOT}/scripts/awm-doc.mjs';
/** Absolute path of this plugin's awm-doc.mjs with `/` separators (works in bash and PowerShell); shown at session start. */
export const DOC_SCRIPT_PATH = fileURLToPath(new URL('../../scripts/awm-doc.mjs', import.meta.url)).replace(/\\/g, '/');
/** Script path of awm-gate.mjs in protocol text (machine-independent). */
export const GATE_SCRIPT_TEMPLATE = '${CLAUDE_PLUGIN_ROOT}/scripts/awm-gate.mjs';
/** Absolute path of this plugin's awm-gate.mjs with `/` separators (works in bash and PowerShell). */
export const GATE_SCRIPT_PATH = fileURLToPath(new URL('../../scripts/awm-gate.mjs', import.meta.url)).replace(
  /\\/g,
  '/',
);
export const API_TIMEOUT_MS = 3000;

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

/** Value of a `--<name>=<value>` argument of this hook process (`awm init --hooks` passes some), or ''. What follows `--` is not ours. */
export function argValue(name, argv = process.argv) {
  const prefix = `--${name}=`;
  const end = argv.indexOf('--', 2);
  const arg = argv.slice(2, end < 0 ? undefined : end).find((a) => typeof a === 'string' && a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : '';
}

/**
 * AWM server origin, without a trailing slash or /mcp suffix: `--awm-url=<url>` argument (written by
 * `awm init --hooks --url ...`) > env AWM_URL > env AWM_MCP_URL (the MCP endpoint of `.mcp.json`, so one
 * variable points the MCP connection and the hooks at the same server) > http://127.0.0.1:4000.
 */
export function baseUrl() {
  const raw = (argValue('awm-url') || process.env.AWM_URL || process.env.AWM_MCP_URL || 'http://127.0.0.1:4000').trim();
  return raw.replace(/\/+$/, '').replace(/\/mcp$/, '');
}

export const awmHome = () => process.env.AWM_HOME || join(homedir(), '.awm');

/**
 * AWM API token for `Authorization: Bearer`: env AWM_TOKEN, else the trimmed `$AWM_HOME/token` file (written by
 * `awm serve` on a non-loopback bind), else '' (a loopback server needs none).
 */
export function authToken() {
  const env = (process.env.AWM_TOKEN || '').trim();
  if (env) return env;
  try {
    return readFileSync(join(awmHome(), 'token'), 'utf8').trim();
  } catch {
    return '';
  }
}

export class ApiError extends Error {
  /** `retryAfter`: the raw Retry-After header, or null. */
  constructor(status, message, retryAfter = null) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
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

// Set by api() once a request of this hook run got any HTTP response (2xx or an error status): main() then
// replays the outbox.
let serverResponded = false;

/**
 * fetch() against the AWM REST API with a timeout (`init.timeoutMs`, default 3 s for hooks) and the API token
 * (`authToken()`) when one is set. Returns parsed JSON (null for 204). Throws on network errors / timeouts, and
 * ApiError (with the server's `error` text in the message) on HTTP errors.
 */
export async function api(path, init = {}) {
  const { timeoutMs = API_TIMEOUT_MS, ...opts } = init;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { accept: 'application/json', ...(opts.headers || {}) };
    const token = authToken();
    if (token) headers.authorization = `Bearer ${token}`;
    let body = opts.body;
    if (body !== undefined && typeof body !== 'string') {
      body = JSON.stringify(body);
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(baseUrl() + path, { ...opts, body, headers, signal: ctrl.signal });
    serverResponded = true;
    if (!res.ok) {
      const detail = await errorText(res);
      throw new ApiError(
        res.status,
        `${opts.method || 'GET'} ${path} -> HTTP ${res.status}${detail ? `: ${detail}` : ''}`,
        res.headers.get('retry-after'),
      );
    }
    if (res.status === 204) return null;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } finally {
    clearTimeout(timer);
  }
}

/** The plain agentId of an id that may be a compound credential `<agentId>.<secret>` (agentIds are nanoid: no dot). */
export function plainAgentId(id) {
  if (typeof id !== 'string') return id;
  const dot = id.indexOf('.');
  return dot > 0 ? id.slice(0, dot) : id;
}

/** The secret part of a compound `<agentId>.<secret>`, or ''. */
export function secretOfCredential(id) {
  if (typeof id !== 'string') return '';
  const dot = id.indexOf('.');
  return dot > 0 ? id.slice(dot + 1) : '';
}

// Secrets learnt or looked up in this process (plain agentId -> secret) and the session of this hook run.
const knownSecrets = new Map();
let currentSessionId = '';

/** Remembers the session of this hook run so agentHeaders can look the agent's secret up in its state files. */
export function setCurrentSession(sessionId) {
  currentSessionId = sessionId || '';
}

/** Remembers `secret` for `agentId` in this process (no-op without both). */
export function rememberSecret(agentId, secret) {
  if (agentId && secret) knownSecrets.set(plainAgentId(agentId), secret);
}

function secretFromFile(file, plain) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && parsed.agentId === plain && typeof parsed.agentSecret === 'string' ? parsed.agentSecret : '';
  } catch {
    return '';
  }
}

/**
 * The secret of an agent: a compound id's own, else this process's memory, the session state, its subagent
 * files and its subagent credentials (`<sid>.creds/`; `sessionId` or the session of this run), the env of a worker (AWM_AGENT_ID + AWM_AGENT_SECRET), and last
 * a scan of all session states (scripts run outside a hook, without a session id). '' when none is known.
 */
export function agentSecretFor(agentId, sessionId) {
  const own = secretOfCredential(agentId);
  if (own) return own;
  const plain = plainAgentId(agentId);
  if (!plain) return '';
  if (knownSecrets.has(plain)) return knownSecrets.get(plain);
  const sid = sessionId || currentSessionId;
  let found = '';
  if (sid) {
    found = secretFromFile(statePath(sid), plain);
    if (!found) {
      for (const dir of [subagentDir(sid), credsDir(sid)]) {
        try {
          for (const f of readdirSync(dir)) found = found || secretFromFile(join(dir, f), plain);
        } catch {}
      }
    }
  }
  if (
    !found &&
    (process.env.AWM_AGENT_SECRET || '').trim() &&
    plainAgentId((process.env.AWM_AGENT_ID || '').trim()) === plain
  ) {
    found = process.env.AWM_AGENT_SECRET.trim();
  }
  if (!found && !sid) {
    try {
      for (const f of readdirSync(stateDir())) {
        if (f.endsWith('.json')) found = found || secretFromFile(join(stateDir(), f), plain);
      }
    } catch {}
  }
  if (found) knownSecrets.set(plain, found);
  return found;
}

/**
 * The credential of an agent as the model should pass it as agentId: `<agentId>.<secret>` when a secret is known,
 * else the plain id (an old server issued none).
 */
export function agentCredentialOf(agentId, sessionId) {
  const plain = plainAgentId(agentId);
  const secret = agentSecretFor(agentId, sessionId);
  return plain && secret ? `${plain}.${secret}` : agentId;
}

/**
 * Header attributing a REST mutation to an agent (CONTRACT "Agent attribution from REST"): the plain agentId in
 * `x-awm-agent-id`, plus `x-awm-agent-secret` when the agent's secret is known (agent auth). `agentId` may be a
 * compound `<agentId>.<secret>`; `sessionId` (optional) says where to look the secret up.
 */
export function agentHeaders(agentId, sessionId) {
  if (!agentId) return {};
  const secret = agentSecretFor(agentId, sessionId);
  return secret
    ? { 'x-awm-agent-id': plainAgentId(agentId), 'x-awm-agent-secret': secret }
    : { 'x-awm-agent-id': agentId };
}

/** State / subagent-file fields for a register answer: `issued` (or no `credential`) stores the secret; `kept` / `withheld` keep the stored one. */
export function secretPatch(result) {
  if (
    result &&
    result.credential !== 'kept' &&
    result.credential !== 'withheld' &&
    typeof result.agentSecret === 'string' &&
    result.agentSecret
  ) {
    return { agentSecret: result.agentSecret };
  }
  return {};
}

/**
 * `POST /api/agents/:id/heartbeat`: keeps the agent live (and un-marks it when the server marked it stale).
 * Never throws: true on success, false for a missing agentId, an unknown agent (404) or any failure.
 */
export async function heartbeat(agentId) {
  return (await agentLiveness(agentId)) === 'live';
}

/**
 * Heartbeat with its outcome: 'live' (ok), 'none' (no agentId), 'unknown' (the server does not know the agent),
 * 'error' (another HTTP error, e.g. a server without the route) or 'unreachable' (network error / timeout).
 * Never throws.
 */
export async function agentLiveness(agentId) {
  if (!agentId) return 'none';
  try {
    const body = await api(`/api/agents/${encodeURIComponent(plainAgentId(agentId))}/heartbeat`, {
      method: 'POST',
      headers: agentHeaders(agentId),
    });
    // Protocol 30+: the heartbeat answers the AgentControl; an older server answers 204 (null = unknown).
    if (body && typeof body === 'object') lastHeartbeat = { agentId, control: normalizeControl(body) };
    return 'live';
  } catch (err) {
    debug(`heartbeat failed: ${err && err.message ? err.message : String(err)}`);
    if (isUnknownAgent(err)) return 'unknown';
    return err instanceof ApiError ? 'error' : 'unreachable';
  }
}

// The control state of the last successful heartbeat in this process ({agentId, control}), see heartbeatControl.
let lastHeartbeat = null;

/**
 * The pause / stop state the last heartbeat of `agentId` in this process answered (CONTRACT "Agent pause and stop"):
 * a control (see normalizeControl), null = working normally, undefined = no heartbeat with a body (none yet, or an
 * older server).
 */
export function heartbeatControl(agentId) {
  return lastHeartbeat && lastHeartbeat.agentId === agentId ? lastHeartbeat.control : undefined;
}

/** Re-check interval of the pause gate: the board is asked at most this often per agent. */
export const CONTROL_RECHECK_MS = 5000;
/** Timeout of the pause gate's GET /api/agents/:id (the PreToolUse hook must stay fast). */
export const CONTROL_TIMEOUT_MS = 1500;

const strOrNull = (v) => (typeof v === 'string' && v ? v : null);

/**
 * The pause / stop state `{paused, pauseReason, pausedBy, stopRequested, stopReason}` from an `Agent`
 * (`pausedAt` / `stopRequestedAt`), an `AgentControl` (heartbeat) or an MCP result's `agentControl`; null when the
 * agent works normally or `src` is not an object.
 */
export function normalizeControl(src) {
  if (!src || typeof src !== 'object') return null;
  const paused = src.paused === true || Boolean(src.pausedAt);
  const stopRequested = src.stopRequested === true || Boolean(src.stopRequestedAt);
  if (!paused && !stopRequested) return null;
  return {
    paused,
    pauseReason: strOrNull(src.pauseReason),
    pausedBy: strOrNull(src.pausedBy),
    stopRequested,
    stopReason: strOrNull(src.stopReason),
  };
}

/**
 * The cached control of `agentId` in the session state (`agentControls[agentId] = {control, checkedAt}`): the
 * control or null when checked within `maxAgeMs`, else undefined (unknown / too old).
 */
export function cachedControl(state, agentId, now = Date.now(), maxAgeMs = CONTROL_RECHECK_MS) {
  const entry = state && state.agentControls && agentId ? state.agentControls[agentId] : null;
  if (!entry || typeof entry !== 'object') return undefined;
  const at = Date.parse(entry.checkedAt || '');
  if (!Number.isFinite(at) || now - at > maxAgeMs) return undefined;
  return entry.control ?? null;
}

/** Stores the control of `agentId` (null = normal) with the check time in the session state. */
export function rememberControl(sessionId, agentId, control, now = Date.now()) {
  if (!sessionId || !agentId) return;
  const controls = { ...(loadState(sessionId).agentControls || {}) };
  controls[agentId] = { control: control ?? null, checkedAt: new Date(now).toISOString() };
  saveState(sessionId, { agentControls: controls });
}

/**
 * The control of `agentId`: the cached one when checked within CONTROL_RECHECK_MS, else `GET /api/agents/:id`
 * (CONTROL_TIMEOUT_MS), remembered in the session state. Fail-open: null when the board cannot tell (unreachable,
 * unknown agent, an older server).
 */
export async function agentControlOf(sessionId, state, agentId, now = Date.now()) {
  if (!agentId) return null;
  const cached = cachedControl(state, agentId, now);
  if (cached !== undefined) return cached;
  try {
    const agent = await api(`/api/agents/${encodeURIComponent(plainAgentId(agentId))}`, {
      timeoutMs: CONTROL_TIMEOUT_MS,
      headers: agentHeaders(agentId, sessionId),
    });
    const control = normalizeControl(agent);
    rememberControl(sessionId, agentId, control, now);
    return control;
  } catch (err) {
    debug(`agent control check failed: ${err && err.message ? err.message : String(err)}`);
    return null;
  }
}

const withReason = (reason) => (reason ? ` (${reason})` : '');

/** One context line for a paused / stopping agent (session start, every prompt); '' when `control` is null. */
export function controlLine(control) {
  if (!control) return '';
  if (control.stopRequested) {
    return `AWM: finish and hand back requested${withReason(control.stopReason)}. Record your state (update_subtask / add_note), hand the task back with release_task and a note and close this turn; start nothing new.`;
  }
  const by = control.pausedBy ? ` by ${control.pausedBy}` : '';
  return `AWM: PAUSED${by}${withReason(control.pauseReason)}. Do not start or continue work until a human resumes you: only AWM tools work (add_note, release_task); tell the user you are paused.`;
}

/** The pause gate's deny reason for a non-AWM tool while paused / stopping. */
export function controlDenyReason(control) {
  if (control.stopRequested) {
    return `AWM: a human asked you to finish and hand back${withReason(control.stopReason)}. Record your state with add_note / update_subtask, hand the task back with release_task and a note and close this turn. Only AWM tools are available now.`;
  }
  const by = control.pausedBy ? ` by ${control.pausedBy}` : '';
  return `AWM: you were paused${by}${withReason(control.pauseReason)}. Hold further work; AWM tools are still available (add_note, release_task). Tell the user and wait for a human to resume you.`;
}

/** True for an AWM MCP tool name (`mcp__awm__*`, `mcp__plugin_awm_awm__*`): allowed while paused. */
export const isAwmTool = (name) => /^mcp__(plugin_awm_)?awm__/.test(String(name || ''));

/**
 * `GET /api/agents/:id/inbox`: `{ unread, latest, unreadDirect, unreadHuman, latestDirect, latestBroadcast }`
 * (CONTRACT "Messages"): `unread` / `latest` count and show every unread message; "direct" = addressed to the agent
 * or from a human (`fromAgentId` null), a broadcast = an agent's message to everyone; `latestDirect` /
 * `latestBroadcast` = the newest unread one of that kind or null. Older servers answer only `{ unread, latest }`:
 * read it through `inboxSummary`. Does not mark anything read. Throws like `api` (ApiError 404 with "Agent not
 * found" for an unknown agent).
 */
export async function inbox(agentId) {
  return api(`/api/agents/${encodeURIComponent(plainAgentId(agentId))}/inbox`, { headers: agentHeaders(agentId) });
}

/** True for the ApiError of an inbox/heartbeat call naming an unknown agent (not an old server's route 404). */
export function isUnknownAgent(err) {
  return err instanceof ApiError && err.status === 404 && /Agent not found/.test(err.message);
}

/** `<name|human>: "<text, at most max chars>"` for a message (one line). */
export function messagePreview(m, max = 60) {
  const who = m && m.fromName ? m.fromName : 'human';
  const flat = String((m && m.text) || '')
    .replace(/\s+/g, ' ')
    .trim();
  const text = flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  return `${who}: "${text}"`;
}

/** True for a message the agent must act on: addressed to it (`toAgentId` set) or from a human (`fromAgentId` null). */
export const isDirectMessage = (m) => Boolean(m) && (Boolean(m.toAgentId) || m.fromAgentId == null);

const count = (n) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/**
 * The inbox answer split by kind: `{ unread, unreadDirect, unreadBroadcast, latestDirect, latestBroadcast, legacy }`,
 * or null for no answer. An older server's `{ unread, latest }` (no `unreadDirect`) is classified by its `latest`
 * message: all unread count as direct when it is direct, else as broadcasts; `legacy: true` then, because older
 * direct messages may hide behind a broadcast (callers must not mark anything read on that guess). Never throws.
 */
export function inboxSummary(box) {
  if (!box || typeof box !== 'object') return null;
  const unread = count(box.unread);
  const latest = box.latest && typeof box.latest === 'object' ? box.latest : null;
  if (typeof box.unreadDirect !== 'number') {
    const direct = !latest || isDirectMessage(latest);
    return {
      unread,
      unreadDirect: direct ? unread : 0,
      unreadBroadcast: direct ? 0 : unread,
      latestDirect: direct ? latest : null,
      latestBroadcast: direct ? null : latest,
      legacy: true,
    };
  }
  const unreadDirect = Math.min(count(box.unreadDirect), unread);
  const obj = (m) => (m && typeof m === 'object' ? m : null);
  return {
    unread,
    unreadDirect,
    unreadBroadcast: unread - unreadDirect,
    latestDirect: obj(box.latestDirect),
    latestBroadcast: obj(box.latestBroadcast),
    legacy: false,
  };
}

/**
 * `<n> broadcast(s), informational: <name>: "<80 chars>" (+<n-1> more)` for the unread agent broadcasts of an
 * `inboxSummary`, or '' when there are none (or the newest one is unknown).
 */
export function broadcastDigest(sum) {
  if (!sum || !(sum.unreadBroadcast > 0) || !sum.latestBroadcast) return '';
  const more = sum.unreadBroadcast > 1 ? ` (+${sum.unreadBroadcast - 1} more)` : '';
  return `${sum.unreadBroadcast} broadcast(s), informational: ${messagePreview(sum.latestBroadcast, 80)}${more}`;
}

/**
 * After a broadcast digest was shown: remember its newest broadcast (`broadcastDigestId`, so the next prompt does not
 * repeat it) and, when no direct message is unread and the summary is not a legacy guess, mark the inbox read up to
 * that broadcast (`POST /api/agents/:id/inbox/read {upTo}`) so the count does not pile up. Fail-open.
 */
export async function settleBroadcasts(sessionId, agentId, sum) {
  if (!sum || !sum.latestBroadcast) return;
  if (sessionId) saveState(sessionId, { broadcastDigestId: sum.latestBroadcast.id });
  if (sum.legacy || sum.unreadDirect > 0 || !agentId) return;
  try {
    await api(`/api/agents/${encodeURIComponent(plainAgentId(agentId))}/inbox/read`, {
      method: 'POST',
      headers: agentHeaders(agentId, sessionId),
      body: { upTo: sum.latestBroadcast.id },
    });
  } catch (err) {
    debug(`marking broadcasts read failed: ${err && err.message ? err.message : String(err)}`);
  }
}

const ANSWERS_KEEP = 50;
const clipText = (t, max) => {
  const flat = String(t ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** The `answersDelivered` list with `ids` added (answers the model has already seen). */
export const deliveredAnswers = (state, ids) =>
  [...new Set([...(Array.isArray(state.answersDelivered) ? state.answersDelivered : []), ...ids])].slice(-ANSWERS_KEEP);

/**
 * Answers of the human to the questions of this session's agent and its subagents that were not delivered yet (CONTRACT
 * "Questions", answer delivery): `GET /api/agents/:id/answers?since=<answersSeenAt>`. The first call only seeds the cursor (old answers are
 * never replayed). The cursor and the delivered ids (`answersDelivered`, also written by capture-state for answers
 * `wait_for_answer` returned) live in the session state, so no answer is shown twice. Returns the line
 * (`AWM: ...`) or ''; silent on any error (unreachable server, old server without the route).
 */
export async function undeliveredAnswers(sessionId, state) {
  if (!sessionId || !state || !state.agentId) return '';
  const seeded = state.answersSeenAt;
  if (!seeded) {
    saveState(sessionId, { answersSeenAt: new Date().toISOString() });
    return '';
  }
  let rows;
  try {
    rows = await api(
      `/api/agents/${encodeURIComponent(plainAgentId(state.agentId))}/answers?since=${encodeURIComponent(seeded)}`,
      { headers: agentHeaders(state.agentId, sessionId) },
    );
  } catch (err) {
    debug(`answers lookup failed: ${err && err.message ? err.message : String(err)}`);
    return '';
  }
  const done = new Set(Array.isArray(state.answersDelivered) ? state.answersDelivered : []);
  const all = (Array.isArray(rows) ? rows : []).filter((q) => q && q.id);
  if (all.length === 0) return '';
  const fresh = all.filter((q) => !done.has(q.id));
  // Past every row, delivered ones too: the server answers at most 20, so seen rows must not fill the window.
  saveState(sessionId, {
    answersSeenAt: all.reduce((m, q) => (q.answeredAt && q.answeredAt > m ? q.answeredAt : m), seeded),
    answersDelivered: deliveredAnswers(
      state,
      fresh.map((q) => q.id),
    ),
  });
  if (fresh.length === 0) return '';
  const own = plainAgentId(state.agentId);
  const bySubagent = (q) => Boolean(q.askedByAgentId) && q.askedByAgentId !== own;
  const items = fresh.map((q) => {
    const asker = bySubagent(q) ? `asked by your subagent ${clipText(q.askedByName || q.askedByAgentId, 60)}: ` : '';
    const item = `questionId ${q.id} (${asker}'${clipText(q.question, 80)}') answered: "${clipText(q.answer, 600)}"`;
    return q.provisional === 'overturned'
      ? `${item} (overturns your provisional "${clipText(q.recommended, 80)}")`
      : item;
  });
  const many = fresh.length > 1;
  const fromSub = fresh.some(bySubagent);
  const whose = fromSub ? `question${many ? 's' : ''} of yours or your subagents'` : `your question${many ? 's' : ''}`;
  const relay = fromSub ? ' A subagent that has ended never sees its answer: act on it yourself or pass it on.' : '';
  return `AWM: the human answered ${whose} on the board: ${items.join('; ')}. No wait_for_answer needed for ${many ? 'them' : 'it'}; act on the answer.${relay}`;
}

/** Directory holding per-session state: $AWM_HOME/sessions or ~/.awm/sessions. */
export function stateDir() {
  return join(awmHome(), 'sessions');
}

/** Directory holding the dedupe locks of `acquireOnce`: $AWM_HOME/locks or ~/.awm/locks. */
export function lockDir() {
  return join(awmHome(), 'locks');
}

/** Default dedupe window: a second copy of the same hook invocation within it is skipped. */
export const DEDUPE_MS = 5000;
const LOCK_MAX_AGE_MS = 60 * 60 * 1000;

function dedupeWindowMs() {
  const raw = process.env.AWM_DEDUPE_MS;
  if (raw === undefined || raw.trim() === '') return DEDUPE_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEDUPE_MS;
}

/**
 * "First runner wins" for one hook invocation. When the same script is installed twice (the plugin's hooks
 * and project hooks written by `awm init --hooks`), Claude Code runs both copies with the same payload at the
 * same time; the copy that creates the lock file first runs, the other skips. Key = script name + session +
 * event + the payload fields that tell invocations apart (tool_use_id, source, trigger, stop_hook_active, prompt,
 * notification_type (a Notification hook fires once per type), agent_id: parallel subagents of one session fire the same event and must not dedupe each other).
 * A lock older than the window (AWM_DEDUPE_MS, default 5 s; 0 disables) is taken over. Fails open: any fs
 * error, or no session_id, means "run".
 */
export function acquireOnce(input, argv = process.argv) {
  const windowMs = dedupeWindowMs();
  if (windowMs === 0 || !input || !input.session_id) return true;
  const key = createHash('sha1')
    .update(
      JSON.stringify([
        basename(String(argv[1] || '')),
        input.session_id,
        input.hook_event_name ?? '',
        input.tool_use_id ?? '',
        input.source ?? '',
        input.trigger ?? '',
        input.stop_hook_active ?? '',
        input.prompt ?? '',
        input.agent_id ?? '',
        input.notification_type ?? '',
      ]),
    )
    .digest('hex');
  const file = join(lockDir(), `${key}.lock`);
  try {
    mkdirSync(lockDir(), { recursive: true });
    closeSync(openSync(file, 'wx'));
    return true;
  } catch (err) {
    if (!err || err.code !== 'EEXIST') return true;
  }
  try {
    if (Date.now() - statSync(file).mtimeMs < windowMs) return false;
    const now = new Date();
    utimesSync(file, now, now);
  } catch {
    // fail open
  }
  return true;
}

/** Deletes dedupe locks older than an hour (called from SessionStart and Stop). Never throws. */
export function pruneLocks(now = Date.now()) {
  pruneOld(lockDir(), (name) => name.endsWith('.lock'), now);
  // The statusline's per-session cache (`$AWM_HOME/statusline/<session>.json` and leftover `.tmp` files) follows the same age rule.
  pruneOld(join(awmHome(), 'statusline'), (name) => name.endsWith('.json') || name.endsWith('.tmp'), now);
}

/** Deletes the files of `dir` that `wanted(name)` accepts and that are older than the lock age. Never throws. */
function pruneOld(dir, wanted, now) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!wanted(name)) continue;
    const file = join(dir, name);
    try {
      if (now - statSync(file).mtimeMs > LOCK_MAX_AGE_MS) unlinkSync(file);
    } catch {
      // ignore
    }
  }
}

const SUBAGENT_FILES_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes subagent / pending files (`<sid>.subagents/`, `<sid>.pending/` of any session) older than 24 h: left
 * behind by a subagent whose SubagentStop never ran, or a call whose subagent never started; subtask timer files
 * (`<sid>.timers/`) and subagent credentials (`<sid>.creds/`) after 7 days; ancestor heartbeat marks (`<sid>.beats/`)
 * after 24 h like the subagent files. A parked subagent's mapping counts its 24 h from the park deadline
 * (`parkDeadline`). A directory is removed once it is empty and itself that old (so a session that
 * is using it is never raced). Called from SessionStart. Never throws.
 */
export function pruneSubagentFiles(now = Date.now()) {
  let dirs;
  try {
    dirs = readdirSync(stateDir()).filter(
      (n) =>
        n.endsWith('.subagents') ||
        n.endsWith('.pending') ||
        n.endsWith('.timers') ||
        n.endsWith('.creds') ||
        n.endsWith('.beats'),
    );
  } catch {
    return;
  }
  for (const name of dirs) {
    const maxAge =
      name.endsWith('.timers') || name.endsWith('.creds') ? SUBTASK_TIMER_MAX_AGE_MS : SUBAGENT_FILES_MAX_AGE_MS;
    const old = (path) => now - statSync(path).mtimeMs > maxAge;
    const parkRunning = (path) => {
      try {
        return now - Date.parse(JSON.parse(readFileSync(path, 'utf8')).parkDeadline) <= maxAge;
      } catch {
        return false;
      }
    };
    const dir = join(stateDir(), name);
    try {
      for (const file of readdirSync(dir)) {
        try {
          const path = join(dir, file);
          if (old(path) && !(name.endsWith('.subagents') && parkRunning(path))) unlinkSync(path);
        } catch {
          // vanished or not a file
        }
      }
      if (readdirSync(dir).length === 0 && old(dir)) rmdirSync(dir);
    } catch {
      // not a directory, vanished, or not empty any more
    }
  }
}

const SESSION_STATE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Deletes session state files (`<sid>.json`) not touched for 30 days. Called from SessionStart. Never throws. */
export function pruneSessionState(now = Date.now()) {
  try {
    for (const name of readdirSync(stateDir())) {
      if (!name.endsWith('.json')) continue;
      try {
        const file = join(stateDir(), name);
        if (now - statSync(file).mtimeMs > SESSION_STATE_MAX_AGE_MS) unlinkSync(file);
      } catch {
        // vanished
      }
    }
  } catch {
    // no state dir
  }
}

/** A session / agent / tool-use id as a file name: anything but [A-Za-z0-9_.-] becomes `_` ('unknown' when empty). */
export const safeName = (id) => String(id || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_') || 'unknown';

export function statePath(sessionId) {
  return join(stateDir(), `${safeName(sessionId)}.json`);
}

/** Directory of the session's subagent files (one `<agent_id>.json` per running subagent). */
export function subagentDir(sessionId) {
  return join(stateDir(), `${safeName(sessionId)}.subagents`);
}

/** Directory of the session's pending Agent/Task calls (`<tool_use_id>.json`, written at PreToolUse). */
export function pendingDir(sessionId) {
  return join(stateDir(), `${safeName(sessionId)}.pending`);
}

/** Pending file of one Agent/Task call: `<pendingDir>/<safe tool_use_id>.json`. */
export function pendingPath(sessionId, toolUseId) {
  return join(pendingDir(sessionId), `${safeName(toolUseId)}.json`);
}

const subagentPath = (sessionId, agentId) => join(subagentDir(sessionId), `${safeName(agentId)}.json`);

/**
 * The saved subagent of a session (`{subtaskId, taskId, agentId: string|null, agentName, title, startedAt}`,
 * written by subagent-lifecycle at SubagentStart), or null when there is none / it is unreadable.
 */
export function loadSubagent(sessionId, agentId) {
  if (!sessionId || !agentId) return null;
  try {
    const parsed = JSON.parse(readFileSync(subagentPath(sessionId, agentId), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Writes a subagent file atomically (tmp + rename); one file per subagent, so parallel subagents never race. */
export function saveSubagent(sessionId, agentId, obj) {
  if (!sessionId || !agentId) return;
  const file = subagentPath(sessionId, agentId);
  mkdirSync(subagentDir(sessionId), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  retryBusy(() => renameSync(tmp, file));
}

/** Deletes a subagent file. Never throws. */
export function removeSubagent(sessionId, agentId) {
  if (!sessionId || !agentId) return;
  try {
    unlinkSync(subagentPath(sessionId, agentId));
  } catch {
    // already gone
  }
}

/**
 * Directory of the session's subagent credentials: `<agent_id>.json` = `{agentId, agentName, agentSecret}` per
 * Claude Code subagent the hook registered. Unlike the subagent file it outlives SubagentStop: Claude Code starts a
 * background subagent again (a message, a task notification) with the same agent id and fires SubagentStart again,
 * and that re-registration must present the secret, or the board would answer `withheld` / rotate it (AWM-534).
 */
export function credsDir(sessionId) {
  return join(stateDir(), `${safeName(sessionId)}.creds`);
}

const credsPath = (sessionId, subagentId) => join(credsDir(sessionId), `${safeName(subagentId)}.json`);

/** The saved credential of a subagent (`{agentId, agentName, agentSecret}`), or null. Never throws. */
export function loadSubagentCredential(sessionId, subagentId) {
  if (!sessionId || !subagentId) return null;
  try {
    const parsed = JSON.parse(readFileSync(credsPath(sessionId, subagentId), 'utf8'));
    return parsed && typeof parsed.agentSecret === 'string' && parsed.agentSecret && typeof parsed.agentId === 'string'
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/** Saves a subagent's credential (0600, atomic); no-op without an agentId and a secret. Never throws. */
export function saveSubagentCredential(sessionId, subagentId, { agentId, agentName, agentSecret }) {
  if (!sessionId || !subagentId || !agentId || !agentSecret) return;
  try {
    mkdirSync(credsDir(sessionId), { recursive: true, mode: 0o700 });
    const file = credsPath(sessionId, subagentId);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ agentId, agentName: agentName || null, agentSecret }), { mode: 0o600 });
    retryBusy(() => renameSync(tmp, file));
  } catch (err) {
    debug(`subagent credential not saved: ${err && err.message ? err.message : String(err)}`);
  }
}

const stepPath = (sessionId, subagentId) => join(credsDir(sessionId), `${safeName(subagentId)}.step.json`);

/** The step subtask the hook created for a subagent (`{taskId, subtaskId}`), kept past SubagentStop so a restart can reuse it. */
export function loadSubagentStep(sessionId, subagentId) {
  if (!sessionId || !subagentId) return null;
  try {
    const parsed = JSON.parse(readFileSync(stepPath(sessionId, subagentId), 'utf8'));
    return parsed && typeof parsed.taskId === 'string' && typeof parsed.subtaskId === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/** Remembers the step subtask of a subagent (0600, atomic). Never throws. */
export function saveSubagentStep(sessionId, subagentId, { taskId, subtaskId }) {
  if (!sessionId || !subagentId || !taskId || !subtaskId) return;
  try {
    mkdirSync(credsDir(sessionId), { recursive: true, mode: 0o700 });
    const file = stepPath(sessionId, subagentId);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ taskId, subtaskId }), { mode: 0o600 });
    retryBusy(() => renameSync(tmp, file));
  } catch (err) {
    debug(`subagent step not saved: ${err && err.message ? err.message : String(err)}`);
  }
}

/**
 * Claude Code's files of a subagent: `{meta, transcript}` = `<session dir>/subagents/agent-<id>.meta.json` / `.jsonl`
 * next to the session transcript (`transcript_path`), or the subagent's own transcript (`agent_transcript_path`, or a
 * `transcript_path` that already is `agent-<id>.jsonl`). null when the hook input gives no transcript path.
 */
export function subagentFiles(input) {
  const id = input && input.agent_id ? String(input.agent_id).replace(/^agent-/i, '') : '';
  if (!id || !/^[A-Za-z0-9_.-]+$/.test(id)) return null;
  let transcript = [input.agent_transcript_path, input.transcript_path].find(
    (p) => typeof p === 'string' && basename(p) === `agent-${id}.jsonl`,
  );
  if (!transcript && typeof input.transcript_path === 'string' && input.transcript_path && input.session_id) {
    transcript = join(dirname(input.transcript_path), safeName(input.session_id), 'subagents', `agent-${id}.jsonl`);
  }
  if (!transcript) return null;
  return { transcript, meta: transcript.replace(/\.jsonl$/, '.meta.json') };
}

/** The subagent's `.meta.json` (Claude Code writes `{agentType, description, toolUseId, ...}`), or null. */
export function readSubagentMeta(input) {
  const files = subagentFiles(input);
  if (!files) return null;
  try {
    const meta = JSON.parse(readFileSync(files.meta, 'utf8'));
    return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : null;
  } catch {
    return null;
  }
}

const PROMPT_READ_MAX = 1024 * 1024;

/**
 * The subagent's prompt: the text of the first user entry of its own transcript (first 1 MB only), or null when the
 * transcript is missing / unreadable / that entry is not complete yet. Never throws.
 */
export function subagentPrompt(input) {
  const files = subagentFiles(input);
  if (!files) return null;
  let text;
  try {
    const fd = openSync(files.transcript, 'r');
    try {
      const buf = Buffer.alloc(PROMPT_READ_MAX);
      const n = readSync(fd, buf, 0, PROMPT_READ_MAX, 0);
      text = buf.subarray(0, n).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  // The last piece may be cut off (no newline yet, or the 1 MB limit): only complete lines count.
  for (const line of text.split('\n').slice(0, -1)) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || entry.type !== 'user' || !entry.message) continue;
    const { content } = entry.message;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
  }
  return null;
}

/**
 * Checks a saved subagent mapping against the subagent's real prompt (its transcript), once: parallel subagents that
 * start at the same moment can claim each other's pending call at SubagentStart. An `AWM-Delegate:` marker in the
 * prompt rebinds the mapping to the marker's task / subtask; a delegated mapping whose prompt has no marker drops its
 * task (the session's current task applies). When it rebinds a mapping whose subtask the start hook created itself
 * (`autoSubtask`) to another subtask, the saved mapping carries `straySubtaskId` (and drops `autoSubtask`):
 * removeStraySubtask then deletes that leftover subtask. A delegated mapping whose prompt has no marker (not of a
 * delegate type) gets `needsStep` and a title from its prompt: restoreStepSubtask creates its step subtask. The result is saved with `verified: true`; an unreadable
 * transcript leaves the mapping as it is (checked again on the next call). Never throws.
 */
export function verifySubagent(input, sub) {
  if (!sub || sub.verified) return sub;
  const prompt = subagentPrompt(input);
  if (prompt === null) return sub;
  const marker = parseDelegateMarker(prompt);
  let next = { ...sub, verified: true };
  if (marker) {
    const same =
      sub.delegated && sub.taskId === marker.taskId && (sub.subtaskId || null) === (marker.subtaskId || null);
    if (!same) {
      debug(
        `subagent ${input.agent_id}: rebound from task ${sub.taskId} to ${marker.taskId} (AWM-Delegate marker of its prompt)`,
      );
      next = {
        ...next,
        taskId: marker.taskId,
        subtaskId: marker.subtaskId || null,
        delegated: true,
        role: marker.role,
      };
      if (sub.autoSubtask) {
        delete next.autoSubtask;
        if (sub.subtaskId && sub.subtaskId !== (marker.subtaskId || null)) next.straySubtaskId = sub.subtaskId;
      }
    }
  } else if (sub.delegated) {
    debug(`subagent ${input.agent_id}: its prompt has no AWM-Delegate marker; task ${sub.taskId} dropped`);
    next = { ...next, taskId: null, subtaskId: null, delegated: false, role: null };
    // An unmarked subagent that took a delegated call at SubagentStart lost its own step: the call it should have
    // claimed went to that delegate, whose start made the step subtask and deletes it on its own rebind (a mixed burst
    // of one agent type). restoreStepSubtask creates a new step for it, titled after its real prompt. A delegate type
    // (awm:implementer / awm:orchestrator) gets none, as an unmarked start of that type never does.
    const agentType = sub.agentType || (typeof input.agent_type === 'string' ? input.agent_type : '');
    if (!isDelegateAgentType(agentType))
      next = { ...next, needsStep: true, title: subtaskTitle({ prompt }, agentType) };
  }
  try {
    saveSubagent(input.session_id, input.agent_id, next);
  } catch (err) {
    debug(`subagent mapping not saved: ${err && err.message ? err.message : String(err)}`);
  }
  return next;
}

/**
 * Deletes the stray subtask a rebound subagent mapping left behind (`straySubtaskId`, see verifySubagent): a soft
 * delete (`DELETE /api/subtasks/:id`). Success or 404 (already gone) clears the field from the saved mapping; any
 * other failure keeps it so a later hook retries. No-op without `sub.straySubtaskId`. Returns the mapping without the
 * field once handled, else `sub`. Never throws.
 */
export async function removeStraySubtask(input, sub) {
  if (!sub || !sub.straySubtaskId) return sub;
  try {
    const agentId = sub.agentId || loadState(input.session_id).agentId;
    try {
      await api(`/api/subtasks/${encodeURIComponent(sub.straySubtaskId)}`, {
        method: 'DELETE',
        headers: agentHeaders(agentId),
      });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) throw err;
    }
    const current = loadSubagent(input.session_id, input.agent_id);
    const { straySubtaskId, ...rest } = current || sub;
    if (current) saveSubagent(input.session_id, input.agent_id, rest);
    return rest;
  } catch (err) {
    debug(`stray subtask ${sub.straySubtaskId} not deleted: ${err && err.message ? err.message : String(err)}`);
    return sub;
  }
}

const SUBTASK_TITLE_MAX = 120;

/**
 * Title of a subagent's step subtask: `pending.description` of the Agent call with the agent type as a suffix (short and
 * distinct per call, unlike the prompts), else the first non-empty line of `pending.prompt` (a delegation marker line
 * skipped), else `Subagent (<type>)`; one line, max 120 chars.
 */
export function subtaskTitle(pending, agentType) {
  const firstLine = String((pending && pending.prompt) || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !isDelegateMarkerLine(l));
  const description = String((pending && pending.description) || '').trim();
  const suffix = description && agentType ? ` (${agentType})` : '';
  const raw = (description || firstLine || (agentType ? `Subagent (${agentType})` : 'Subagent'))
    .replace(/\s+/g, ' ')
    .trim();
  const max = SUBTASK_TITLE_MAX - suffix.length;
  return (raw.length > max ? `${raw.slice(0, max - 1)}…` : raw) + suffix;
}

/** How long a hook waits for another hook of the same subagent that is creating its step subtask. */
const STEP_LOCK_WAIT_MS = 2000;
/** A step lock older than this is left over from a killed hook and is taken over. */
const STEP_LOCK_STALE_MS = 30 * 1000;

/**
 * Takes the step lock of one subagent (`<subagentDir>/<agent_id>.step.lock`, created exclusively), waiting up to
 * STEP_LOCK_WAIT_MS for another hook that holds it; a stale lock is taken over. Returns the lock path, or null when it
 * stays held. Never throws.
 */
async function acquireStepLock(sessionId, agentId) {
  const file = join(subagentDir(sessionId), `${safeName(agentId)}.step.lock`);
  const until = Date.now() + STEP_LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(subagentDir(sessionId), { recursive: true });
      closeSync(openSync(file, 'wx'));
      return file;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') return null;
    }
    try {
      if (Date.now() - statSync(file).mtimeMs > STEP_LOCK_STALE_MS) {
        unlinkSync(file);
        continue;
      }
    } catch {
      continue; // released meanwhile
    }
    if (Date.now() >= until) return null;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Creates the step subtask of a mapping flagged `needsStep` (see verifySubagent): a subtask titled `sub.title` on the
 * task of the mapped subagent that spawned it, else on the session's current task, set in_progress, and saved as the
 * mapping's `subtaskId` / `taskId` with `autoSubtask`. Without such a task the flag is dropped (no step, as before).
 * One hook at a time per subagent (a step lock); a failed create keeps the flag so a later hook retries. Returns the
 * mapping as saved. Never throws.
 */
export async function restoreStepSubtask(input, sub) {
  if (!sub || !sub.needsStep) return sub;
  const sessionId = input.session_id;
  const lock = await acquireStepLock(sessionId, input.agent_id);
  if (!lock) return loadSubagent(sessionId, input.agent_id) || sub;
  try {
    const current = loadSubagent(sessionId, input.agent_id);
    // Another hook created it while this one waited for the lock.
    if (current && !current.needsStep) return current;
    const base = current || sub;
    const state = loadState(sessionId);
    const spawner = parentSubagent(input);
    const owner =
      spawner && spawner.taskId
        ? { taskId: spawner.taskId, agentId: spawner.agentId || state.agentId }
        : { taskId: state.taskId, agentId: state.agentId };
    let patch = {};
    if (owner.taskId && owner.agentId) {
      const created = await api(`/api/tasks/${encodeURIComponent(owner.taskId)}/subtasks`, {
        method: 'POST',
        body: { titles: [base.title || subtaskTitle(null, input.agent_type)] },
        headers: agentHeaders(owner.agentId),
      });
      const subtaskId = Array.isArray(created) && created[0] && typeof created[0].id === 'string' ? created[0].id : '';
      if (!subtaskId) throw new Error('no subtask id in the response');
      patch = { taskId: owner.taskId, subtaskId, autoSubtask: true };
    }
    const { needsStep: _done, ...next } = { ...base, ...patch };
    if (current) saveSubagent(sessionId, input.agent_id, next);
    if (patch.subtaskId) {
      try {
        await sendOrQueue(`/api/subtasks/${encodeURIComponent(patch.subtaskId)}`, {
          method: 'PATCH',
          body: { status: 'in_progress' },
          agentId: base.agentId || owner.agentId,
          sessionId,
        });
      } catch (err) {
        debug(`restored step subtask not set in_progress: ${err && err.message ? err.message : String(err)}`);
      }
    }
    return next;
  } catch (err) {
    debug(`step subtask not restored: ${err && err.message ? err.message : String(err)}`);
    return sub;
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      // already gone
    }
  }
}

/**
 * The agent_id of the subagent that spawned this one: Claude Code's meta `parentAgentId`, set only for a subagent
 * started by another subagent (`spawnDepth` >= 2). `meta` defaults to the subagent's `.meta.json`; `fallbackId` (the
 * caller's agent_id recorded with its Agent call) applies while the meta is not written yet. null otherwise.
 */
export function parentSubagentId(input, meta = readSubagentMeta(input), fallbackId = null) {
  const fromMeta = meta && typeof meta.parentAgentId === 'string' ? meta.parentAgentId : '';
  const id = String(fromMeta || fallbackId || '')
    .trim()
    .replace(/^agent-/i, '');
  const self = input && input.agent_id ? String(input.agent_id).replace(/^agent-/i, '') : '';
  return id && id !== self && /^[A-Za-z0-9_.-]+$/.test(id) ? id : null;
}

/**
 * The saved (and verified) mapping of the subagent that spawned this one, or null: a top-level spawn, an unknown
 * parent, or a parent the hook did not map. A nested subagent without its own mapping acts for this parent (its
 * agentId, task and subtask) instead of the session's top-level agent. Never throws.
 */
export function parentSubagent(input, meta, fallbackId = null) {
  const parentId = parentSubagentId(input, meta === undefined ? readSubagentMeta(input) : meta, fallbackId);
  if (!parentId) return null;
  const loaded = loadSubagent(input.session_id, parentId);
  if (!loaded) return null;
  // Checked against the parent's own transcript (next to the session transcript), like the subagent's own mapping.
  return verifySubagent(
    { session_id: input.session_id, transcript_path: input.transcript_path, agent_id: parentId },
    loaded,
  );
}

/** How often a subagent's tool calls heartbeat its ancestors' agents (well under the 9+ min idle / 15 min stale marks). */
export const ANCESTOR_HEARTBEAT_MS = 3 * 60 * 1000;
const ANCESTOR_HEARTBEAT_TIMEOUT_MS = 1000;
const ANCESTOR_DEPTH_MAX = 4;

/** Directory of the session's ancestor heartbeat marks (`<sid>.beats/<agentId>`, mtime = the last heartbeat). */
export function beatsDir(sessionId) {
  return join(stateDir(), `${safeName(sessionId)}.beats`);
}

/**
 * The AWM agents waiting on this subagent: the agent of each mapped (or credential-saved) ancestor subagent, walked
 * up through Claude Code's `parentAgentId` metas (at most ANCESTOR_DEPTH_MAX levels), then the session's own agent.
 * [] outside a subagent. Never throws.
 */
export function ancestorAgentIds(input, state = {}) {
  const sessionId = input && input.session_id;
  if (!sessionId || !input.agent_id) return [];
  const ids = [];
  const seen = new Set([String(input.agent_id).replace(/^agent-/i, '')]);
  let cur = input;
  for (let depth = 0; depth < ANCESTOR_DEPTH_MAX; depth++) {
    const parentId = parentSubagentId(cur, readSubagentMeta(cur));
    if (!parentId || seen.has(parentId)) break;
    seen.add(parentId);
    const mapped = loadSubagent(sessionId, parentId);
    const agentId = (mapped && mapped.agentId) || (loadSubagentCredential(sessionId, parentId) || {}).agentId;
    if (agentId) ids.push(plainAgentId(agentId));
    cur = { session_id: sessionId, transcript_path: input.transcript_path, agent_id: parentId };
  }
  if (state.agentId) ids.push(plainAgentId(state.agentId));
  return [...new Set(ids)];
}

/**
 * Mechanical heartbeat (AWM-534): a parent (an orchestrator, the main session) that waits on a long-running subagent
 * makes no AWM call of its own, so the board would mark it idle / stale and its task orphaned. Every tool call of a
 * subagent (pause-gate, PreToolUse on every tool) heartbeats each ancestor agent (ancestorAgentIds) at most every
 * ANCESTOR_HEARTBEAT_MS per session (a mark file written before the call, so parallel hooks do not all send one).
 * Returns the agent ids it heartbeated. Never throws.
 */
export async function heartbeatAncestors(input, state = {}, now = Date.now()) {
  let ids;
  try {
    ids = ancestorAgentIds(input, state);
  } catch {
    return [];
  }
  const due = [];
  for (const id of ids) {
    const mark = join(beatsDir(input.session_id), safeName(id));
    try {
      if (now - statSync(mark).mtimeMs < ANCESTOR_HEARTBEAT_MS) continue;
    } catch {
      // no mark yet
    }
    try {
      mkdirSync(beatsDir(input.session_id), { recursive: true, mode: 0o700 });
      writeFileSync(mark, '');
      utimesSync(mark, now / 1000, now / 1000);
    } catch {
      continue;
    }
    due.push(id);
  }
  await Promise.all(
    due.map((id) =>
      api(`/api/agents/${encodeURIComponent(id)}/heartbeat`, {
        method: 'POST',
        headers: agentHeaders(id),
        timeoutMs: ANCESTOR_HEARTBEAT_TIMEOUT_MS,
      }).catch((err) => debug(`ancestor heartbeat ${id} failed: ${err && err.message ? err.message : String(err)}`)),
    ),
  );
  return due;
}

/**
 * Who a hook acts as: `{agentId, taskId, subtaskId, inSubagent}`. Inside a subagent (`input.agent_id`) with a saved
 * subagent file: its agentId (fallback the session's), taskId and subtaskId. Inside a subagent without one (a light
 * agent such as awm:test-runner) spawned by a mapped subagent: that parent's values (parentSubagent). Inside another
 * unknown subagent: the session's agentId / taskId, no subtaskId. Otherwise the session's values. A mapping is first checked against the
 * subagent's prompt (verifySubagent), so a delegated subagent's commits and PRs follow its own `AWM-Delegate` task
 * even when parallel subagents swapped their pending calls at SubagentStart. `inSubagent` is true whenever
 * `input.agent_id` is set: such hooks must not move the session (current task, identity).
 */
export function sessionActor(input, state = {}) {
  const session = { agentId: state.agentId ?? null, taskId: state.taskId ?? null, subtaskId: null };
  const subagentId = input && input.agent_id;
  if (!subagentId) return { ...session, inSubagent: false };
  const loaded = loadSubagent(input.session_id, subagentId);
  // No mapping of its own (a light agent, or a subagent the hook did not bind): it acts for the subagent that
  // spawned it, when that one is mapped, else for the session.
  const sub = loaded ? verifySubagent(input, loaded) : parentSubagent(input);
  if (!sub) return { ...session, inSubagent: true };
  return {
    agentId: sub.agentId || session.agentId,
    taskId: sub.taskId || session.taskId,
    subtaskId: sub.subtaskId || null,
    inSubagent: true,
  };
}

/**
 * Per-session state. Fields: agentId, projectId, projectName, agentName (set when a hook registered the
 * agent), taskId, taskTitle,
 * lastRemindedAt, tipShown, editTipShown (the first-Edit "no task claimed" tip was shown), waitWarnedTaskId, inboxNotifiedId (id of the newest unread direct message the Stop
 * hook already nudged about), gateReported ({`<taskId>:<command>`: the last advisory push-gate message, not repeated}), broadcastDigestId (newest agent broadcast the prompt / session context already showed
 * as a digest), handoffRemindedTaskId (task the Stop hook already asked for a handoff),
 * lastCommitRemindedAt (PreToolUse commit reminder), versionBaseline ({pluginVersion, serverVersion,
 * serverProtocol} at the first session start), versionCheckDue (a task was finished: the Stop hook checks
 * versions), versionNotifiedKey (version drift the Stop hook already reported), followUpsDue ({taskId: {title,
 * remaining} | {title, followUps: [title]}}: finished tasks whose handoff left follow-ups to file as board tasks), followUpsNudged (task ids
 * the Stop hook already asked about), gates (the project's gate settings from register_agent / session start:
 * push-gate's fallback when it cannot fetch the project), agentSecret, credentialChanged (a hook's register call
 * replaced the stored secret: the next prompt names the new credential), updatedAt. Missing/corrupt file -> {}. Subtask timers live in their own
 * files (`<sid>.timers/`, see trackSubtaskTransitions); the legacy key subtaskTimers is migrated there.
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

/**
 * Runs `fn`, retrying while Windows refuses it because another process has the file at that moment (parallel hooks).
 * Gives up after 10 attempts (under 0.5 s of waiting) and rethrows; other errors (EEXIST) are thrown at once.
 */
function retryBusy(fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (attempt >= 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) throw err;
      // Random, so hooks that collided once do not collide again in step.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.ceil(Math.random() * attempt * 10));
    }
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
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  retryBusy(() => renameSync(tmp, file));
  return next;
}

/**
 * Per-session agent name for register_agent: `claude-code-<first 6 chars of session_id>`.
 * The server merges agents with the same name per project, so a distinct name per session keeps
 * parallel sessions apart. Falls back to `claude-code` when there is no session id.
 */
export function agentName(sessionId) {
  const short = String(sessionId ?? '')
    .trim()
    .slice(0, 6);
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
 * `Templates: a, b — create_task template: "<name>" appends their steps.` for the project's templates (objects
 * with a name, or plain names as in the register_agent result; at most `max` names, then `…`); '' when there
 * are none or the response is not a list.
 */
export function templatesLine(templates, max = TEMPLATE_NAMES_MAX) {
  const names = (Array.isArray(templates) ? templates : [])
    .map((t) => (typeof t === 'string' ? t : t && typeof t.name === 'string' ? t.name : ''))
    .filter(Boolean);
  if (names.length === 0) return '';
  const shown = names.slice(0, max).join(', ') + (names.length > max ? ', …' : '');
  return `Templates: ${shown} — create_task template: "<name>" appends their steps.`;
}

/**
 * `Labels: a, b — create_task labels: ["<name>"] tags a task.` for the project's label names (register_agent
 * `labels`, or names from GET /api/projects/:id/labels; at most `max`, then `…`); '' when there are none or the
 * value is not a list.
 */
export function labelsLine(labels, max = 10) {
  const names = (Array.isArray(labels) ? labels : []).filter((n) => typeof n === 'string' && n !== '');
  if (names.length === 0) return '';
  const shown = names.slice(0, max).join(', ') + (names.length > max ? ', …' : '');
  return `Labels: ${shown} — create_task labels: ["<name>"] tags a task.`;
}

/**
 * `Fields: Severity (choice, required), Area (multi_choice) — create_task fields: {"<name>": value}.` for the
 * project's custom fields (GET /api/projects/:id/fields: entries with `name`, `type`, `required`, `archivedAt`;
 * archived ones are skipped; at most `max`, then `…`); '' when there are none or the value is not a list.
 */
export function fieldsLine(fields, max = 10) {
  const live = (Array.isArray(fields) ? fields : []).filter(
    (f) => f && typeof f.name === 'string' && f.name !== '' && !f.archivedAt,
  );
  if (live.length === 0) return '';
  const shown =
    live
      .slice(0, max)
      .map((f) => {
        const tags = [typeof f.type === 'string' ? f.type : '', f.required ? 'required' : ''].filter(Boolean);
        return tags.length ? `${f.name} (${tags.join(', ')})` : f.name;
      })
      .join(', ') + (live.length > max ? ', …' : '');
  return `Fields: ${shown} — create_task fields: {"<name>": value}.`;
}

/** Sort rank of a task priority (`p0` urgent .. `p3` low); missing or unknown (older servers) = `p2`. */
export function priorityRank(priority) {
  const i = ['p0', 'p1', 'p2', 'p3'].indexOf(priority);
  return i === -1 ? 2 : i;
}

/**
 * `Review gate: ...` when the project requires review (CONTRACT "Review gate"): agents finish with `in_review`;
 * '' when it does not (or an older server without the field).
 */
export function reviewGateLine(project) {
  if (!project || project.reviewRequired !== true) return '';
  return 'Review gate: this project requires human review. Finish tasks with update_task status "in_review" (never "done"); a human approves them or sends them back to in_progress with a note and a direct message to you.';
}

/** The command a gated step runs, by `gateCommand` kind (`Project.gates.steps`). */
export const GATE_STEP_LABELS = Object.freeze({
  push: 'git push',
  'pr-create': 'gh pr create',
  'pr-merge': 'gh pr merge',
});

const GATES_LINE_PATHS = 5;
const GATES_LINE_COMMAND_MAX = 120;

/**
 * `Gates (<mode>) before <steps>: <checks>. Run node "<awm-gate.mjs>" --task <id> --agent <agentId> before pushing.`
 * for the project's gate settings (`Project.gates`, CONTRACT "Gates"), shown at session start. '' when the gates
 * are off, apply to no step, or the server sends none (older servers). `taskId` / `agentId` fill the command when
 * known; `script` is the awm-gate.mjs path to show (default: the machine-independent template).
 */
export function gatesLine(gates, { taskId = '', agentId = '', script = GATE_SCRIPT_TEMPLATE } = {}) {
  if (!gates || typeof gates !== 'object' || gates.enabled !== true) return '';
  const steps = (Array.isArray(gates.steps) ? gates.steps : []).map((s) => GATE_STEP_LABELS[s]).filter(Boolean);
  if (steps.length === 0) return '';
  const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : null);
  const command = (v) => {
    if (typeof v !== 'string' || v.trim() === '') return null;
    const c = v.trim().replace(/\s+/g, ' ');
    return c.length > GATES_LINE_COMMAND_MAX ? `${c.slice(0, GATES_LINE_COMMAND_MAX - 1)}…` : c;
  };
  const parts = [];
  if (count(gates.maxLines) !== null) parts.push(`max ${count(gates.maxLines)} lines`);
  if (count(gates.maxFiles) !== null) parts.push(`max ${count(gates.maxFiles)} files`);
  const protectedPaths = (Array.isArray(gates.protectedPaths) ? gates.protectedPaths : []).filter(
    (g) => typeof g === 'string' && g.trim() !== '',
  );
  if (protectedPaths.length > 0) {
    const more = protectedPaths.length > GATES_LINE_PATHS ? ', …' : '';
    parts.push(`protected ${protectedPaths.slice(0, GATES_LINE_PATHS).join(', ')}${more}`);
  }
  if (gates.requireTestChange === true) parts.push('tests required');
  const build = command(gates.buildCommand);
  const test = command(gates.testCommand);
  if (build) parts.push(`build \`${build}\``);
  if (test) parts.push(`tests \`${test}\``);
  const review = gates.review;
  if (review && typeof review === 'object' && review.enabled === true) {
    const reviewSteps = (Array.isArray(review.steps) ? review.steps : []).filter((s) => typeof s === 'string');
    parts.push(`review (${[typeof review.focus === 'string' ? review.focus : 'any', ...reviewSteps].join(', ')})`);
  }
  const mode = gates.mode === 'block' ? 'block' : 'warn';
  const checks = parts.length > 0 ? parts.join(', ') : 'no gate configured';
  const timeout = count(gates.commandTimeoutSec) ?? 600;
  const bash = build || test ? ` (Bash timeout >= ${timeout} s)` : '';
  return (
    `Gates (${mode}) before ${steps.join(', ')}: ${checks}. ` +
    `Run node "${script}" --task ${taskId || '<taskId>'} --agent ${agentId || '<agentId>'}${bash} before pushing.`
  );
}

/** `In review (waiting for the human, not claimable): #a, #b` for the project's tasks in review, or ''. */
export function inReviewLine(tasks, max = 10) {
  const ids = (Array.isArray(tasks) ? tasks : []).filter((t) => t && t.status === 'in_review').map((t) => `#${t.id}`);
  if (ids.length === 0) return '';
  const shown = ids.slice(0, max).join(', ') + (ids.length > max ? ', …' : '');
  return `In review (waiting for the human, not claimable): ${shown}`;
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

/** Agent protocol reminder injected at session start; `name` is this session's agent name (see agentName), `docScript` the awm-doc.mjs path to show. */
export function protocolLines(name, docScript = DOC_SCRIPT_TEMPLATE) {
  return [
    `Protocol v${PROTOCOL_VERSION} (AWM MCP tools):`,
    `1. Identity: registered by the plugin ("You are registered on the AWM board" line): reuse that agentId and projectId, skip register_agent. Otherwise (no such line, or an AWM call says the agent is unknown): register_agent (name "${name}", project = repository name = main checkout folder, also in a git worktree, rootPath = main checkout path, repoUrl = output of git remote get-url origin (omit when none), protocolVersion ${PROTOCOL_VERSION}; idempotent); relay protocolNotice to the user once. An agentCredential (<agentId>.<secret>) from context or register_agent goes as agentId in every call; never put it in messages, notes, prompts or toAgentId. Follow projectNotes and decisions (ADR-<n>).`,
    '2. agentId is your heartbeat: pass it to EVERY AWM call; ~15 min without one marks you stale and your tasks orphaned; after a long pause check with get_task your task is still yours.',
    '3. Claim or create: claim_task the highest-priority ready task (isReady; yours first, orphaned ones too) or create_task with a short subtasks plan [{title, estimate, model}] (several: one create_tasks call with blockedBy). Before planning read summary, recentHandoffs, dependencyHandoffs and call recall. An "AWM-Delegate:" line in your prompt: work only on that task or subtask. After claiming, reserve_paths the files/globs you touch; a warning means another open task holds them: coordinate (post_message / add_note); they clear on done or release. After claiming and when the work changes: set_agent_description (what you do, max 2 sentences, 140 chars).',
    '4. Subtasks: update_subtask -> in_progress before each step, -> done right after (startNext: true starts the next); add_subtasks as plan grows. Stuck externally: blocked + add_note why.',
    '5. Need a human decision: ask_human (taskId, question, options?; with options also recommended + ifNoAnswer; kind decision|info proceeds while the owner is away, approval for sign-offs), then wait_for_answer once (open: work on, a hook or get_task brings it); on proceedWith do it, no wait, no re-ask; never blocked for questions. Consent: pass topic; obey limits.',
    '6. After each commit: add_links (SHA + key files) on the task or the step (subtaskId); the plugin links its commits and gh PRs.',
    '7. Finished: update_task status "done" (review gate: "in_review" instead) + summary {changed, files, remaining} (+ followUps, ownerActions, notVerified) + dodConfirmed (Definition-of-Done ids you verified); tick verified criteria (criteriaDone: [ids]); never confirm or tick unchecked items. Stopping unfinished: release_task with a note.',
    '8. Messages: direct messages and human ones (fromAgentId null: follow them) need read_messages kind "direct" (page while nextCursor is set); agent broadcasts are informational. post_message changes or finishes that affect others.',
    `More in the MCP resource awm://guide: pause/stop, leases + reserve_number, parked waits, priority, labels, WIP limit, Markdown, decisions / project notes, comments, statuses. Long Markdown (over ~2000 chars or a .md file) goes to attach_document, a file via node "${docScript}" --agent <agentId> --task <taskId> [--subtask <id>] --file <path.md>.`,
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
  return `AWM server is older than the plugin (protocol ${serverProtocol} < ${pluginProtocol}): redeploy the board with \`node scripts/deploy.mjs\` on its host.`;
}

/**
 * Warning when the running plugin is older than the server's `latestPluginVersion` (a release without a protocol
 * bump says nothing otherwise); empty string when it is not, or either version is unknown.
 */
export function pluginBehindLine(running, installed, latest) {
  if (compareVersions(latest, running) <= 0) return '';
  // An unknown installed version compares as 0 to anything: it must also be newer than the running one.
  if (compareVersions(installed, running) > 0 && compareVersions(installed, latest) >= 0) {
    return `AWM plugin v${installed} is installed but this session runs v${running}: run /reload-plugins (or restart Claude Code).`;
  }
  return `AWM plugin v${running} is older than the latest release v${latest}, so newer hooks, skills and tools are missing: run \`claude plugin marketplace update awm && claude plugin update awm@awm\`, then /reload-plugins.`;
}

/**
 * Server meta from a settled `GET /api/meta`: `{serverVersion, protocolVersion, latestPluginVersion?}`, `{serverVersion: '',
 * protocolVersion: 0}` for a pre-versioning server (404), or null when unknown (network error, odd payload).
 */
export function metaFromSettled(settled) {
  if (settled.status === 'fulfilled') {
    const v = settled.value;
    if (!v || !Number.isInteger(v.protocolVersion)) return null;
    return {
      serverVersion: typeof v.serverVersion === 'string' ? v.serverVersion : '',
      protocolVersion: v.protocolVersion,
      ...(typeof v.latestPluginVersion === 'string' && { latestPluginVersion: v.latestPluginVersion }),
    };
  }
  return settled.reason instanceof ApiError && settled.reason.status === 404
    ? { serverVersion: '', protocolVersion: 0 }
    : null;
}

/** Root of the running plugin: $CLAUDE_PLUGIN_ROOT, else two levels above this script (hooks/scripts -> plugin). */
export function pluginRoot() {
  return process.env.CLAUDE_PLUGIN_ROOT || fileURLToPath(new URL('../..', import.meta.url));
}

// ---------------------------------------------------------------------------
// Hooks installed by `awm init --hooks` (<cwd>/.claude/settings.local.json, `--awm-source=init` marker)

const INIT_MARKER_RE = /(?:^|\s)--awm-source=init(?:\s|$)/;
// Run by Node, or by the native client (client/awm.sh) under the same name.
const HOOK_SCRIPT_RE = /\/hooks\/scripts\/([\w-]+)\.mjs"|\/client\/awm\.sh" ([a-z0-9-]+)/;
const plainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** `{ <script>: <timeout s> }` of the handlers in a hooks.json-shaped object (`{hooks: {<event>: [{hooks: [...]}]}}`). */
function handlerTimeouts(settings, { initOnly }) {
  const out = {};
  if (!plainObject(settings) || !plainObject(settings.hooks)) return out;
  for (const groups of Object.values(settings.hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!plainObject(g) || !Array.isArray(g.hooks)) continue;
      for (const h of g.hooks) {
        if (!plainObject(h) || typeof h.command !== 'string' || typeof h.timeout !== 'number') continue;
        if (initOnly && !INIT_MARKER_RE.test(h.command)) continue;
        const m = HOOK_SCRIPT_RE.exec(h.command.replace(/\\/g, '/'));
        const script = m && `${m[1] ?? m[2]}.mjs`;
        if (m) out[script] = Math.min(out[script] ?? Infinity, h.timeout);
      }
    }
  }
  return out;
}

/**
 * `awm init --hooks` entries whose `timeout` is below the plugin's hooks.json one (e.g. push-gate 5 s before the
 * gates raised it to 10 s), as `[{script, timeout, expected}]`. Entries without a timeout (Claude Code's default of
 * 60 s) and foreign hooks are ignored. Pure; never throws.
 */
export function lowInitHookTimeouts(localSettings, template) {
  const expected = handlerTimeouts(template, { initOnly: false });
  const installed = handlerTimeouts(localSettings, { initOnly: true });
  return Object.entries(installed)
    .filter(([script, timeout]) => typeof expected[script] === 'number' && timeout < expected[script])
    .map(([script, timeout]) => ({ script, timeout, expected: expected[script] }));
}

/**
 * Session-start line for `lowInitHookTimeouts` of `<cwd>/.claude/settings.local.json` against `<root>/hooks/hooks.json`,
 * or '' (none, files missing or unreadable).
 */
export function initHookTimeoutLine(cwd, root = pluginRoot()) {
  if (!cwd) return '';
  const readJson = (file) => {
    try {
      return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      return null;
    }
  };
  const local = readJson(join(String(cwd), '.claude', 'settings.local.json'));
  if (!local) return '';
  const low = lowInitHookTimeouts(local, readJson(join(root, 'hooks', 'hooks.json')));
  if (low.length === 0) return '';
  const list = low.map((l) => `${l.script} ${l.timeout} s (needs ${l.expected} s)`).join(', ');
  return `AWM: .claude/settings.local.json has AWM hooks from \`awm init --hooks\` with a timeout below the plugin's: ${list}. Tell the user to run \`awm init\` in this repository to refresh them (gates can be cut off otherwise).`;
}

/** `version` of `<root>/.claude-plugin/plugin.json` (the plugin this session runs), or '' when unreadable. */
export function pluginVersion(root = pluginRoot()) {
  try {
    const v = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version;
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

/**
 * Compares dotted numeric versions (`0.18.0`, `v1.2`; a pre-release suffix is ignored): -1, 0 or 1.
 * 0 when either is not a version (e.g. a git SHA), so an unknown version never counts as newer.
 */
export function compareVersions(a, b) {
  const parse = (v) =>
    (/^(\d+(?:\.\d+)*)(?:[-+].*)?$/.exec(
      String(v ?? '')
        .trim()
        .replace(/^v/, ''),
    ) || [])[1] || '';
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return 0;
  const xa = pa.split('.').map(Number);
  const xb = pb.split('.').map(Number);
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    const d = (xa[i] || 0) - (xb[i] || 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

/**
 * Highest AWM plugin version Claude Code has installed for `cwd`, from `plugins/installed_plugins.json` in
 * $CLAUDE_CONFIG_DIR (default ~/.claude): `awm@<marketplace>` entries with user scope, or a project/local
 * scope whose projectPath is `cwd`. '' when there is none or the file is unreadable.
 */
export function installedPluginVersion(cwd = process.cwd()) {
  let plugins;
  try {
    const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    plugins = JSON.parse(readFileSync(join(dir, 'plugins', 'installed_plugins.json'), 'utf8')).plugins;
  } catch {
    return '';
  }
  if (!plugins || typeof plugins !== 'object') return '';
  const here = normalizePath(cwd);
  let best = '';
  for (const [key, entries] of Object.entries(plugins)) {
    if (!key.startsWith('awm@') || !Array.isArray(entries)) continue;
    for (const e of entries) {
      if (!e || typeof e.version !== 'string') continue;
      const applies = !e.scope || e.scope === 'user' || (e.projectPath && normalizePath(e.projectPath) === here);
      if (applies && (!best || compareVersions(e.version, best) > 0)) best = e.version;
    }
  }
  return best;
}

/** `AWM plugin v<x> (protocol <n>); server v<y> (protocol <m>).` for the session-start context. */
export function versionsLine(running, meta, pluginProtocol = PROTOCOL_VERSION) {
  const plugin = `AWM plugin${running ? ` v${running}` : ''} (protocol ${pluginProtocol})`;
  if (!meta) return `${plugin}.`;
  return `${plugin}; server${meta.serverVersion ? ` v${meta.serverVersion}` : ''} (protocol ${meta.protocolVersion}).`;
}

/**
 * Version drift worth an awm-update run, one short phrase per change ([] = nothing changed): a newer
 * installed plugin than the running one, a server protocol other than the plugin's (or than at session
 * start), a server redeployed since session start. `meta` as from metaFromSettled (null = unknown);
 * `baseline` = {serverVersion, serverProtocol} recorded by session-start (null = none).
 */
export function versionChanges({
  running = '',
  installed = '',
  meta = null,
  baseline = null,
  pluginProtocol = PROTOCOL_VERSION,
} = {}) {
  const out = [];
  if (running && installed && compareVersions(installed, running) > 0) {
    out.push(`plugin ${installed} is installed but this session runs ${running}`);
  }
  if (meta) {
    if (meta.protocolVersion !== pluginProtocol) {
      out.push(`server speaks protocol ${meta.protocolVersion}, plugin ${pluginProtocol}`);
    } else if (
      baseline &&
      Number.isInteger(baseline.serverProtocol) &&
      baseline.serverProtocol !== meta.protocolVersion
    ) {
      out.push(`server protocol changed ${baseline.serverProtocol} -> ${meta.protocolVersion}`);
    }
    if (baseline && baseline.serverVersion && meta.serverVersion && baseline.serverVersion !== meta.serverVersion) {
      out.push(`server changed ${baseline.serverVersion} -> ${meta.serverVersion}`);
    }
  }
  return out;
}

/** Folder name of the working directory (handles both / and \ separators). */
export function projectNameFromCwd(cwd) {
  if (!cwd) return '';
  return (
    String(cwd)
      .split(/[\\/]+/)
      .filter(Boolean)
      .pop() || ''
  );
}

/** A project name from settings: the trimmed string when it has 1..100 chars, else ''. */
export function validProjectName(v) {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  return s.length >= 1 && s.length <= 100 ? s : '';
}

/** Normalizes a path for comparison (slashes, trailing separator, case on Windows-like paths). */
export function normalizePath(p) {
  if (!p) return '';
  let s = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[A-Za-z]:/.test(s) || process.platform === 'win32') s = s.toLowerCase();
  return s;
}

const GIT_TIMEOUT_MS = 1500;
const isAbsolutePath = (p) => /^(?:[A-Za-z]:)?[\\/]/.test(p);
const trimSeparators = (p) => p.replace(/[\\/]+$/, '');

/**
 * Project identity from the output of `git rev-parse --path-format=absolute --git-common-dir --show-toplevel`:
 * the repository's main checkout, so linked worktrees (`<repo>/.claude/worktrees/x`) share its project. Common
 * dir `<root>/.git` -> { name: basename(root), rootPath: root }; a bare repository `foo.git` -> { name: 'foo',
 * rootPath: <its path> }; any other common dir (e.g. a submodule's) -> the top level of the work tree. Null when
 * the output is not absolute paths (git older than 2.31 echoes `--path-format=absolute` instead).
 */
export function identityFromGit(output) {
  const [common = '', top = ''] = String(output ?? '')
    .split(/\r?\n/)
    .map((l) => trimSeparators(l.trim()))
    .filter(Boolean);
  if (!isAbsolutePath(common)) return null;
  const last = projectNameFromCwd(common);
  if (last === '.git') {
    const root = trimSeparators(common.slice(0, -last.length));
    const name = projectNameFromCwd(root);
    return name ? { name, rootPath: root } : null;
  }
  if (/^.+\.git$/i.test(last)) return { name: last.slice(0, -4), rootPath: common };
  const name = isAbsolutePath(top) ? projectNameFromCwd(top) : '';
  return name ? { name, rootPath: top } : null;
}

/** Runs the rev-parse of `identityFromGit` in `cwd` (1.5 s timeout, no window); '' on any failure. */
export function gitRevParse(cwd) {
  if (!cwd) return '';
  try {
    return execFileSync(
      'git',
      ['-C', String(cwd), 'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'],
      {
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
  } catch {
    return '';
  }
}

const NETWORK_SCHEMES = new Set(['https', 'http', 'ssh', 'git+ssh', 'ssh+git', 'git']);
const URL_FORM_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(?:[^/?#]*@)?([^/?#:@]+)(?::(\d*))?(\/[^?#]*)?(?:[?#].*)?$/;
const SCP_FORM_RE = /^(?:[^@/\s]+@)?([^:/\s@]+):(?!\/\/)(.+)$/;
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

function canonicalRepoPath(rawPath) {
  if (/[\s\\]/.test(rawPath)) return null;
  const segments = rawPath.split('/').filter(Boolean);
  const last = segments.length - 1;
  if (last >= 0) segments[last] = segments[last].replace(/\.git$/i, '');
  if (segments[last] === '') segments.pop();
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) return null;
  return segments.join('/');
}

/**
 * Canonical form of a git remote URL: `https://<host>/<path>` (host lower-cased, userinfo/port/query/.git/trailing
 * slash dropped), null for empty, unparseable or local remotes. Never throws.
 * KEEP IN SYNC with packages/shared/src/repoUrl.ts (the plugin is dependency-free and cannot import @awm/shared);
 * test/hooks.test.mjs runs the shared case table (packages/shared/src/repoUrl.cases.json) and compares both implementations.
 */
export function canonicalRepoUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  let host;
  let path;
  const url = URL_FORM_RE.exec(s);
  if (url) {
    if (!NETWORK_SCHEMES.has(url[1].toLowerCase())) return null;
    host = url[2];
    path = url[4] ?? '';
  } else if (!s.includes('://')) {
    const scp = SCP_FORM_RE.exec(s);
    if (!scp) return null;
    host = scp[1];
    path = scp[2];
    if (!host.includes('.') && host.toLowerCase() !== 'localhost') return null;
  } else {
    return null;
  }
  host = host.toLowerCase().replace(/\.$/, '');
  if (!HOST_RE.test(host)) return null;
  if (host === 'www.github.com') host = 'github.com';
  const canonical = canonicalRepoPath(path);
  return canonical ? `https://${host}/${canonical}` : null;
}

/** True when both remotes canonicalise and match case-insensitively. KEEP IN SYNC with packages/shared/src/repoUrl.ts. */
export function sameRepoUrl(a, b) {
  const ca = canonicalRepoUrl(a);
  const cb = canonicalRepoUrl(b);
  return ca !== null && cb !== null && ca.toLowerCase() === cb.toLowerCase();
}

/** Runs `git remote get-url origin` in `cwd` (1.5 s timeout, no window); '' on any failure (no origin, no git). */
export function gitOriginUrl(cwd) {
  if (!cwd) return '';
  try {
    return execFileSync('git', ['-C', String(cwd), 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

const identityCache = new Map();

/**
 * The AWM project of a working directory: `{ name, rootPath }` of its git repository's main checkout (see
 * identityFromGit; a worktree resolves to its repository), else `{ name: projectNameFromCwd(cwd), rootPath: cwd }`
 * (no git, not a repository, old git), plus `repoUrl` (canonical origin remote) when origin has one. `run` (the
 * rev-parse runner) and `origin` (the origin-URL runner) are injectable for tests; results of the
 * default runner are cached per process.
 */
export function projectIdentity(cwd, run = gitRevParse, origin = gitOriginUrl) {
  const key = String(cwd ?? '');
  const cacheable = run === gitRevParse && origin === gitOriginUrl;
  const cached = cacheable ? identityCache.get(key) : undefined;
  if (cached) return cached;
  let identity = identityFromGit(run(cwd)) || { name: projectNameFromCwd(cwd), rootPath: cwd ? String(cwd) : '' };
  // The canonical origin remote identifies the repository across checkouts in differently named folders; it is also
  // kept with a settings override (registration sends it), but findProject ignores it then.
  const repoUrl = canonicalRepoUrl(origin(cwd));
  if (repoUrl) identity = { ...identity, repoUrl };
  // A "project" in .claude/awm.json names the board project (fromSettings: findProject matches it by name only);
  // the rootPath stays the repository's.
  const override = validProjectName(readRepoSettings(cwd).project);
  if (override) identity = { ...identity, name: override, fromSettings: true };
  if (cacheable) identityCache.set(key, identity);
  return identity;
}

/**
 * The project of `projects` (GET /api/projects) a session works in: the one whose `repoUrl` is the identity's origin
 * remote (sameRepoUrl; not for a .claude/awm.json override), else the one named like the identity (case-insensitive), else the one with a root (`rootPath` or one of `rootPaths`, another OS sharing the board DB)
 * equal to the identity's rootPath or `cwd`; undefined when none.
 */
export function findProject(projects, identity, cwd) {
  const list = Array.isArray(projects) ? projects : [];
  const name = String(identity.name || '').toLowerCase();
  const paths = new Set([normalizePath(identity.rootPath), normalizePath(cwd)].filter(Boolean));
  return (
    (!identity.fromSettings &&
      identity.repoUrl &&
      list.find((p) => p.repoUrl && sameRepoUrl(p.repoUrl, identity.repoUrl))) ||
    (name && list.find((p) => String(p.name || '').toLowerCase() === name)) ||
    // A name from .claude/awm.json wins: no rootPath fallback to the repository's own project.
    (identity.fromSettings
      ? undefined
      : list.find((p) =>
          [p.rootPath, ...(Array.isArray(p.rootPaths) ? p.rootPaths : [])].some(
            (r) => r && paths.has(normalizePath(r)),
          ),
        ))
  );
}

/**
 * `POST /api/agents/register` for this session (name = agentName(sessionId); same input and result as the MCP
 * register_agent) and stores agentId / projectId / projectName / agentName in the session state. Returns
 * `{ status: 'registered', result }`, or `{ status }` = 'unsupported' (404: a server without the route),
 * 'failed' (another HTTP error, odd payload) or 'unreachable'. Never throws.
 */
export async function registerSession(sessionId, projectName, identity) {
  const name = agentName(sessionId);
  let result;
  // Re-registration (resume / compact / clear) presents the stored secret, so the server answers `kept`.
  const storedSecret = loadState(sessionId).agentSecret;
  try {
    result = await api('/api/agents/register', {
      method: 'POST',
      headers: typeof storedSecret === 'string' && storedSecret ? { 'x-awm-agent-secret': storedSecret } : {},
      body: {
        name,
        project: projectName,
        rootPath: identity.rootPath || undefined,
        repoUrl: identity.repoUrl || undefined,
        protocolVersion: PROTOCOL_VERSION,
      },
    });
  } catch (err) {
    debug(`register failed: ${err && err.message ? err.message : String(err)}`);
    if (!(err instanceof ApiError)) return { status: 'unreachable' };
    return { status: err.status === 404 ? 'unsupported' : 'failed' };
  }
  if (!result || typeof result.agentId !== 'string' || typeof result.projectId !== 'string')
    return { status: 'failed' };
  const secret = secretPatch(result);
  // A new secret replacing a stored one: the model still passes the old credential, so the next prompt names the
  // new one (prompt-context, `credentialChanged`).
  const changed =
    typeof storedSecret === 'string' && storedSecret && secret.agentSecret && secret.agentSecret !== storedSecret;
  saveState(sessionId, {
    agentId: result.agentId,
    projectId: result.projectId,
    projectName: result.projectName,
    agentName: name,
    // Tool-call trace opt-in (CONTRACT "Tool-call trace"); false on older servers (no field).
    toolTrace: result.toolTrace === true,
    ...secret,
    ...(changed ? { credentialChanged: true } : {}),
  });
  rememberSecret(result.agentId, secret.agentSecret || (typeof storedSecret === 'string' ? storedSecret : ''));
  return { status: 'registered', result };
}

/**
 * Makes sure this session has a live AWM agent: the hooks register it themselves instead of waiting for the
 * model to call register_agent. Keeps the stored agent when its heartbeat succeeds (or fails for another reason
 * than "unknown agent") and, when `projects` (GET /api/projects) is given, it belongs to the cwd's project.
 * Otherwise (no agent, unknown to the server, another project) registers via registerSession under the name of
 * the matching project (findProject; fetches /api/projects when `projects` is not given), else the identity's.
 * `liveness` = agentLiveness(state.agentId) when already fetched. Returns { status, identity, project, agentId,
 * projectId, agentName, result }: status 'kept' | 'registered' | 'unsupported' | 'failed' | 'unreachable' |
 * 'skipped' (no session id); agentId is undefined when the session has no usable agent.
 */
export async function ensureRegistered(input, state, { projects, liveness } = {}) {
  const sessionId = input.session_id;
  const cwd = input.cwd || process.cwd();
  const identity = projectIdentity(cwd);
  // Worker mode (README "Worker mode"): `awm worker` pre-registered this session's agent and passes it in
  // AWM_AGENT_ID. Adopt it (instead of registering `claude-code-<id>`) when the board still knows it.
  // It may be the compound credential `<agentId>.<secret>` (or come with AWM_AGENT_SECRET): keep the plain id and the
  // secret apart in the state.
  const envRaw = (process.env.AWM_AGENT_ID || '').trim();
  const envId = plainAgentId(envRaw);
  const envSecret = secretOfCredential(envRaw) || (process.env.AWM_AGENT_SECRET || '').trim();
  if (envId && state.agentId !== envId && sessionId) {
    if (envSecret) rememberSecret(envId, envSecret);
    const envLive = await agentLiveness(envId);
    if (envLive === 'live' || envLive === 'error') {
      const agentName = (process.env.AWM_AGENT_NAME || '').trim() || envId;
      const projectId = (process.env.AWM_PROJECT_ID || '').trim() || null;
      saveState(sessionId, { agentId: envId, projectId, agentName, ...(envSecret ? { agentSecret: envSecret } : {}) });
      return { status: 'kept', identity, agentId: envId, projectId, agentName, adopted: true };
    }
    if (envLive === 'unknown') debug(`AWM_AGENT_ID ${envId} is unknown to the board: registering normally`);
  }
  const live = liveness ?? (await agentLiveness(state.agentId));
  if (live === 'unreachable') return { status: 'unreachable', identity };
  const kept = {
    status: 'kept',
    identity,
    agentId: state.agentId,
    projectId: state.projectId,
    agentName: state.agentName,
  };
  if (live === 'live' || live === 'error') {
    if (projects === undefined) return kept;
    const project = findProject(projects, identity, cwd);
    if (!state.projectId || (project && project.id === state.projectId)) return { ...kept, project };
  }
  const fallback = live === 'live' || live === 'error' ? kept : { identity };
  if (!sessionId) return { ...fallback, status: 'skipped' };
  const list = projects !== undefined ? projects : await api('/api/projects').catch(() => null);
  const project = findProject(list, identity, cwd);
  const reg = await registerSession(sessionId, project ? project.name : identity.name, identity);
  if (reg.status === 'registered') {
    const r = reg.result;
    return {
      status: 'registered',
      identity,
      project,
      agentId: r.agentId,
      projectId: r.projectId,
      agentName: agentName(sessionId),
      result: r,
    };
  }
  // The server no longer knows the stored agent: forget it so later hooks stop heartbeating a dead id.
  if (live === 'unknown') saveState(sessionId, { agentId: null, projectId: null, agentName: null });
  return { ...fallback, project, status: reg.status };
}

/**
 * True when a shell command runs `git commit` (also `git -C <dir> commit`, `git -c k=v commit`, after `&&`,
 * `;` or `cd x &&`); not `git commit-tree` or `git log --grep commit`.
 */
export const GIT_COMMIT_RE =
  /(?:^|[\s;&|({`])git(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--?[A-Za-z][\w-]*(?:=\S+)?))*\s+commit(?![\w-])/;

export function isGitCommit(command) {
  return typeof command === 'string' && GIT_COMMIT_RE.test(command);
}

const GIT_OPTS = String.raw`(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--?[A-Za-z][\w-]*(?:=\S+)?))*`;
const GH_OPTS = String.raw`(?:\s+(?:(?:-R|--repo)\s+(?:"[^"]*"|'[^']*'|\S+)|--repo=\S+))*`;
const BOUNDARY = String.raw`(?:^|[\s;&|({\`])`;
const GIT_PUSH_RE = new RegExp(`${BOUNDARY}git${GIT_OPTS}\\s+push(?![\\w-])`);
const GH_PR_CREATE_RE = new RegExp(`${BOUNDARY}gh${GH_OPTS}\\s+pr\\s+create(?![\\w-])`);
const GH_PR_MERGE_RE = new RegExp(`${BOUNDARY}gh${GH_OPTS}\\s+pr\\s+merge(?![\\w-])`);

/**
 * Which gated step a shell command runs: 'push' (`git push`, also `git -C x push`), 'pr-create' (`gh pr create`),
 * 'pr-merge' (`gh pr merge`) or ''. Same command boundaries as `GIT_COMMIT_RE`; not `git push-x`, not
 * `git log --grep push`. A chain with several gated steps yields the strictest (merge > create > push).
 */
export function gateCommand(command) {
  if (typeof command !== 'string') return '';
  const text = blankQuoted(command);
  if (GH_PR_MERGE_RE.test(text)) return 'pr-merge';
  if (GH_PR_CREATE_RE.test(text)) return 'pr-create';
  if (GIT_PUSH_RE.test(text)) return 'push';
  return '';
}

// Heredoc (header kept, body dropped), PowerShell here-strings, double- and single-quoted strings; leftmost wins.
const QUOTED_RE =
  /(<<-?[ \t]*(['"]?)(\w+)\2[^\n]*)\n[\s\S]*?\n[ \t]*\3[ \t]*(?=\n|$)|@'[\s\S]*?'@|@"[\s\S]*?"@|"(?:\\.|[^"\\])*"|'[^']*'/g;

/** The command with the contents of quoted strings and heredoc bodies removed, so quoted text never matches. */
export function blankQuoted(command) {
  return command.replace(QUOTED_RE, (_m, header) => (header !== undefined ? header : '""'));
}

/** True when a shell command runs `gh pr create` (also `gh -R o/r pr create`); quoted text never matches. */
export function isGhPrCreate(command) {
  return typeof command === 'string' && GH_PR_CREATE_RE.test(blankQuoted(command));
}

/** True when a shell command runs `gh pr merge`; quoted text never matches. */
export function isGhPrMerge(command) {
  return typeof command === 'string' && GH_PR_MERGE_RE.test(blankQuoted(command));
}

// `gh pr merge` options that take a value (the next token), so it is not mistaken for the PR argument.
const GH_MERGE_VALUE_FLAGS = new Set([
  '-b',
  '--body',
  '-F',
  '--body-file',
  '-t',
  '--subject',
  '-A',
  '--author-email',
  '--match-head-commit',
  '-R',
  '--repo',
]);

/**
 * The PR argument (number, URL or branch; '' = none), the `-R/--repo` value ('' = none) and whether it only
 * (un)schedules an auto-merge (`auto`: `--auto` / `--disable-auto`) of the first `gh pr merge` in a shell command, or
 * null without one. Quoted values are unknown (blanked), so they count as absent; a redirection (`2>&1`, `> out`,
 * `</dev/null`) ends the arguments.
 */
export function ghPrMergeTarget(command) {
  if (typeof command !== 'string') return null;
  const text = blankQuoted(command);
  const m = GH_PR_MERGE_RE.exec(text);
  if (!m) return null;
  const known = (v) => (v && v !== '""' ? v : '');
  let repo = known((/(?:-R|--repo)(?:\s+|=)(\S+)/.exec(m[0]) || [])[1]);
  let arg = '';
  let auto = false;
  const tokens = text
    .slice(m.index + m[0].length)
    .split(/[;&|\n)`]/)[0]
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (/^\d*[<>&]/.test(t)) break;
    if (!t.startsWith('-')) {
      if (!arg) arg = known(t);
      continue;
    }
    const eq = t.indexOf('=');
    const name = eq >= 0 ? t.slice(0, eq) : t;
    const value = eq >= 0 ? t.slice(eq + 1) : GH_MERGE_VALUE_FLAGS.has(name) ? tokens[++i] : undefined;
    if (name === '-R' || name === '--repo') repo = known(value);
    if (name === '--auto' || name === '--disable-auto') auto = true;
  }
  return { arg, repo, auto };
}

const PR_URL_RE = /https?:\/\/[^\s"'<>]+\/pull\/\d+/g;

/** The last pull request URL (`https://.../pull/<n>`) in a text, or ''. */
export function prUrlFrom(text) {
  const all = String(text ?? '').match(PR_URL_RE);
  return all ? all[all.length - 1] : '';
}

/** PR number from the last PR URL in a text, else from gh's "pull request OWNER/REPO#<n>" wording, or ''. */
export function prNumberFrom(text) {
  const url = prUrlFrom(text);
  if (url) return /(\d+)$/.exec(url)[1];
  const m = /pull request (?:[\w.-]+\/[\w.-]+)?#(\d+)/i.exec(String(text ?? ''));
  return m ? m[1] : '';
}

/**
 * Task reference from a marker in a commit message or command: `[awm:<taskId>]` (the id) or `[AWM-12]` (a task key,
 * returned as written; the server resolves id or key), or ''.
 */
export function commitMarker(message) {
  const text = String(message ?? '');
  const m = /\[awm:([A-Za-z0-9_-]{4,32})\]/.exec(text) || /\[([A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]{0,8})\]/.exec(text);
  return m ? m[1] : '';
}

/** SHA from git's commit summary line `[branch (root-commit) abc1234] message`, or ''. */
export function commitShaFrom(text) {
  const m = /^\[(?:[^\]\n]*\s)?([0-9a-f]{7,40})\]/m.exec(String(text ?? ''));
  return m ? m[1] : '';
}

/** Text output of a tool call (Bash: {stdout, stderr}; a plain string; anything else as JSON). */
export function outputText(resp) {
  if (typeof resp === 'string') return resp;
  if (resp && typeof resp === 'object') {
    const parts = [resp.stdout, resp.output, resp.result].filter((v) => typeof v === 'string');
    if (parts.length > 0) return parts.join('\n');
  }
  try {
    return JSON.stringify(resp ?? '');
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Per-repo settings (<cwd>/.claude/awm.json)
// ---------------------------------------------------------------------------

const DOD_AUTO_CONFIRM_MAX = 20;
const DOD_AUTO_CONFIRM_ITEM_MAX = 50;

/**
 * Per-repo plugin settings from `<cwd>/.claude/awm.json` (UTF-8, leading BOM stripped); {} when there is no cwd or
 * the file is missing, unreadable, not JSON or not an object. The one reader of the file (settings.mjs validates
 * its own keys on top of it). Unknown keys pass through. The hook keys validated here are dropped when invalid
 * (consumers apply defaults): `gate` is kept only as "warn" | "block"; `dodAutoConfirm` only as an array, reduced to
 * its trimmed non-empty strings of at most 50 chars (first 20). Never throws; not cached.
 */
export function readRepoSettings(cwd) {
  if (!cwd) return {};
  let raw;
  try {
    // A leading UTF-8 BOM (PowerShell 5.1 writes one) is not JSON.
    raw = JSON.parse(readFileSync(join(String(cwd), '.claude', 'awm.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return {};
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const settings = { ...raw };
  if ('gate' in settings && settings.gate !== 'warn' && settings.gate !== 'block') delete settings.gate;
  if ('dodAutoConfirm' in settings) {
    const list = settings.dodAutoConfirm;
    if (Array.isArray(list)) {
      settings.dodAutoConfirm = list
        .filter((v) => typeof v === 'string')
        .map((v) => v.trim())
        .filter((v) => v && v.length <= DOD_AUTO_CONFIRM_ITEM_MAX)
        .slice(0, DOD_AUTO_CONFIRM_MAX);
    } else {
      delete settings.dodAutoConfirm;
    }
  }
  return settings;
}

// ---------------------------------------------------------------------------
// Subtask effort (CONTRACT "Subtask effort")
// ---------------------------------------------------------------------------

/** Transcripts larger than this are not read (tokens unknown). */
export const TRANSCRIPT_MAX_BYTES = 500 * 1024 * 1024;
const EFFORT_SECONDS_MAX = 30 * 24 * 3600;
const SUBTASK_TIMER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const tokenCount = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/**
 * Token usage in a Claude Code transcript (JSONL, streamed line by line): the `type: 'assistant'` lines with
 * `message.usage` whose `timestamp` lies in [fromIso, toIso] (every such line when fromIso is null: subagent
 * transcripts), except sidechain lines (`isSidechain: true`) unless `sidechain` is true (a subagent's own transcript
 * marks every line as sidechain), de-duplicated by `message.id` (Claude Code writes one
 * line per content block; the largest count per field wins). Resolves to `{inputTokens (input + cache creation),
 * outputTokens, cacheReadTokens, model?}`, or null when the file is missing, larger than `maxBytes` (500 MB), unreadable
 * or has no such line (tokens unknown). `model` = the `message.model` with the most output tokens (`<synthetic>`
 * ignored; absent when no line names one). Never rejects.
 */
export async function transcriptUsage(
  path,
  fromIso,
  toIso,
  { maxBytes = TRANSCRIPT_MAX_BYTES, sidechain = false } = {},
) {
  if (!path) return null;
  const windowed = fromIso !== null && fromIso !== undefined;
  const fromMs = windowed ? Date.parse(fromIso) : -Infinity;
  const toMs = windowed && toIso ? Date.parse(toIso) : Infinity;
  const byId = new Map();
  let anonymous = 0;
  try {
    if (statSync(path).size > maxBytes) return null;
    const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.includes('"assistant"')) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || entry.type !== 'assistant' || (entry.isSidechain === true && !sidechain) || !entry.message)
        continue;
      const usage = entry.message.usage;
      if (!usage || typeof usage !== 'object') continue;
      if (windowed) {
        const at = Date.parse(entry.timestamp);
        if (!(at >= fromMs && at <= toMs)) continue;
      }
      const counts = {
        inputTokens: tokenCount(usage.input_tokens) + tokenCount(usage.cache_creation_input_tokens),
        outputTokens: tokenCount(usage.output_tokens),
        cacheReadTokens: tokenCount(usage.cache_read_input_tokens),
      };
      const model = transcriptModel(entry.message.model);
      const id = typeof entry.message.id === 'string' && entry.message.id ? entry.message.id : `#${anonymous++}`;
      const prev = byId.get(id);
      byId.set(
        id,
        prev
          ? {
              inputTokens: Math.max(prev.inputTokens, counts.inputTokens),
              outputTokens: Math.max(prev.outputTokens, counts.outputTokens),
              cacheReadTokens: Math.max(prev.cacheReadTokens, counts.cacheReadTokens),
              model: prev.model ?? model,
            }
          : { ...counts, model },
      );
    }
  } catch {
    return null;
  }
  if (byId.size === 0) return null;
  const total = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  const outputByModel = new Map();
  for (const c of byId.values()) {
    total.inputTokens += c.inputTokens;
    total.outputTokens += c.outputTokens;
    total.cacheReadTokens += c.cacheReadTokens;
    if (c.model) outputByModel.set(c.model, (outputByModel.get(c.model) ?? 0) + c.outputTokens);
  }
  let model = null;
  for (const [name, output] of outputByModel) if (model === null || output > outputByModel.get(model)) model = name;
  return model ? { ...total, model } : total;
}

/** A transcript's `message.model` as sent in effort (trimmed, max 100 chars); null for none or `<synthetic>`. */
function transcriptModel(v) {
  if (typeof v !== 'string') return null;
  const name = v.trim().slice(0, 100);
  return name && name !== '<synthetic>' ? name : null;
}

/** Most bytes of a transcript `readTurn` reads per call (the newest ones when more were appended). */
export const TURN_MAX_BYTES = 5 * 1024 * 1024;

/**
 * The complete JSONL lines appended to `path` since byte `offset` (the Stop hook's turn digest): at most
 * `maxBytes`, the newest ones when more were appended (the first, cut line is dropped then). A trailing line
 * without its newline yet is left for the next call. The offset restarts at 0 when the file shrank (a new or
 * rewritten file). Resolves to `{ lines, offset }` (the offset for the next call), or null when the file is
 * missing or unreadable. Never throws.
 */
export function readTurn(path, offset = 0, { maxBytes = TURN_MAX_BYTES } = {}) {
  if (!path) return null;
  let fd;
  try {
    const size = statSync(path).size;
    let from = Number.isInteger(offset) && offset >= 0 && offset <= size ? offset : 0;
    const skipped = size - from > maxBytes;
    if (skipped) from = size - maxBytes;
    const buf = Buffer.alloc(size - from);
    fd = openSync(path, 'r');
    let read = 0;
    while (read < buf.length) {
      const n = readSync(fd, buf, read, buf.length - read, from + read);
      if (n <= 0) break;
      read += n;
    }
    const lastNl = buf.subarray(0, read).lastIndexOf(0x0a);
    if (lastNl < 0) return { lines: [], offset: skipped ? from + read : from };
    const lines = buf.subarray(0, lastNl).toString('utf8').split('\n');
    if (skipped) lines.shift();
    return { lines: lines.filter((l) => l.trim()), offset: from + lastNl + 1 };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * The `effort` body of a measurement that started at `startedAtIso` and ends at `now`: whole seconds (0..30 days)
 * plus the token counts of `usage` when known. Null when the start time is invalid.
 */
export function effortOf(startedAtIso, usage, now = Date.now()) {
  const started = Date.parse(startedAtIso);
  if (!Number.isFinite(started)) return null;
  const seconds = Math.min(EFFORT_SECONDS_MAX, Math.max(0, Math.round((now - started) / 1000)));
  return { seconds, ...(usage || {}) };
}

/** Subtask ids of the session's running subagents (their `<session>.subagents/*.json` mappings). */
export function subagentSubtaskIds(sessionId) {
  const ids = new Set();
  if (!sessionId) return ids;
  let names;
  try {
    names = readdirSync(subagentDir(sessionId));
  } catch {
    return ids;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const sub = JSON.parse(readFileSync(join(subagentDir(sessionId), name), 'utf8'));
      if (sub && typeof sub.subtaskId === 'string' && sub.subtaskId) ids.add(sub.subtaskId);
    } catch {
      // vanished or corrupt
    }
  }
  return ids;
}

/**
 * Transitions for the subtasks a sync wrote: each item (trimmed title) takes the next live subtask of the returned
 * TaskDetail with the same trimmed title, in board order (the server matches the same way), with that subtask's
 * `effort` (see trackSubtaskTransitions). Subtasks the items did not name are left out.
 */
export function syncedTransitions(items, detail) {
  const subtasks = detail && Array.isArray(detail.subtasks) ? detail.subtasks : [];
  const used = new Set();
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    const title = item && typeof item.title === 'string' ? item.title.trim() : '';
    if (!title) continue;
    const sub = subtasks.find(
      (s) => s && typeof s.id === 'string' && !used.has(s.id) && String(s.title || '').trim() === title,
    );
    if (!sub) continue;
    used.add(sub.id);
    out.push({ subtaskId: sub.id, status: sub.status, effort: sub.effort ?? null });
  }
  return out;
}

/** Directory of the session's subtask timers (one `<subtaskId>.json` per timed step, see trackSubtaskTransitions). */
export function timerDir(sessionId) {
  return join(stateDir(), `${safeName(sessionId)}.timers`);
}

const timerPath = (sessionId, subtaskId) => join(timerDir(sessionId), `${safeName(subtaskId)}.json`);

/** Starts a timer unless one runs: exclusive create, so two hooks at once never reset or duplicate it. */
function startTimer(sessionId, subtaskId, timer) {
  try {
    retryBusy(() => {
      mkdirSync(timerDir(sessionId), { recursive: true });
      writeFileSync(timerPath(sessionId, subtaskId), JSON.stringify({ subtaskId, ...timer }), { flag: 'wx' });
    });
  } catch {
    // already running (EEXIST) or unwritable
  }
}

/** Removes a timer; true only for the caller whose unlink took it (a parallel hook gets false). */
function takeTimer(sessionId, subtaskId) {
  try {
    unlinkSync(timerPath(sessionId, subtaskId));
    return true;
  } catch {
    return false;
  }
}

/**
 * Moves the legacy state key `subtaskTimers` ({subtaskId: {startedAt}}, plugin <= 0.42) into timer files and clears
 * it: a one-time upgrade of a session that ran an older plugin.
 */
function migrateLegacyTimers(sessionId, state, now) {
  if (!state.subtaskTimers || typeof state.subtaskTimers !== 'object') return;
  for (const [id, t] of Object.entries(loadSubtaskTimers(sessionId, { subtaskTimers: state.subtaskTimers }, now))) {
    startTimer(sessionId, id, t);
  }
  saveState(sessionId, { subtaskTimers: null });
}

/**
 * The session's running subtask timers, `{<subtaskId>: {startedAt, seenMeasuredAt?}}`: the timer files plus the
 * legacy state key `subtaskTimers` of `state` (when given). Timer files older than 7 days are deleted and skipped.
 */
export function loadSubtaskTimers(sessionId, state = null, now = Date.now()) {
  const timers = {};
  if (!sessionId) return timers;
  const fresh = (t) => {
    const at = Date.parse(t && t.startedAt);
    return Number.isFinite(at) && now - at <= SUBTASK_TIMER_MAX_AGE_MS;
  };
  const legacy = state && state.subtaskTimers && typeof state.subtaskTimers === 'object' ? state.subtaskTimers : {};
  for (const [id, t] of Object.entries(legacy)) if (fresh(t)) timers[id] = { startedAt: t.startedAt };
  let names = [];
  try {
    names = readdirSync(timerDir(sessionId));
  } catch {
    // none yet
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = join(timerDir(sessionId), name);
    try {
      const t = JSON.parse(readFileSync(file, 'utf8'));
      if (!t || typeof t.subtaskId !== 'string') continue;
      if (!fresh(t)) {
        unlinkSync(file);
        continue;
      }
      timers[t.subtaskId] = {
        startedAt: t.startedAt,
        ...('seenMeasuredAt' in t ? { seenMeasuredAt: t.seenMeasuredAt } : {}),
      };
    } catch {
      // vanished or corrupt
    }
  }
  return timers;
}

/**
 * True when a done transition carries a measurement someone else made during this timer's run (e.g. SubagentStop).
 * Compares server timestamps only: the timer keeps the `effort.measuredAt` the server reported when the step went
 * in_progress (`seenMeasuredAt`, null = unmeasured), and any other value now is a newer measurement, whatever the
 * clock skew between the hook and the server. Timers without it (legacy, or a start without an effort field) fall
 * back to comparing with the local start time.
 */
export function measuredDuringRun(timer, effort) {
  const measuredAt =
    effort && typeof effort === 'object' && typeof effort.measuredAt === 'string' ? effort.measuredAt : null;
  if (!measuredAt) return false;
  if (timer && 'seenMeasuredAt' in timer) return measuredAt !== timer.seenMeasuredAt;
  return Date.parse(measuredAt) >= Date.parse(timer && timer.startedAt);
}

/**
 * Times the session's subtasks from their status transitions (`[{subtaskId, status, effort?}]`, from AWM results the
 * session saw). One timer file per step (`<session>.timers/<subtaskId>.json`: {subtaskId, startedAt, seenMeasuredAt}),
 * so parallel hooks never lose or bring back each other's timers: `in_progress` without a timer starts one (exclusive
 * create), `todo` drops it, `blocked` keeps it, `done` with a timer takes it (unlink: only one hook wins) and sends
 * `PATCH /api/subtasks/:id {effort}` (seconds since the start, tokens of `transcriptPath` in that window; queued in
 * the outbox when the server is down). Never timed: subtasks of the session's running subagents (subagent-lifecycle
 * measures them). The timer is dropped without a PATCH when someone else measured the step during the run
 * (measuredDuringRun) and when the session has no agentId. Timers older than 7 days are pruned. Returns the number
 * of effort writes attempted; a failed write is only logged (`debug`).
 */
export async function trackSubtaskTransitions(sessionId, transitions, transcriptPath, { now = Date.now() } = {}) {
  if (!sessionId || !Array.isArray(transitions) || transitions.length === 0) return 0;
  const state = loadState(sessionId);
  migrateLegacyTimers(sessionId, state, now);
  const subagentOwned = subagentSubtaskIds(sessionId);
  const finished = [];
  for (const tr of transitions) {
    const id = tr && typeof tr.subtaskId === 'string' ? tr.subtaskId : '';
    if (!id || subagentOwned.has(id)) continue;
    if (tr.status === 'in_progress') {
      const seen =
        'effort' in tr
          ? { seenMeasuredAt: (tr.effort && typeof tr.effort.measuredAt === 'string' && tr.effort.measuredAt) || null }
          : {};
      startTimer(sessionId, id, { startedAt: new Date(now).toISOString(), ...seen });
    } else if (tr.status === 'todo') {
      takeTimer(sessionId, id);
    } else if (tr.status === 'done') {
      const timer = loadSubtaskTimers(sessionId, null, now)[id];
      // Taken before sending: a hook killed mid-request never measures the same step twice.
      if (!timer || !takeTimer(sessionId, id)) continue;
      if (measuredDuringRun(timer, tr.effort)) {
        debug(`subtask ${id} was measured since its timer started; no effort sent`);
        continue;
      }
      finished.push({ subtaskId: id, startedAt: timer.startedAt });
    }
  }
  if (finished.length > 0 && !state.agentId) {
    debug('no session agentId: subtask effort not sent');
    return 0;
  }
  for (const f of finished) {
    const usage = await transcriptUsage(transcriptPath, f.startedAt, new Date(now).toISOString());
    const effort = effortOf(f.startedAt, usage, now);
    if (!effort) continue;
    try {
      await sendOrQueue(`/api/subtasks/${encodeURIComponent(f.subtaskId)}`, {
        method: 'PATCH',
        body: { effort },
        agentId: state.agentId,
        sessionId,
      });
    } catch (err) {
      debug(`subtask effort not sent: ${err && err.message ? err.message : String(err)}`);
    }
  }
  return finished.length;
}

/**
 * SessionEnd: closes every running subtask timer of the session as if its step were done now, so the time and tokens
 * of a step that was never marked done are not lost (same effort PATCH as trackSubtaskTransitions). Returns the
 * number of timers flushed.
 */
export async function flushSubtaskTimers(sessionId, transcriptPath, { now = Date.now() } = {}) {
  const ids = Object.keys(loadSubtaskTimers(sessionId, null, now));
  return trackSubtaskTransitions(
    sessionId,
    ids.map((subtaskId) => ({ subtaskId, status: 'done' })),
    transcriptPath,
    { now },
  );
}

export function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

/**
 * Runs a hook body; any failure is swallowed (optionally logged with AWM_DEBUG=1) and the process exits 0.
 * A second copy of the same invocation (plugin + `awm init` hooks) is skipped by `acquireOnce`. When the body
 * reached the server (any HTTP response) and no replay ran yet, the outbox is replayed afterwards, except for
 * PreToolUse: the tool call waits for that hook, and a replay must not push its output (the gate) past the timeout.
 */
export async function main(fn) {
  try {
    const input = await readStdin();
    setCurrentSession(input.session_id);
    if (acquireOnce(input)) {
      await fn(input);
      if (input.agent_id) {
        let mapping = loadSubagent(input.session_id, input.agent_id);
        if (mapping && mapping.straySubtaskId) mapping = await removeStraySubtask(input, mapping);
        if (mapping && mapping.needsStep) await restoreStepSubtask(input, mapping);
      }
      const afterRun = serverResponded && !outboxReplayedThisRun() && input.hook_event_name !== 'PreToolUse';
      if (afterRun && outboxHasEntries()) await replayOutbox();
    } else debug('duplicate hook invocation skipped');
  } catch (err) {
    debug(err && err.message ? err.message : String(err));
  }
  process.exitCode = 0;
}
