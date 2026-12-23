// The merge + deploy lock of /awm:awm-orchestrate (pure parts of plugin/scripts/awm-lock.mjs). One protocol only:
// `flock` on a lock file that is never removed. The file existing means nothing (flock creates it, an empty file
// stays behind after every release), so never test for it, never delete it and never use a noclobber / mkdir scheme.
// awm-lock.mjs runs a detached holder `flock -w <wait> <lock> sh -c <HOLDER_SCRIPT>`, so the lock spans several tool
// calls: git runs as plain Bash calls in the worktree (the worktree guard refuses git inside `flock ... bash -c`) and
// MCP calls (post_message) fit inside the lock. A plain `flock <lock> <cmd>` user waits on the same lock.
// flock is not FIFO, so awm-lock.mjs orders its own waiters with a queue of ticket files in `<lock>.queue/` (one per
// waiting acquire, named `<ms>-<token>`, so name order = arrival order): only the first live ticket starts its flock
// holder. The queue is an ordering layer only; flock stays the one mutual exclusion, so plain flock users and older
// awm-lock.mjs versions still exclude and wait on the new one (they are just not ordered). A ticket never blocks for
// long: a dead or silent waiter's ticket is skipped and pruned, a parked one (exit 3) expires after its park time.
// Importing this module has no side effects.
// Lease mode (awm-lock.mjs with an agent): the same lock as a server project lease (CONTRACT "Project leases"); the
// helpers at the end of this file are the pure parts of it (token format, ttl clamp, holder / queue wording).

/** Holder lifetime when nobody releases it (a crashed orchestrator must not block the others forever). */
export const DEFAULT_TTL_SEC = 1800;
export const MAX_TTL_SEC = 7200;
/** How long `acquire` waits for the lock: below the 600 s limit of one Bash tool call. */
export const DEFAULT_WAIT_SEC = 540;
/** A longer --wait is for a background Bash call: a queue behind hours-long runs. */
export const MAX_WAIT_SEC = 86400;

/** A waiting acquire refreshes its ticket's mtime every few seconds; one silent for this long is dead. */
export const QUEUE_STALE_SEC = 20;
/** How long a ticket keeps its place after `acquire` gave up (exit 3) or was interrupted: the re-run adopts it. */
export const DEFAULT_PARK_SEC = 120;
export const MAX_PARK_SEC = 900;

/** Owner file (written by the holder while it holds the lock), the release file of one acquisition, the queue dir. */
export function lockPaths(lock, token = '') {
  return { owner: `${lock}.owner`, release: `${lock}.release.${token}`, queue: `${lock}.queue` };
}

/** Ticket file names: `<ms since epoch, 14 digits>-<hex token>`; anything else in the queue dir is ignored. */
export const TICKET_RE = /^\d{14}-[0-9a-f]+$/;

export function ticketName(ms, token) {
  return `${String(Math.max(0, Math.floor(ms))).padStart(14, '0')}-${token}`;
}

/** Ticket file text: `key=value` lines (pid of the waiting acquire, owner label, queued since, park seconds, parked flag). */
export function formatTicket({ pid, owner = '', since, park = DEFAULT_PARK_SEC, parked = false }) {
  return `pid=${pid}\nowner=${cleanOwner(owner)}\nsince=${since}\npark=${park}\nparked=${parked ? 1 : 0}\n`;
}

/** Parses a ticket file; null for empty / unreadable text. */
export function parseTicket(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const out = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  const park = Number.parseInt(out.park, 10);
  return {
    pid: Number.parseInt(out.pid, 10) || null,
    owner: out.owner ?? '',
    since: out.since || null,
    park: Number.isInteger(park) && park >= 0 ? Math.min(park, MAX_PARK_SEC) : DEFAULT_PARK_SEC,
    parked: out.parked === '1',
  };
}

/**
 * State of one ticket: 'parked' (acquire gave up or was interrupted; keeps its place for `park` seconds after its
 * mtime), 'waiting' (its acquire is alive and refreshed the mtime within QUEUE_STALE_SEC) or 'dead' (anything else,
 * including an unreadable ticket: skipped and pruned, never blocks the lock).
 */
