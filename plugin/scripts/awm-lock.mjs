#!/usr/bin/env node
// The merge + deploy lock of /awm:awm-orchestrate, held across several tool calls. Two protocols, one CLI:
//  - lease mode (an agent is known: --agent or env AWM_AGENT_ID, and no --local): a server project lease
//    (CONTRACT "Project leases", default name `merge-deploy`), shared by every agent and machine on the board. acquire
//    long-polls the FIFO queue until it is this agent's turn; renew extends the ttl; release gives it up (the server
//    also does when the ttl passes or the agent goes stale). The token `lease:<projectId>:<agentId>:<name>` needs no
//    state file. An acquire that has to wait shows a park record (kind `lease`) until it ends. acquire starts no renewer (a renew is a heartbeat: it would keep a crashed orchestrator's lease).
//    hold --token <t> --pid <pid> binds the lease to a host process instead (a long run that outlives its agent):
//    it renews once, then leaves a detached renewer that renews every 60 s (env AWM_LOCK_HOLD_MS) with ttl 180 and
//    `processBound` (no agent heartbeat), releases the lease when the pid is gone and stops on 409 / 404. Other
//    failures are retried and logged to $AWM_HOME/lock-renewer.log.
//  - file mode (--local, no agent, or the board is unreachable / has no leases): `flock` on a lock file (default
//    /tmp/awm-merge-deploy.lock) that is never removed; plain `flock <lock> <cmd>` users share the same lock.
//      acquire  queue up (a ticket in <lock>.queue/), and when it is this ticket's turn start a detached holder
//               (`flock -w <wait> <lock> sh -c ...`) and wait until it holds the lock; prints the token
//      release  end the holder of --token (the lock file stays)
//      status   free / held, and by whom (the owner file the holder writes), plus the queue in order
//    flock is not FIFO, so waiting acquires queue up in arrival order and only the first live one competes for the flock
//    (plain flock users and older awm-lock.mjs versions still compete and exclude, unordered). Exit 3 parks the ticket:
//    it keeps its place for --park seconds (default 120) and a re-run with the same --owner adopts it.
// need: does this branch's merge need the lease at all (lib/need.mjs: only when it takes a reserved number)? Exit 0 =
// no, 10 = yes, 2 = cannot tell. `acquire --if-needed` asks first and, on a no, exits 0 without touching the queue.
// Fallback: only when the board never answered in this run: a network error or HTTP 5xx that lasts ~20 s (env
// AWM_LOCK_RETRY_MS) on the first calls, or a board without leases (404 on GET leases), makes acquire and status warn on
// stderr (error and elapsed time) and use the file lock. Once the board has answered, a later network error / 5xx (e.g.
// the proxy's 502 during a blue/green deploy) never yields a file lock, which would let two agents hold "the" lock:
// acquire keeps retrying every 2 s until --wait and then exits 3 (re-run it; the queue place is kept by re-POSTing),
// status exits 2. An unknown agent or a 400 / 403 is an error (exit 2). release / renew never fall back.
// Between acquire and release, run git as plain Bash calls in your worktree (the worktree guard refuses git inside
// `flock ... bash -c`), and MCP calls such as post_message. The holder exits by itself after --ttl seconds.
// Exit 0 = done (acquired / released / renewed / holding / status), 1 = bad usage or no `flock` binary (file mode), 2 = server
// error (need: cannot tell), 3 = not acquired within --wait (acquire) or not held by --token (release / renew / hold:
// released or expired), 10 = lease needed (need).
// Dependency-free Node >= 20 ESM.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ApiError, agentHeaders, api, awmHome, plainAgentId } from '../hooks/scripts/lib.mjs';
import { parseArgs, UsageError } from './lib/cli.mjs';
import {
  clampLeaseTtl,
  cleanOwner,
  DEFAULT_LEASE_NAME,
  DEFAULT_PARK_SEC,
  DEFAULT_TTL_SEC,
  DEFAULT_WAIT_SEC,
  describeLeaseBusy,
  describeLeaseHolder,
  describeLeaseQueue,
  describeOwner,
  describeQueue,
  formatAge,
  formatLeaseToken,
  formatTicket,
  holderArgs,
  LEASE_NAME_RE,
  LEASE_POLL_MAX_SEC,
  lockPaths,
  MAX_PARK_SEC,
  MAX_TTL_SEC,
  MAX_WAIT_SEC,
  mayTry,
  onlyParkedAhead,
  parseLeaseToken,
  parseOwner,
  parseTicket,
  renewRetryMs,
  TICKET_RE,
  ticketName,
  ticketState,
} from './lib/lock.mjs';
import { leaseNeed } from './lib/need.mjs';
import { DEFAULT_LOCK } from './lib/orchestrate.mjs';
import { findAgent, liveWait, park } from './lib/park.mjs';

