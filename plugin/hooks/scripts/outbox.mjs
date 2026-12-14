// Hook outbox: board writes that failed because the server was unreachable, queued in $AWM_HOME/outbox.jsonl and
// replayed in order later with their original timestamp (CONTRACT "Original timestamp (hook outbox)").
// Plain Node >= 20 ESM, zero dependencies; lib.mjs re-exports everything here.
//
// Only a holder of $AWM_HOME/outbox.lock writes outbox.jsonl. A writer that cannot get the lock (busy past its
// wait, fail-open) puts its entry into its own `outbox.pending.<time>-<pid>-<rand>.jsonl` file instead; the next
// lock holder moves those into the outbox (absorbPending). So no write ever races a rewrite of the outbox.

import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { API_TIMEOUT_MS, ApiError, agentHeaders, api, awmHome, baseUrl, debug } from './lib.mjs';

// `outboxReplayed`: replayOutbox() already ran in this hook run (main() replays at most once per run).
let outboxReplayed = false;

/** True once replayOutbox() ran in this process. */
export const outboxReplayedThisRun = () => outboxReplayed;

const OUTBOX_ENTRY_MAX_BYTES = 64 * 1024;
const OUTBOX_MAX_LINES = 500;
const OUTBOX_FAILED_MAX_LINES = 1000;
const OUTBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const OUTBOX_LOCK_STALE_MS = 30_000;
const OUTBOX_LOCK_RETRY_MS = 25;