export function ticketState(ticket, { now, mtimeMs, alive }) {
  if (!ticket) return 'dead';
  if (ticket.parked) return now - mtimeMs < ticket.park * 1000 ? 'parked' : 'dead';
  if (!ticket.pid || !alive(ticket.pid)) return 'dead';
  return now - mtimeMs < QUEUE_STALE_SEC * 1000 ? 'waiting' : 'dead';
}

/**
 * Whether the ticket `name` may start its flock holder now. `entries` = the queue's live tickets [{name, state}].
 * A waiting ticket ahead always holds the turn; a parked one ahead holds it only while the lock is busy (`lockFree`
 * false), so an abandoned park never leaves a free lock idle and a parked waiter that comes back keeps its place.
 */
export function mayTry(entries, name, lockFree) {
  for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (e.name >= name) return true;
    if (e.state === 'waiting') return false;
    if (e.state === 'parked' && !lockFree) return false;
  }
  return true;
}

/** Whether any live ticket ahead of `name` is only parked (then mayTry needs to know if the lock is free). */
export function onlyParkedAhead(entries, name) {
  const ahead = entries.filter((e) => e.name < name);
  return ahead.length > 0 && ahead.every((e) => e.state === 'parked');
}

/**
 * The holder's shell script, run by `flock` once it holds the lock. Arguments: $1 owner file, $2 release file,
 * $3 token, $4 ttl seconds, $5 owner label, $6 pid of the waiting `acquire` (optional). When that `acquire` is gone by
 * the time the lock is granted (killed while queued), it exits at once, so nobody holds the lock without a releaser.
 * Else it writes the owner file (atomically: tmp + mv), waits until the release file exists or the ttl runs out, then
 * removes both files (never the lock file) and exits, which frees the lock.
 */
export const HOLDER_SCRIPT = [
  'if [ -n "$6" ] && ! kill -0 "$6" 2>/dev/null; then exit 0; fi',
  'tmp="$1.tmp.$$"',
  `printf 'token=%s\\npid=%s\\nowner=%s\\nsince=%s\\nttl=%s\\n' "$3" "$$" "$5" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$4" > "$tmp" && mv -f "$tmp" "$1"`,
  'i=0',
  'while [ ! -e "$2" ] && [ "$i" -lt "$4" ]; do sleep 1; i=$((i+1)); done',
  'rm -f "$1" "$2"',
].join('\n');

/** One line, no control characters, at most 200 chars: safe in the owner file. */
export function cleanOwner(text) {
  const s = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.slice(0, 200);
}

/** argv for `flock` (after the command name) that starts the holder of one acquisition. */
export function holderArgs({
  lock,
  token,
  waitSec = DEFAULT_WAIT_SEC,
  ttlSec = DEFAULT_TTL_SEC,
  owner = '',
  waiterPid = '',
}) {
  const { owner: ownerFile, release } = lockPaths(lock, token);
  return [
    '-w',
    String(waitSec),
    lock,
    'sh',
    '-c',
    HOLDER_SCRIPT,
    'awm-lock',
    ownerFile,
    release,
    token,
    String(ttlSec),
    cleanOwner(owner),
    String(waiterPid ?? ''),
  ];
}

/** Parses the owner file (`key=value` lines) into {token, pid, owner, since, ttl}; null for empty / unreadable text. */
export function parseOwner(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const out = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  if (!out.token) return null;
  return {
    token: out.token,
    pid: Number.parseInt(out.pid, 10) || null,
    owner: out.owner ?? '',
    since: out.since ?? null,
    ttl: Number.parseInt(out.ttl, 10) || null,
  };
}

/** `1. owner=<label> waiting since=<iso>; 2. ...` for status / messages; 'empty' without live tickets. */
export function describeQueue(queue) {
  if (!queue || !queue.length) return 'empty';
  return queue
    .map((e) => `${e.position}. ${e.owner ? `owner=${e.owner} ` : ''}${e.state}${e.since ? ` since=${e.since}` : ''}`)
    .join('; ');
}

/** `owner=<label> pid=<n> since=<iso>` for messages. */
export function describeOwner(o) {
  if (!o) return 'a plain flock user (no owner file)';
  return [
    o.owner ? `owner=${o.owner}` : null,
    o.pid ? `pid=${o.pid}` : null,
    o.since ? `since=${o.since}` : null,
    `token=${o.token}`,
  ]
    .filter(Boolean)
    .join(' ');
}