const USAGE = [
  'usage: node awm-lock.mjs acquire [--agent <agentId>] [--name <lease>] [--task <id|key>] [--owner <label>] [--wait <sec>] [--ttl <sec>] [--local] [--if-needed] [--json]',
  '       node awm-lock.mjs need [--base <ref>] [--json]',
  '       node awm-lock.mjs renew --token <token> [--ttl <sec>] [--agent <agentId>] [--json]',
  '       node awm-lock.mjs hold --token <token> --pid <pid> [--agent <agentId>] [--json]',
  '       node awm-lock.mjs release --token <token> [--agent <agentId>] [--json]',
  '       node awm-lock.mjs status [--agent <agentId>] [--name <lease>] [--owner <label>] [--local] [--json]',
  '  lease mode: agent = --agent or env AWM_AGENT_ID, no --local (server lease --name, default merge-deploy).',
  '  --wait up to 86400 s (above ~590 s run it as a background call). hold: lease tokens only, releases when <pid> exits.',
  '  file mode otherwise: acquire also takes --lock <file> --park <sec>; release and status take --lock <file>.',
].join('\n');

class NotHeld extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function intArg(value, name, def, min, max) {
  if (value === undefined) return def;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`--${name} must be an integer ${min}..${max}`);
  return n;
}

function readOwner(lock) {
  try {
    return parseOwner(readFileSync(lockPaths(lock).owner, 'utf8'));
  } catch {
    return null;
  }
}

function requireFlock() {
  const r = spawnSync('flock', ['--version'], { stdio: 'ignore' });
  if (r.error || r.status !== 0) throw new UsageError('the `flock` command (util-linux) is required and was not found');
}

/** true when nobody holds the lock right now (a non-blocking flock succeeds). */
function isFree(lock) {
  return spawnSync('flock', ['-n', lock, 'true'], { stdio: 'ignore' }).status === 0;
}

/** true when process `pid` exists (EPERM: it exists but belongs to someone else). */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** The live tickets of the queue, in order: [{name, path, position, state, pid, owner, since, park}]. prune: unlink dead ones. */
function readQueue(lock, { prune = false } = {}) {
  const dir = lockPaths(lock).queue;
  let names;
  try {
    names = readdirSync(dir)
      .filter((n) => TICKET_RE.test(n))
      .sort();
  } catch {
    return [];
  }
  const now = Date.now();
  const live = [];
  for (const name of names) {
    const path = join(dir, name);
    let ticket = null;
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(path).mtimeMs;
      ticket = parseTicket(readFileSync(path, 'utf8'));
    } catch {
      continue; // removed meanwhile
    }
    const state = ticketState(ticket, { now, mtimeMs, alive: pidAlive });
    if (state === 'dead') {
      if (prune) rmSync(path, { force: true });
      continue;
    }
    live.push({ name, path, position: live.length + 1, state, ...ticket });
  }
  return live;
}

/** Writes a ticket atomically (tmp + rename); also refreshes its mtime (the heartbeat). */
function writeTicket(path, data) {
  const tmp = join(dirname(path), `.tmp-${basename(path)}-${process.pid}`);
  writeFileSync(tmp, formatTicket(data));
  renameSync(tmp, path);
}

/** Queues this acquire: adopts a parked ticket with the same owner label (keeps its place), else appends a new one. */
function enqueue(lock, { token, owner, park }) {
  const dir = lockPaths(lock).queue;
  mkdirSync(dir, { recursive: true });
  const label = cleanOwner(owner);
  const mine = label ? readQueue(lock, { prune: true }).find((e) => e.state === 'parked' && e.owner === label) : null;
  const since = mine ? mine.since || new Date().toISOString() : new Date().toISOString();
  const path = mine ? mine.path : join(dir, ticketName(Date.now(), token));
  const ticket = {
    path,
    name: basename(path),
    data: { pid: process.pid, owner: label, since, park, parked: false },
    adopted: Boolean(mine),
  };
  writeTicket(path, ticket.data);
  return ticket;
}