/** The only writes the outbox queues (CONTRACT "Original timestamp (hook outbox)"); anything else is never queued. */
const QUEUEABLE = [
  ['POST', /^\/api\/tasks\/[^/?#]+\/links$/],
  ['POST', /^\/api\/tasks\/[^/?#]+\/notes$/],
  ['PUT', /^\/api\/tasks\/[^/?#]+\/subtasks\/sync$/],
  ['PATCH', /^\/api\/subtasks\/[^/?#]+$/],
];
const isQueueable = (method, path) =>
  typeof path === 'string' && QUEUEABLE.some(([m, re]) => m === method && re.test(path));

/** Queued writes, one JSON entry per line: $AWM_HOME/outbox.jsonl. */
export function outboxPath() {
  return join(awmHome(), 'outbox.jsonl');
}

/** Dead letters (expired, overflowed or rejected entries): $AWM_HOME/outbox.failed.jsonl. */
export function outboxFailedPath() {
  return join(awmHome(), 'outbox.failed.jsonl');
}

const outboxLockPath = () => join(awmHome(), 'outbox.lock');

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** True when `file` exists and is older than OUTBOX_LOCK_STALE_MS (false when it vanished meanwhile). */
function isStaleLock(file) {
  try {
    return Date.now() - statSync(file).mtimeMs > OUTBOX_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * Runs `fn(held)` holding $AWM_HOME/outbox.lock (created with `wx`, retried every 25 ms; a lock older than 30 s is
 * taken over once). Not acquired within `waitMs`, or any fs error: runs `fn(false)` anyway (fail-open; a caller
 * that must not run unlocked checks `held`). Releases its own lock when `fn` returns, or when the promise it
 * returns settles. Returns what `fn` returns.
 */
export function withOutboxLock(fn, { waitMs = 250 } = {}) {
  const file = outboxLockPath();
  const deadline = Date.now() + waitMs;
  let held = false;
  let tookOver = false;
  try {
    mkdirSync(awmHome(), { recursive: true });
    for (;;) {
      try {
        closeSync(openSync(file, 'wx'));
        held = true;
        break;
      } catch (err) {
        if (!err || err.code !== 'EEXIST') throw err;
      }
      if (!tookOver && isStaleLock(file)) {
        tookOver = true;
        try {
          unlinkSync(file);
        } catch {
          // ENOENT: another process removed it first; retry the acquire anyway
        }
        continue;
      }
      if (Date.now() >= deadline) break;
      sleepSync(OUTBOX_LOCK_RETRY_MS);
    }
  } catch (err) {
    debug(`outbox lock: ${err && err.message ? err.message : String(err)}`);
  }
  if (!held) debug('outbox lock not acquired');
  const locked = held;
  const release = () => {
    if (!held) return;
    held = false;
    try {
      unlinkSync(file);
    } catch {
      // already gone
    }
  };
  let result;
  try {
    result = fn(locked);
  } catch (err) {
    release();
    throw err;
  }
  if (result && typeof result.then === 'function') return result.finally(release);
  release();
  return result;
}

const readText = (file) => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

const splitLines = (text) => text.split(/\r?\n/).filter((l) => l.trim());

/** Replaces `file` with `lines` (tmp + rename). */
function writeLines(file, lines) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, lines.map((l) => `${l}\n`).join(''));
  renameSync(tmp, file);
}

/** Appends dead letters (objects) to the failed file, keeping its newest OUTBOX_FAILED_MAX_LINES lines. */
function appendFailed(records) {
  if (records.length === 0) return;
  const file = outboxFailedPath();
  const lines = [...splitLines(readText(file)), ...records.map((r) => JSON.stringify(r))];
  writeLines(file, lines.slice(-OUTBOX_FAILED_MAX_LINES));
}

/**
 * SessionStart line for dead letters written since the last one shown (`outbox.failed.seen` holds the newest
 * `failedAt` shown); '' when there are none. Marks them shown. Never throws.
 */
export function failedWritesLine() {
  try {
    const seenFile = join(awmHome(), 'outbox.failed.seen');
    const seen = readText(seenFile).trim();
    const times = splitLines(readText(outboxFailedPath()))
      .map((l) => {
        try {
          return JSON.parse(l).failedAt;
        } catch {
          return null;
        }
      })
      .filter((t) => typeof t === 'string' && t > seen)
      .sort();
    if (times.length === 0) return '';
    writeFileSync(seenFile, times[times.length - 1]);
    return `AWM: ${times.length} board write(s) of earlier sessions were dropped (expired or rejected): see ${outboxFailedPath()}`;
  } catch {
    return '';
  }
}

const failedRecord = (entry, reason, extra = {}) => ({
  ...entry,
  failedAt: new Date().toISOString(),
  reason,
  ...extra,
});

const PENDING_PREFIX = 'outbox.pending.';
const PENDING_SUFFIX = '.jsonl';

/** Names of the pending files (writes queued without the lock), oldest first; [] on any fs error. */
function pendingNames() {
  try {
    return readdirSync(awmHome())
      .filter((n) => n.startsWith(PENDING_PREFIX) && n.endsWith(PENDING_SUFFIX))
      .sort();
  } catch {
    return [];
  }
}

/** The lines of every pending file, oldest file first. */
const pendingLines = () => pendingNames().flatMap((n) => splitLines(readText(join(awmHome(), n))));

/**
 * Queues `line` without the lock: its own pending file, written to a tmp name and renamed, so a reader never sees
 * half of it. The name sorts by time (13-digit ms), then pid and a random part.
 */
function writePending(line) {
  const name = `${PENDING_PREFIX}${String(Date.now()).padStart(13, '0')}-${process.pid}-${randomBytes(4).toString('hex')}`;
  const tmp = join(awmHome(), `${name}.tmp`);
  mkdirSync(awmHome(), { recursive: true });
  writeFileSync(tmp, `${line}\n`);
  renameSync(tmp, join(awmHome(), `${name}${PENDING_SUFFIX}`));
}

/**
 * Under the lock only: appends the lines of the pending files to the outbox (oldest first; a line whose entry id is
 * already queued is skipped, so a crash between the append and the unlink never duplicates a write), then deletes
 * those files. Returns the outbox lines afterwards.
 */
function absorbPending() {
  const file = outboxPath();
  const lines = splitLines(readText(file));
  const names = pendingNames();
  if (names.length === 0) return lines;
  const keys = new Set(lines.map(lineKey));
  const added = [];
  for (const name of names) {
    for (const line of splitLines(readText(join(awmHome(), name)))) {
      const key = lineKey(line);
      if (keys.has(key)) continue;
      keys.add(key);
      added.push(line);
    }
  }
  if (added.length > 0) appendFileSync(file, added.map((l) => `${l}\n`).join(''));
  for (const name of names) {
    try {
      unlinkSync(join(awmHome(), name));
    } catch {
      // already gone
    }
  }
  return [...lines, ...added];
}

/** True when the outbox file is non-empty or a pending file exists. */
export function outboxHasEntries() {
  try {
    if (statSync(outboxPath()).size > 0) return true;
  } catch {
    // no outbox file
  }
  return pendingNames().length > 0;
}

/**
 * Appends one write to the outbox under the lock: `{v: 1, id, ts, url, method, path, body, agentId, sessionId}`;
 * `id` (16 hex), `ts` (now) and `url` (the server origin the write is meant for: `baseUrl()`) are filled in when
 * absent. Pending files are absorbed first; past 500 lines the oldest move to the failed file
 * (`reason: "overflow"`). Lock not acquired: the write goes to its own pending file (no trim, the outbox is not
 * touched). An entry over 64 KiB is not queued. Returns true when queued. Never throws.
 */
export function enqueue(entry) {
  try {
    const line = JSON.stringify({
      v: 1,
      id: entry.id || randomBytes(8).toString('hex'),
      ts: entry.ts || new Date().toISOString(),
      url: entry.url || baseUrl(),
      method: entry.method,
      path: entry.path,
      body: entry.body,
      agentId: entry.agentId ?? null,
      sessionId: entry.sessionId ?? null,
    });
    if (Buffer.byteLength(line, 'utf8') > OUTBOX_ENTRY_MAX_BYTES) {
      debug(`outbox: ${entry.method} ${entry.path} not queued (over ${OUTBOX_ENTRY_MAX_BYTES} bytes)`);
      return false;
    }
    return withOutboxLock((held) => {
      if (!held) {
        // No lock: never touch outbox.jsonl (a replay may be rewriting it); the next lock holder absorbs this.
        writePending(line);
        return true;
      }
      const file = outboxPath();
      const lines = [...absorbPending(), line];
      if (lines.length <= OUTBOX_MAX_LINES) {
        appendFileSync(file, `${line}\n`);
        return true;
      }
      const overflow = lines.slice(0, lines.length - OUTBOX_MAX_LINES);
      appendFailed(overflow.map((l) => failedRecord(parseLine(l) || { raw: l }, 'overflow')));
      writeLines(file, lines.slice(-OUTBOX_MAX_LINES));
      return true;
    });
  } catch (err) {
    debug(`outbox: enqueue failed: ${err && err.message ? err.message : String(err)}`);
    return false;
  }
}

/** A well-formed v1 outbox entry (a queueable write with a parseable `ts`) from one line, or null. */
function parseLine(line) {
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return null;
  }
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  if (!isQueueable(e.method, e.path)) return null;
  if (typeof e.ts !== 'string' || Number.isNaN(Date.parse(e.ts))) return null;
  return e;
}

/** Identity of an outbox line for the rewrite: `id:<id>` for an entry with an id, else the exact raw line. */
function lineKey(line) {
  const e = parseLine(line);
  return e && typeof e.id === 'string' && e.id ? `id:${e.id}` : `raw:${line}`;
}

/**
 * True when an entry was queued for another server than the current `baseUrl()` (`awm init --hooks --url` points
 * projects at different servers, and they all share one outbox). An entry without a `url` (written by an older
 * plugin) counts as the current server's.
 */
const isForeign = (entry) => typeof entry.url === 'string' && entry.url !== '' && entry.url !== baseUrl();

/**
 * True when a replay has something to do with these lines: an entry of the current server, a malformed line or an
 * expired entry (dead letters). Only fresh entries of other servers -> false: the replay needs neither the lock nor
 * a rewrite, so another server's queue never makes this server's writes wait "behind" it.
 */
const hasLocalWork = (lines) =>
  lines.some((line) => {
    const e = parseLine(line);
    return !e || !isForeign(e) || Date.now() - Date.parse(e.ts) > OUTBOX_MAX_AGE_MS;
  });

/** Network error, timeout, 5xx, 401, 403, 408 or 429: worth retrying later (the queue is kept). */
const isTransient = (err) =>
  !(err instanceof ApiError) || err.status >= 500 || [401, 403, 408, 429].includes(err.status);

/**
 * Sends the queued writes in order, only while holding the lock (not acquired -> 'partial', nothing sent; pending
 * files are absorbed into the outbox first), at most
 * `maxEntries` and within `budgetMs` (each request's timeout is the rest of the budget, at most 3 s). Each is sent
 * with its agent header and `x-awm-original-timestamp: <ts>`. Only entries of the current server are sent (`url`
 * equal to `baseUrl()`, or no `url`); another server's entries stay in place, in order, and neither block the
 * others nor count against `maxEntries` (only the 24 h expiry applies to them). Sent -> dropped; older than 24 h -> failed
 * (`expired`); a 4xx other than 401/403/408/429, or a malformed line -> failed (`rejected`, with status + message);
 * network error / timeout / 5xx / 401 / 403 / 408 / 429 -> stop. Dead letters are written first; then the outbox is
 * re-read and rewritten atomically without exactly the lines this run sent or dead-lettered (by entry id, else the
 * raw line), so lines appended meanwhile (by an older plugin without pending files) stay, in file order (no rewrite
 * when nothing was handled). Returns 'empty'
 * (nothing queued for this server: an empty outbox, or only fresh entries of other servers, checked before taking
 * the lock), 'drained' (all of this server's entries sent or failed), 'partial' (a limit was hit, or the lock was not
 * acquired) or 'offline' (stopped by the server).
 */
export async function replayOutbox({ maxEntries = 25, budgetMs = 2500, clock = Date.now } = {}) {
  outboxReplayed = true;
  try {
    if (!hasLocalWork([...splitLines(readText(outboxPath())), ...pendingLines()])) return 'empty';
    return await withOutboxLock(async (held) => {
      const file = outboxPath();
      if (!held) return outboxHasEntries() ? 'partial' : 'empty';
      const lines = absorbPending();
      if (lines.length === 0) return 'empty';
      const started = clock(); // `clock` only measures the budget (injectable for tests); entry ages use the real time
      const failed = [];
      const done = new Map(); // lineKey -> number of such lines this run sent or dead-lettered
      const markDone = (line) => {
        const key = lineKey(line);
        done.set(key, (done.get(key) || 0) + 1);
      };
      let outcome = 'drained';
      let attempted = 0;
      for (let i = 0; i < lines.length; i++) {
        const entry = parseLine(lines[i]);
        if (!entry) {
          failed.push(failedRecord({ raw: lines[i] }, 'rejected', { error: 'malformed outbox line' }));
          markDone(lines[i]);
          continue;
        }
        if (Date.now() - Date.parse(entry.ts) > OUTBOX_MAX_AGE_MS) {
          failed.push(failedRecord(entry, 'expired'));
          markDone(lines[i]);
          continue;
        }
        if (isForeign(entry)) continue; // another server's write: kept in place for a hook that talks to it
        const left = budgetMs - (clock() - started);
        if (attempted >= maxEntries || left <= 0) {
          outcome = 'partial';
          break;
        }
        attempted++;
        try {
          await api(entry.path, {
            method: entry.method,
            body: entry.body,
            headers: { ...agentHeaders(entry.agentId), 'x-awm-original-timestamp': entry.ts },
            timeoutMs: Math.min(API_TIMEOUT_MS, left),
          });
        } catch (err) {
          if (isTransient(err)) {
            debug(`outbox: replay stopped: ${err && err.message ? err.message : String(err)}`);
            outcome = 'offline';
            break;
          }
          failed.push(failedRecord(entry, 'rejected', { status: err.status, error: err.message }));
        }
        markDone(lines[i]);
      }
      if (done.size === 0) return outcome; // nothing sent or dead-lettered: leave the file as it is
      // Dead letters first: a failure in between leaves a duplicate dead letter, never a lost one.
      appendFailed(failed);
      const rest = splitLines(readText(file)).filter((line) => {
        const key = lineKey(line);
        const n = done.get(key) || 0;
        if (n === 0) return true;
        done.set(key, n - 1);
        return false;
      });
      writeLines(file, rest);
      return outcome;
    });
  } catch (err) {
    debug(`outbox: replay failed: ${err && err.message ? err.message : String(err)}`);
    return 'offline';
  }
}

/**
 * A board write that may be queued: sends it like `api()` with the agent header, or queues it in the outbox when
 * the server is unreachable. Only the queueable writes (POST /api/tasks/:id/links, POST /api/tasks/:id/notes,
 * PUT /api/tasks/:id/subtasks/sync, PATCH /api/subtasks/:id) are queued; any other request behaves exactly like
 * `api()`. Queued writes go first: a non-empty outbox is replayed before, and when that replay does not finish
 * the new write is queued behind them. Network error / timeout / 5xx / 401 / 403 / 408 / 429 -> queued (`ts` =
 * now). Returns {status: 'sent', result} | {status: 'queued', reason}: reason 'behind' when the write only waits
 * behind earlier ones (the replay returned 'partial': lock busy or a limit hit, the server answers), else 'offline'
 * (server unreachable or refusing). Throws ApiError (other 4xx) like `api()`, and the original error when the write
 * cannot be queued (over 64 KiB, fs failure).
 */
export async function sendOrQueue(path, { method, body, agentId, sessionId } = {}) {
  const send = async () => ({
    status: 'sent',
    result: await api(path, { method, body, headers: agentHeaders(agentId) }),
  });
  if (!isQueueable(method, path)) return send();
  const entry = { method, path, body, agentId, sessionId };
  if (outboxHasEntries()) {
    const replay = await replayOutbox();
    if (replay !== 'drained' && replay !== 'empty') {
      if (enqueue(entry)) return { status: 'queued', reason: replay === 'partial' ? 'behind' : 'offline' };
      throw new Error(`outbox: could not queue ${method} ${path}`);
    }
  }
  try {
    return await send();
  } catch (err) {
    if (!isTransient(err)) throw err;
    if (enqueue(entry)) return { status: 'queued', reason: 'offline' };
    throw err;
  }
}