/** `45s` / `3m05s` / `2h07m` since the ISO time `since`; '' when it is not a time. */
export function formatAge(since, now = Date.now()) {
  const t = Date.parse(since);
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.floor((now - t) / 1000));
  const two = (n) => String(n).padStart(2, '0');
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${two(s % 60)}s`;
  return `${Math.floor(s / 3600)}h${two(Math.floor((s % 3600) / 60))}m`;
}

// --- Lease mode (server project leases) ---

/** Lease name rule of the server (`LEASE_NAME_RE` in shared); the default lease is the merge + deploy one. */
export const LEASE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const DEFAULT_LEASE_NAME = 'merge-deploy';
export const LEASE_TTL_MIN_SEC = 10;
export const LEASE_TTL_MAX_SEC = 7200;
/** One acquire long-poll lasts at most this long on the server. */
export const LEASE_POLL_MAX_SEC = 120;
/** A queued waiter that does not call acquire again within this long loses its place (server waiter TTL). */
export const LEASE_WAITER_TTL_SEC = 180;

/** Clamps a ttl to the server range 10..7200 (non-numbers give the default 1800). */
export function clampLeaseTtl(sec) {
  const n = Math.trunc(Number(sec));
  if (!Number.isFinite(n)) return DEFAULT_TTL_SEC;
  return Math.min(LEASE_TTL_MAX_SEC, Math.max(LEASE_TTL_MIN_SEC, n));
}

/** `lease:<projectId>:<plainAgentId>:<name>` (ids are nanoid, names have no colon). */
export function formatLeaseToken({ projectId, agentId, name }) {
  return `lease:${projectId}:${agentId}:${name}`;
}

/** {projectId, agentId, name} of a lease token, or null for anything else (a file-lock token is hex). */
export function parseLeaseToken(token) {
  const m = /^lease:([^:\s]+):([^:\s]+):([a-z0-9][a-z0-9._-]{0,63})$/.exec(String(token || ''));
  return m ? { projectId: m[1], agentId: m[2], name: m[3] } : null;
}

const refName = (e) => (e.agent && e.agent.name) || e.agentId;

/** `agent=<name> task=<key> note=<text> since=<iso> expires=<iso>` for a LeaseHolder; 'nobody' for null. */
export function describeLeaseHolder(holder) {
  if (!holder) return 'nobody';
  return [
    `agent=${refName(holder)}`,
    holder.taskKey ? `task=${holder.taskKey}` : null,
    holder.note ? `note=${holder.note}` : null,
    `since=${holder.acquiredAt}`,
    `expires=${holder.expiresAt}`,
  ]
    .filter(Boolean)
    .join(' ');
}

/** `1. <agent> [task] since=<iso>; 2. ...` for the waiters of a LeaseState; 'empty' without any. */
export function describeLeaseQueue(queue) {
  if (!queue || !queue.length) return 'empty';
  return queue
    .map((w) => `${w.position}. ${refName(w)}${w.taskKey ? ` task=${w.taskKey}` : ''} since=${w.enqueuedAt}`)
    .join('; ');
}

/** The message of an acquire that ran out of --wait, naming the holder and the queue position. */
export function describeLeaseBusy(state, position, waitSec) {
  const place = position ? `queue position ${position} of ${(state.queue || []).length}` : 'not queued';
  return `not acquired within ${waitSec}s: lease ${state.name} held by ${describeLeaseHolder(state.holder)}; ${place}; run acquire again within ${LEASE_WAITER_TTL_SEC}s to keep your place`;
}

/**
 * How long the `hold` renewer waits after its `failures`-th failed call in a row: 5 s doubling up to 60 s, or the
 * server's Retry-After (seconds or an HTTP date) when longer. Never more than half of the lease time left (`leftMs`),
 * so one long header cannot lose the lease; once it ran out, at most 60 s.
 */
export function renewRetryMs({ failures, retryAfter = null, leftMs, now = Date.now() }) {
  const backoff = Math.min(60000, 5000 * 2 ** (failures - 1));
  const sec = Number(retryAfter);
  const asked = retryAfter === null ? 0 : Number.isFinite(sec) ? sec * 1000 : Date.parse(retryAfter) - now || 0;
  return Math.min(Math.max(backoff, asked), leftMs > 0 ? Math.max(1000, leftMs / 2) : 60000);
}