async function acquire(args) {
  const lock = args.lock;
  const waitSec = intArg(args.wait, 'wait', DEFAULT_WAIT_SEC, 0, MAX_WAIT_SEC);
  const ttlSec = intArg(args.ttl, 'ttl', DEFAULT_TTL_SEC, 1, MAX_TTL_SEC);
  const parkSec = intArg(args.park, 'park', DEFAULT_PARK_SEC, 0, MAX_PARK_SEC);
  const owner = args.owner || basename(process.cwd());
  const token = randomBytes(6).toString('hex');
  const start = Date.now();
  const ticket = enqueue(lock, { token, owner, park: parkSec });
  let child = null;
  let exited = null;
  let held = false;
  let lastBeat = Date.now();
  const killHolder = () => {
    if (child && !held) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {}
    }
  };
  // Gave up or interrupted while queued: keep the place for --park seconds (a re-run with the same owner adopts it).
  const park = () => {
    try {
      if (parkSec > 0) writeTicket(ticket.path, { ...ticket.data, parked: true });
      else rmSync(ticket.path, { force: true });
    } catch {}
  };
  const leave = () => rmSync(ticket.path, { force: true });
  // Interrupted while still queued: drop the queued holder, or it would take the lock later with nobody to release it.
  const abort = () => {
    if (!held) {
      killHolder();
      park();
    }
    process.exit(130);
  };
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    for (;;) {
      const o = readOwner(lock);
      if (child && o && o.token === token) {
        held = true;
        child.unref();
        leave();
        return {
          held: true,
          mode: 'file',
          lock,
          token,
          pid: o.pid,
          owner: o.owner,
          since: o.since,
          ttl: ttlSec,
          release: `node "${process.argv[1]}" release --token ${token} --lock "${lock}"`,
        };
      }
      const now = Date.now();
      if (!child) {
        const queue = readQueue(lock, { prune: true });
        const free = onlyParkedAhead(queue, ticket.name) ? isFree(lock) : false;
        if (mayTry(queue, ticket.name, free)) {
          const left = Math.max(0, Math.ceil((start + waitSec * 1000 - now) / 1000));
          child = spawn('flock', holderArgs({ lock, token, waitSec: left, ttlSec, owner, waiterPid: process.pid }), {
            detached: true,
            stdio: 'ignore',
          });
          child.on('exit', (code) => (exited = code ?? 1));
          child.on('error', () => (exited = 1));
        } else if (now >= start + waitSec * 1000) {
          throw new NotHeld(notAcquired(lock, waitSec, ticket.name, parkSec));
        }
      } else if (exited !== null || now > start + (waitSec + 5) * 1000) {
        killHolder();
        throw new NotHeld(notAcquired(lock, waitSec, ticket.name, parkSec));
      }
      if (now - lastBeat >= 2000) {
        lastBeat = now;
        try {
          const t = new Date();
          utimesSync(ticket.path, t, t);
        } catch {
          writeTicket(ticket.path, ticket.data); // pruned meanwhile (e.g. the machine slept): put it back in its place
        }
      }
      await sleep(200);
    }
  } catch (err) {
    if (err instanceof NotHeld) park();
    else leave();
    throw err;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

function notAcquired(lock, waitSec, name, parkSec) {
  const queue = readQueue(lock);
  const me = queue.find((e) => e.name === name);
  const place = me ? `queue position ${me.position} of ${queue.length}` : 'not queued';
  const kept =
    parkSec > 0 ? `kept for ${parkSec}s: run acquire again with the same --owner to keep it` : 'run acquire again';
  return `not acquired within ${waitSec}s: held by ${describeOwner(readOwner(lock))}; ${place}, ${kept}`;
}

async function release(args) {
  const lock = args.lock;
  if (!args.token) throw new UsageError('release needs --token');
  const o = readOwner(lock);
  if (!o || o.token !== args.token)
    throw new NotHeld(
      `not held by token ${args.token} (already released, or the ttl ran out); now: ${isFree(lock) ? 'free' : `held by ${describeOwner(o)}`}`,
    );
  writeFileSync(lockPaths(lock, args.token).release, `${new Date().toISOString()}\n`);
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const now = readOwner(lock);
    if (!now || now.token !== args.token) return { released: true, mode: 'file', lock, token: args.token };
    await sleep(200);
  }
  throw new Error(`holder of token ${args.token} did not exit within 10s (pid ${o.pid})`);
}

