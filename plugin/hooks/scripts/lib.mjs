// Shared helpers for the AWM Claude Code hooks.
// Plain Node >= 20 ESM, zero dependencies. Hooks must never break the user's session:
// every entry point goes through `main()`, which swallows errors and exits 0.

import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const OPEN_STATUSES = ['todo', 'in_progress', 'blocked'];
export const DEFAULT_AGENT_NAME = 'claude-code';

/**
 * AWM agent protocol version this plugin implements. Must equal AWM_PROTOCOL_VERSION in @awm/shared
 * (enforced by the server's protocol.test.ts; the plugin is zero-dependency so it cannot import it).
 * Bump together with the plugin's minor version.
 */
export const PROTOCOL_VERSION = 14;
/** Script path in protocolLines' default (machine-independent; the protocol fingerprint is taken with it). */
export const DOC_SCRIPT_TEMPLATE = '${CLAUDE_PLUGIN_ROOT}/scripts/awm-doc.mjs';
/** Absolute path of this plugin's awm-doc.mjs with `/` separators (works in bash and PowerShell); shown at session start. */
export const DOC_SCRIPT_PATH = fileURLToPath(new URL('../../scripts/awm-doc.mjs', import.meta.url)).replace(/\\/g, '/');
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

/** Value of a `--<name>=<value>` argument of this hook process (`awm init --hooks` passes some), or ''. */
export function argValue(name, argv = process.argv) {
  const prefix = `--${name}=`;
  const arg = argv.slice(2).find((a) => typeof a === 'string' && a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : '';
}

/**
 * AWM server origin, without a trailing slash or /mcp suffix: `--awm-url=<url>` argument (written by
 * `awm init --hooks --url ...`) > env AWM_URL > http://localhost:4000.
 */
export function baseUrl() {
  const raw = (argValue('awm-url') || process.env.AWM_URL || 'http://localhost:4000').trim();
  return raw.replace(/\/+$/, '').replace(/\/mcp$/, '');
}

const awmHome = () => process.env.AWM_HOME || join(homedir(), '.awm');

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
    if (!res.ok) {
      const detail = await errorText(res);
      throw new ApiError(res.status, `${opts.method || 'GET'} ${path} -> HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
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
 * event + the payload fields that tell invocations apart (tool_use_id, source, trigger, stop_hook_active).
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
  let names;
  try {
    names = readdirSync(lockDir());
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.lock')) continue;
    const file = join(lockDir(), name);
    try {
      if (now - statSync(file).mtimeMs > LOCK_MAX_AGE_MS) unlinkSync(file);
    } catch {
      // ignore
    }
  }
}

export function statePath(sessionId) {
  const safe = String(sessionId || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_') || 'unknown';
  return join(stateDir(), `${safe}.json`);
}

/**
 * Per-session state. Fields: agentId, projectId, projectName, taskId, taskTitle,
 * lastRemindedAt, tipShown, waitWarnedTaskId, inboxNotifiedId (id of the newest unread message the Stop hook
 * already nudged about), handoffRemindedTaskId (task the Stop hook already asked for a handoff),
 * lastCommitRemindedAt (PreToolUse commit reminder), versionBaseline ({pluginVersion, serverVersion,
 * serverProtocol} at the first session start), versionCheckDue (a task was finished: the Stop hook checks
 * versions), versionNotifiedKey (version drift the Stop hook already reported), updatedAt. Missing/corrupt
 * file -> {}.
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

/** Agent protocol reminder injected at session start; `name` is this session's agent name (see agentName), `docScript` the awm-doc.mjs path to show. */
export function protocolLines(name, docScript = DOC_SCRIPT_TEMPLATE) {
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
    '12. Descriptions, notes (task, subtask, add_note), summary changed/remaining and release_task notes are Markdown (GFM, rendered on the board): short paragraphs, "-" lists for enumerations (not inline "(1) ... (2) ..."), backticks for paths/commands/ids/SHAs, fenced code blocks for multi-line code/output; titles stay plain text.',
    `13. Long Markdown (over ~2000 chars, or an existing .md file: spec, plan, report) never goes into tool args: attach it to the task as a document (attach_document, inline up to 20000 chars; for a file: node "${docScript}" --agent <agentId> --task <taskId> [--subtask <id>] --file <path.md>) and mention it in a short add_note; add_note = one short progress entry per call.`,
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

/**
 * Server meta from a settled `GET /api/meta`: `{serverVersion, protocolVersion}`, `{serverVersion: '',
 * protocolVersion: 0}` for a pre-versioning server (404), or null when unknown (network error, odd payload).
 */
export function metaFromSettled(settled) {
  if (settled.status === 'fulfilled') {
    const v = settled.value;
    if (!v || !Number.isInteger(v.protocolVersion)) return null;
    return { serverVersion: typeof v.serverVersion === 'string' ? v.serverVersion : '', protocolVersion: v.protocolVersion };
  }
  return settled.reason instanceof ApiError && settled.reason.status === 404 ? { serverVersion: '', protocolVersion: 0 } : null;
}

/** Root of the running plugin: $CLAUDE_PLUGIN_ROOT, else two levels above this script (hooks/scripts -> plugin). */
export function pluginRoot() {
  return process.env.CLAUDE_PLUGIN_ROOT || fileURLToPath(new URL('../..', import.meta.url));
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
  const parse = (v) => (/^(\d+(?:\.\d+)*)(?:[-+].*)?$/.exec(String(v ?? '').trim().replace(/^v/, '')) || [])[1] || '';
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
export function versionChanges({ running = '', installed = '', meta = null, baseline = null, pluginProtocol = PROTOCOL_VERSION } = {}) {
  const out = [];
  if (running && installed && compareVersions(installed, running) > 0) {
    out.push(`plugin ${installed} is installed but this session runs ${running}`);
  }
  if (meta) {
    if (meta.protocolVersion !== pluginProtocol) {
      out.push(`server speaks protocol ${meta.protocolVersion}, plugin ${pluginProtocol}`);
    } else if (baseline && Number.isInteger(baseline.serverProtocol) && baseline.serverProtocol !== meta.protocolVersion) {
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
  return String(cwd).split(/[\\/]+/).filter(Boolean).pop() || '';
}

/** Normalizes a path for comparison (slashes, trailing separator, case on Windows-like paths). */
export function normalizePath(p) {
  if (!p) return '';
  let s = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[A-Za-z]:/.test(s) || process.platform === 'win32') s = s.toLowerCase();
  return s;
}

/**
 * True when a shell command runs `git commit` (also `git -C <dir> commit`, `git -c k=v commit`, after `&&`,
 * `;` or `cd x &&`); not `git commit-tree` or `git log --grep commit`.
 */
export const GIT_COMMIT_RE = /(?:^|[\s;&|({`])git(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--?[A-Za-z][\w-]*(?:=\S+)?))*\s+commit(?![\w-])/;

export function isGitCommit(command) {
  return typeof command === 'string' && GIT_COMMIT_RE.test(command);
}

/** Task id from an `[awm:<taskId>]` marker in a commit message, or ''. */
export function commitMarker(message) {
  const m = /\[awm:([A-Za-z0-9_-]{4,32})\]/.exec(String(message ?? ''));
  return m ? m[1] : '';
}

/** SHA from git's commit summary line `[branch (root-commit) abc1234] message`, or ''. */
export function commitShaFrom(text) {
  const m = /^\[(?:[^\]\n]*\s)?([0-9a-f]{7,40})\]/m.exec(String(text ?? ''));
  return m ? m[1] : '';
}

export function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

/**
 * Runs a hook body; any failure is swallowed (optionally logged with AWM_DEBUG=1) and the process exits 0.
 * A second copy of the same invocation (plugin + `awm init` hooks) is skipped by `acquireOnce`.
 */
export async function main(fn) {
  try {
    const input = await readStdin();
    if (acquireOnce(input)) await fn(input);
    else debug('duplicate hook invocation skipped');
  } catch (err) {
    debug(err && err.message ? err.message : String(err));
  }
  process.exitCode = 0;
}