function status(args) {
  const lock = args.lock;
  const free = isFree(lock);
  const o = free ? null : readOwner(lock);
  const queue = readQueue(lock).map(({ position, owner, state, pid, since }) => ({
    position,
    owner,
    state,
    pid,
    since,
  }));
  const me = cleanOwner(args.owner || basename(process.cwd()));
  const you = { holder: o?.owner === me, position: queue.find((e) => e.owner === me)?.position ?? null };
  return { mode: 'file', lock, free, holder: o, exists: existsSync(lock), queue, you };
}

// --- Lease mode ---

/** The board cannot be used for a lease right now (network / 5xx for the retry window, or no lease endpoints): file mode. */
class Fallback extends Error {}

/** A transient error (network / 5xx) after the board had answered in this run: never a file lock. */
class BoardTransient extends Error {}

/** Set when any REST call of this run got an answer. */
let boardAnswered = false;

const retryMs = () => {
  const n = Number(process.env.AWM_LOCK_RETRY_MS);
  return Number.isFinite(n) &&
    n >= 0 &&
    process.env.AWM_LOCK_RETRY_MS !== undefined &&
    process.env.AWM_LOCK_RETRY_MS !== ''
    ? n
    : 20000;
};

/**
 * Runs a REST call; network errors and 5xx are retried every 2 s until `until` (default: the retry window). Then a
 * Fallback when the board never answered in this run, else a BoardTransient.
 */
async function call(fn, { until = Date.now() + retryMs() } = {}) {
  const start = Date.now();
  for (;;) {
    try {
      const r = await fn();
      boardAnswered = true;
      return r;
    } catch (err) {
      const transient = !(err instanceof ApiError) || err.status >= 500;
      if (!transient) {
        if (err instanceof ApiError) boardAnswered = true;
        throw err;
      }
      if (Date.now() + 2000 > until) {
        const why = err instanceof ApiError ? err.message : err && err.message ? err.message : String(err);
        const secs = Math.round((Date.now() - start) / 1000);
        if (boardAnswered) throw new BoardTransient(`AWM failing for ${secs} s after it had answered (${why})`);
        throw new Fallback(`AWM unreachable for ${secs} s (${why})`);
      }
      await sleep(2000);
    }
  }
}

const leasesPath = (projectId) => `/api/projects/${encodeURIComponent(projectId)}/leases`;
const leasePath = (projectId, name, action) => `${leasesPath(projectId)}/${encodeURIComponent(name)}/${action}`;

/** Agent reference of the lease commands (--agent, else env AWM_AGENT_ID), '' when none. */
const agentRef = (args) => String(args.agent || process.env.AWM_AGENT_ID || '').trim();

function leaseName(args) {
  const name = args.name === undefined ? DEFAULT_LEASE_NAME : args.name;
  if (!LEASE_NAME_RE.test(name)) throw new UsageError('--name must match ^[a-z0-9][a-z0-9._-]{0,63}$');
  return name;
}

/** The project of an agent; an unknown agent (404) is a hard error. */
async function projectOf(agent) {
  const id = plainAgentId(agent);
  try {
    const a = await call(() => api(`/api/agents/${encodeURIComponent(id)}`));
    if (!a || !a.projectId) throw new Error(`agent ${id} has no project`);
    return a.projectId;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) throw new Error(`unknown agent ${id} (${err.message})`);
    throw err;
  }
}

/** GET leases; a 404 (a board without leases) is a Fallback. */
async function listLeases(projectId, opts) {
  try {
    return (await call(() => api(leasesPath(projectId)), opts)).leases || [];
  } catch (err) {
    if (err instanceof ApiError && err.status === 404)
      throw new Fallback('this board has no project leases (HTTP 404)');
    throw err;
  }
}

const leaseHeaders = (agent) => agentHeaders(agent);
const sleepable = (ms) => new Promise((r) => setTimeout(r, ms));

async function leaseAcquire(args, agent) {
  const name = leaseName(args);
  const waitSec = intArg(args.wait, 'wait', DEFAULT_WAIT_SEC, 0, MAX_WAIT_SEC);
  const ttlSec = clampLeaseTtl(intArg(args.ttl, 'ttl', DEFAULT_TTL_SEC, 1, 100000));
  const plain = plainAgentId(agent);
  const deadline = Date.now() + waitSec * 1000;
  const stillFailing = (err) =>
    new NotHeld(`${err.message}; not acquired within ${waitSec}s, run acquire again (a queue place is kept ~3 min)`);
  const projectId = await projectOf(agent);
  try {
    await listLeases(projectId, { until: deadline }); // an old board answers 404 here: Fallback, before anything is queued
  } catch (err) {
    throw err instanceof BoardTransient ? stillFailing(err) : err;
  }
  const note = String(args.owner || basename(process.cwd())).slice(0, 500);
  const headers = leaseHeaders(agent);
  let queued = false;
  let acquiredAt = null;
  const leave = async () => {
    try {
      await api(leasePath(projectId, name, 'release'), { method: 'POST', headers, timeoutMs: 5000 });
    } catch {}
  };
  // The park record of a waiting acquire (needs a task); inside awm-wait, that wait's record stays.
  let parked = null;
  const startPark = () => {
    if (parked || liveWait(agent)) return;
    parked = park('awm-lock', {
      agent,
      mapping: findAgent(agent),
      task: args.task,
      kind: 'lease',
      target: `lease ${name}`,
      deadline,
    });
  };
  const abort = () => {
    Promise.all([leave(), parked?.end()]).finally(() => process.exit(130));
  };
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    for (;;) {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      const timeoutSec = Math.min(LEASE_POLL_MAX_SEC, left);
      const body = { wait: timeoutSec > 0, timeoutSec, ttlSeconds: ttlSec, note };
      if (args.task) body.taskId = args.task;
      const t0 = Date.now();
      queued = true;
      let r;
      try {
        r = await call(
          () =>
            api(leasePath(projectId, name, 'acquire'), {
              method: 'POST',
              headers,
              body,
              timeoutMs: (timeoutSec + 15) * 1000,
            }),
          { until: deadline },
        );
      } catch (err) {
        // Keep the place: the server holds it ~180 s, and the next acquire re-POSTs.
        throw err instanceof BoardTransient ? stillFailing(err) : err;
      }
      if (r.acquired) {
        acquiredAt = r;
        queued = false;
        break;
      }
      if (Date.now() >= deadline) throw new NotHeld(describeLeaseBusy(r.state, r.position, waitSec));
      startPark();
      if (Date.now() - t0 < 500) await sleepable(1000);
    }
    const holder = acquiredAt.state.holder;
    const token = formatLeaseToken({ projectId, agentId: plain, name });
    return {
      held: true,
      mode: 'lease',
      name,
      projectId,
      agentId: plain,
      token,
      ttl: holder ? holder.ttlSeconds : ttlSec,
      expiresAt: holder ? holder.expiresAt : null,
      release: `node "${process.argv[1]}" release --token ${token}`,
    };
  } catch (err) {
    // Acquired but the result could not be built, or gave up while queued: do not keep the lease / the place.
    if (acquiredAt || (queued && !(err instanceof NotHeld))) await leave();
    throw err;
  } finally {
    await parked?.end();
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

function tokenOf(args) {
  if (!args.token) throw new UsageError(`${args._[0]} needs --token`);
  return parseLeaseToken(args.token);
}

/** The agent reference to act as for a lease token: --agent / AWM_AGENT_ID when it is the token's agent (it may carry the secret), else the token's id. */
function agentForToken(args, tok) {
  for (const cand of [args.agent, process.env.AWM_AGENT_ID]) {
    if (cand && plainAgentId(String(cand).trim()) === tok.agentId) return String(cand).trim();
  }
  return tok.agentId;
}

async function leaseRelease(args, tok) {
  const r = await api(leasePath(tok.projectId, tok.name, 'release'), {
    method: 'POST',
    headers: leaseHeaders(agentForToken(args, tok)),
    timeoutMs: 15000,
  });
  if (!r || !r.released)
    throw new NotHeld(
      `lease ${tok.name} not held by token ${args.token} (already released or expired); now: ${r && r.state && r.state.holder ? `held by ${describeLeaseHolder(r.state.holder)}` : 'free'}`,
    );
  return {
    released: true,
    mode: 'lease',
    name: tok.name,
    projectId: tok.projectId,
    agentId: tok.agentId,
    token: args.token,
  };
}

async function leaseRenew(args, tok) {
  const body = {};
  if (args.ttl !== undefined) body.ttlSeconds = clampLeaseTtl(intArg(args.ttl, 'ttl', undefined, 1, 100000));
  try {
    const r = await api(leasePath(tok.projectId, tok.name, 'renew'), {
      method: 'POST',
      headers: leaseHeaders(agentForToken(args, tok)),
      body,
      timeoutMs: 15000,
    });
    const h = r.state.holder;
    return {
      renewed: true,
      mode: 'lease',
      name: tok.name,
      projectId: tok.projectId,
      agentId: tok.agentId,
      token: args.token,
      ttl: h ? h.ttlSeconds : null,
      expiresAt: h ? h.expiresAt : null,
    };
  } catch (err) {
    if (err instanceof ApiError && err.status === 409)
      throw new NotHeld(`lease ${tok.name} not held by token ${args.token} (released or expired): ${err.message}`);
    throw err;
  }
}

async function leaseStatus(args, agent) {
  const name = leaseName(args);
  const projectId = await projectOf(agent);
  const state = (await listLeases(projectId)).find((l) => l.name === name);
  const id = plainAgentId(agent);
  const you = {
    holder: state?.holder?.agentId === id,
    position: state?.queue.find((w) => w.agentId === id)?.position ?? null,
  };
  return {
    you,
    mode: 'lease',
    name,
    projectId,
    free: !(state && state.holder),
    holder: state ? state.holder : null,
    queue: state ? state.queue : [],
  };
}

// --- hold: the lease follows a host process ---

const HOLD_TTL_SEC = 180;
const holdMs = () => Number(process.env.AWM_LOCK_HOLD_MS) || 60000;

/** One process-bound renewal of the acquisition `acquiredAt` (409 when it ended); returns the holder. */
async function renewBound(tok, agent, acquiredAt) {
  const r = await api(leasePath(tok.projectId, tok.name, 'renew'), {
    method: 'POST',
    headers: leaseHeaders(agent),
    body: { ttlSeconds: HOLD_TTL_SEC, processBound: true, acquiredAt },
    timeoutMs: 15000,
  });
  // A board older than `acquiredAt` renews whatever acquisition it finds.
  if (r.state.holder.acquiredAt !== acquiredAt) throw new ApiError(409, 'the lease was acquired again since');
  return r.state.holder;
}

const holderOf = (leases, tok) => {
  const holder = leases.find((l) => l.name === tok.name)?.holder;
  return holder?.agentId === tok.agentId ? holder : null;
};

/** The renewer has no terminal: its failures go to this file (one older file is kept above 64 KB). */
const renewerLog = () => join(awmHome(), 'lock-renewer.log');

function logRenewer(tok, pid, msg) {
  const file = renewerLog();
  try {
    mkdirSync(awmHome(), { recursive: true });
    if (existsSync(file) && statSync(file).size > 65536) renameSync(file, `${file}.1`);
    const line = `lease ${tok.name} (project ${tok.projectId}, agent ${tok.agentId}, pid ${pid}): ${msg}`;
    appendFileSync(file, `${new Date().toISOString()} ${line.replace(/\s+/g, ' ')}\n`, { mode: 0o600 });
  } catch {}
}

// shortcut: the pid may be reused by another process, and a second `hold` on the same acquisition does not stop the
// first (the first pid to exit releases). Track pid start time / one renewer per lease if that ever bites.
/**
 * The detached renewer. `acquiredAt` marks the acquisition it serves: a later one under the same token (release, then
 * acquire again) is left alone. It ends on 409 / 404 (the lease is lost); every other failure is retried with backoff
 * and logged, after the pid exited only until the ttl has ended the lease anyway.
 */
async function renewLoop(tok, agent, pid, acquiredAt) {
  const interval = holdMs();
  let renewedAt = Date.now();
  let next = renewedAt + interval;
  let failures = 0;
  for (;;) {
    await sleep(Math.min(interval, 1000));
    const gone = !pidAlive(pid);
    const start = Date.now();
    if (start < next && (!gone || failures)) continue;
    try {
      if (gone) {
        // Read first: a board older than `acquiredAt` would release a later acquisition.
        const { leases } = await api(leasesPath(tok.projectId), { timeoutMs: 15000 });
        if (holderOf(leases, tok)?.acquiredAt !== acquiredAt) return;
        await api(leasePath(tok.projectId, tok.name, 'release'), {
          method: 'POST',
          headers: leaseHeaders(agent),
          body: { acquiredAt },
          timeoutMs: 15000,
        });
        return;
      }
      await renewBound(tok, agent, acquiredAt);
      if (failures) logRenewer(tok, pid, `renewed again after ${failures} failed call(s)`);
      renewedAt = start;
      next = Date.now() + interval;
      failures = 0;
    } catch (err) {
      const what = gone ? 'release' : 'renewal';
      if (err instanceof ApiError && (err.status === 409 || err.status === 404)) {
        if (!gone) logRenewer(tok, pid, `lease lost while the process runs, renewer ends: ${err.message}`);
        return;
      }
      failures++;
      const now = Date.now();
      const leftMs = renewedAt + HOLD_TTL_SEC * 1000 - now;
      if (gone && leftMs <= 0) {
        logRenewer(tok, pid, `release failed until the ttl ended the lease, renewer ends: ${err.message}`);
        return;
      }
      const waitMs = renewRetryMs({ failures, retryAfter: err.retryAfter, leftMs, now });
      next = now + waitMs;
      logRenewer(
        tok,
        pid,
        `${what} failed (${failures} in a row), retry in ${Math.ceil(waitMs / 1000)}s: ${err.message}`,
      );
    }
  }
}

async function leaseHold(args) {
  const tok = tokenOf(args);
  if (!tok)
    throw new UsageError(
      'hold needs a lease token; a file lock (--local) cannot follow a pid: run the command under `flock <lock> <cmd>`',
    );
  const pid = intArg(args.pid, 'pid', undefined, 1, 2 ** 31 - 1);
  if (pid === undefined) throw new UsageError('hold needs --pid');
  const agent = agentForToken(args, tok);
  if (args.renewer) return renewLoop(tok, agent, pid, args.renewer);
  if (!pidAlive(pid)) throw new UsageError(`--pid ${pid}: no such process`);
  const holder = holderOf(await listLeases(tok.projectId), tok);
  if (!holder) throw new NotHeld(`lease ${tok.name} not held by token ${args.token} (released or expired)`);
  try {
    await call(() => renewBound(tok, agent, holder.acquiredAt));
  } catch (err) {
    if (err instanceof ApiError && err.status === 409)
      throw new NotHeld(`lease ${tok.name} not held by token ${args.token} (released or expired): ${err.message}`);
    throw err;
  }
  // The agent reference may carry its secret: env, not argv.
  const child = spawn(
    process.execPath,
    [process.argv[1], 'hold', '--token', args.token, '--pid', String(pid), '--renewer', holder.acquiredAt],
    { detached: true, stdio: 'ignore', env: { ...process.env, AWM_AGENT_ID: agent } },
  );
  child.unref();
  return {
    holding: true,
    mode: 'lease',
    name: tok.name,
    token: args.token,
    pid,
    renewerPid: child.pid,
    log: renewerLog(),
  };
}

/** The `age=` suffix of a held status line and the caller's own place. */
const ageOf = (since) => (formatAge(since) ? ` age=${formatAge(since)}` : '');
const youLine = (r) =>
  `you: ${r.you.holder ? 'holder' : r.you.position ? `queue position ${r.you.position} of ${r.queue.length}` : 'not queued'}`;

/** The `need` answer as text. */
const renderNeed = (r) =>
  r.needed
    ? `lease needed: ${r.reasons.join('\n  ')}`
    : `no lease needed: nothing since ${r.base} takes a reserved number; merge without the lease`;

function render(cmd, r) {
  if ('needed' in r) return renderNeed(r);
  if (r.mode === 'lease') {
    if (cmd === 'acquire')
      return `held lease ${r.name} token=${r.token} ttl=${r.ttl}s expires=${r.expiresAt}\nrelease: ${r.release}`;
    if (cmd === 'renew') return `renewed lease ${r.name} token=${r.token} ttl=${r.ttl}s expires=${r.expiresAt}`;
    if (cmd === 'release') return `released lease ${r.name} (token ${r.token})`;
    if (cmd === 'hold')
      return `holding lease ${r.name} while pid ${r.pid} runs (renewer pid ${r.renewerPid}); released when it exits; renewal failures: ${r.log}`;
    const head = r.free
      ? `free lease ${r.name}`
      : `held lease ${r.name} by ${describeLeaseHolder(r.holder)}${ageOf(r.holder.acquiredAt)}`;
    const queue = r.queue.length ? `\nqueue (${r.queue.length}): ${describeLeaseQueue(r.queue)}` : '';
    return `${head}${queue}\n${youLine(r)}`;
  }
  if (cmd === 'acquire') return `held ${r.lock} token=${r.token} pid=${r.pid} ttl=${r.ttl}s\nrelease: ${r.release}`;
  if (cmd === 'release') return `released ${r.lock} (token ${r.token})`;
  const head = r.free ? `free ${r.lock}` : `held ${r.lock} by ${describeOwner(r.holder)}${ageOf(r.holder?.since)}`;
  const queue = r.queue.length ? `\nqueue (${r.queue.length}): ${describeQueue(r.queue)}` : '';
  return `${head}${queue}\n${youLine(r)}`;
}

const warn = (msg) => process.stderr.write(`awm-lock: ${msg}\n`);

async function main(argv) {
  const args = parseArgs(argv, {
    values: ['lock', 'owner', 'wait', 'ttl', 'park', 'token', 'agent', 'name', 'task', 'pid', 'renewer', 'base'],
    booleans: ['json', 'local', 'if-needed'],
  });
  const [cmd, ...rest] = args._;
  if (!['acquire', 'release', 'renew', 'hold', 'status', 'need'].includes(cmd) || rest.length)
    throw new UsageError(cmd ? `unknown command ${[cmd, ...rest].join(' ')}` : 'missing command');
  args.lock = args.lock || DEFAULT_LOCK;
  if (args.name !== undefined) leaseName(args);
  let r;
  if (cmd === 'need' || (cmd === 'acquire' && args['if-needed'])) {
    try {
      r = leaseNeed({ base: args.base });
    } catch (err) {
      if (cmd === 'need') throw new Error(`cannot tell (treat as lease needed): ${err.message}`);
      warn(`cannot tell whether the lease is needed, taking it: ${err.message}`);
    }
    if (cmd === 'need' && r.needed) process.exitCode = 10;
    if (cmd === 'need' || r?.needed === false) return args.json ? JSON.stringify(r) : render(cmd, r);
    r = undefined;
  }
  if (cmd === 'hold') r = await leaseHold(args);
  else if (cmd === 'release' || cmd === 'renew') {
    const tok = tokenOf(args);
    if (tok) r = cmd === 'release' ? await leaseRelease(args, tok) : await leaseRenew(args, tok);
    else if (cmd === 'renew') throw new UsageError('file locks are not renewable; they end after --ttl');
    else {
      requireFlock();
      r = await release(args);
    }
  } else {
    const agent = agentRef(args);
    const fileWhy = args.local ? 'forced by --local' : agent ? '' : 'no agent (--agent / AWM_AGENT_ID)';
    if (!fileWhy) {
      try {
        r = cmd === 'acquire' ? await leaseAcquire(args, agent) : await leaseStatus(args, agent);
      } catch (err) {
        if (!(err instanceof Fallback)) throw err;
        warn(`${err.message}; falling back to the local file lock ${args.lock}`);
      }
    } else {
      warn(`${fileWhy}; using the local file lock ${args.lock}`);
    }
    if (!r) {
      requireFlock();
      r = cmd === 'acquire' ? await acquire(args) : status(args);
    }
  }
  if (!r) return ''; // the renewer ended
  return args.json ? JSON.stringify(r) : render(cmd, r);
}

try {
  process.stdout.write(`${await main(process.argv.slice(2))}\n`);
} catch (err) {
  const msg = err && err.message ? err.message : String(err);
  process.stderr.write(`awm-lock: ${msg}\n${err instanceof UsageError ? `${USAGE}\n` : ''}`);
  process.exitCode = err instanceof UsageError ? 1 : err instanceof NotHeld ? 3 : 2;
}
