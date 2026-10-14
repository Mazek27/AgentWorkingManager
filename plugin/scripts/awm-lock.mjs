#!/usr/bin/env node
// The merge + deploy lock of /awm:awm-orchestrate, held across several tool calls. One protocol: `flock` on a lock
// file (default /tmp/awm-merge-deploy.lock) that is never removed; plain `flock <lock> <cmd>` users share the same lock.
//   acquire  queue up (a ticket in <lock>.queue/), and when it is this ticket's turn start a detached holder
//            (`flock -w <wait> <lock> sh -c ...`) and wait until it holds the lock; prints the token
//   release  end the holder of --token (the lock file stays)
//   status   free / held, and by whom (the owner file the holder writes), plus the queue in order
// flock is not FIFO, so waiting acquires queue up in arrival order and only the first live one competes for the flock
// (plain flock users and older awm-lock.mjs versions still compete and exclude, unordered). Exit 3 parks the ticket:
// it keeps its place for --park seconds (default 120) and a re-run with the same --owner adopts it.
// Between acquire and release, run git as plain Bash calls in your worktree (the worktree guard refuses git inside
// `flock ... bash -c`), and MCP calls such as post_message. The holder exits by itself after --ttl seconds.
// Exit 0 = done (acquired / released / status), 1 = bad usage or no `flock` binary, 3 = not acquired within --wait
// (acquire) or not held by --token (release: already released or expired).
// Dependency-free Node >= 20 ESM.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { UsageError, parseArgs } from './lib/cli.mjs';
import {
  DEFAULT_PARK_SEC,
  DEFAULT_TTL_SEC,
  DEFAULT_WAIT_SEC,
  MAX_PARK_SEC,
  MAX_TTL_SEC,
  MAX_WAIT_SEC,
  TICKET_RE,
  cleanOwner,
  describeOwner,
  describeQueue,
  formatTicket,
  holderArgs,
  lockPaths,
  mayTry,
  onlyParkedAhead,
  parseOwner,
  parseTicket,
  ticketName,
  ticketState,
} from './lib/lock.mjs';
import { DEFAULT_LOCK } from './lib/orchestrate.mjs';

const USAGE = [
  'usage: node awm-lock.mjs acquire [--lock <file>] [--owner <label>] [--wait <sec>] [--ttl <sec>] [--park <sec>] [--json]',
  '       node awm-lock.mjs release --token <token> [--lock <file>] [--json]',
  '       node awm-lock.mjs status [--lock <file>] [--json]',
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
    names = readdirSync(dir).filter((n) => TICKET_RE.test(n)).sort();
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
  const ticket = { path, name: basename(path), data: { pid: process.pid, owner: label, since, park, parked: false }, adopted: Boolean(mine) };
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
        return { held: true, lock, token, pid: o.pid, owner: o.owner, since: o.since, ttl: ttlSec, release: `node "${process.argv[1]}" release --token ${token} --lock "${lock}"` };
      }
      const now = Date.now();
      if (!child) {
        const queue = readQueue(lock, { prune: true });
        const free = onlyParkedAhead(queue, ticket.name) ? isFree(lock) : false;
        if (mayTry(queue, ticket.name, free)) {
          const left = Math.max(0, Math.ceil((start + waitSec * 1000 - now) / 1000));
          child = spawn('flock', holderArgs({ lock, token, waitSec: left, ttlSec, owner, waiterPid: process.pid }), { detached: true, stdio: 'ignore' });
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
  const kept = parkSec > 0 ? `kept for ${parkSec}s: run acquire again with the same --owner to keep it` : 'run acquire again';
  return `not acquired within ${waitSec}s: held by ${describeOwner(readOwner(lock))}; ${place}, ${kept}`;
}

async function release(args) {
  const lock = args.lock;
  if (!args.token) throw new UsageError('release needs --token');
  const o = readOwner(lock);
  if (!o || o.token !== args.token) throw new NotHeld(`not held by token ${args.token} (already released, or the ttl ran out); now: ${isFree(lock) ? 'free' : `held by ${describeOwner(o)}`}`);
  writeFileSync(lockPaths(lock, args.token).release, `${new Date().toISOString()}\n`);
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const now = readOwner(lock);
    if (!now || now.token !== args.token) return { released: true, lock, token: args.token };
    await sleep(200);
  }
  throw new Error(`holder of token ${args.token} did not exit within 10s (pid ${o.pid})`);
}

function status(args) {
  const lock = args.lock;
  const free = isFree(lock);
  const o = free ? null : readOwner(lock);
  const queue = readQueue(lock).map(({ position, owner, state, pid, since }) => ({ position, owner, state, pid, since }));
  return { lock, free, holder: o, exists: existsSync(lock), queue };
}

function render(cmd, r) {
  if (cmd === 'acquire') return `held ${r.lock} token=${r.token} pid=${r.pid} ttl=${r.ttl}s\nrelease: ${r.release}`;
  if (cmd === 'release') return `released ${r.lock} (token ${r.token})`;
  const head = r.free ? `free ${r.lock}` : `held ${r.lock} by ${describeOwner(r.holder)}`;
  return r.queue.length ? `${head}\nqueue (${r.queue.length}): ${describeQueue(r.queue)}` : head;
}

async function main(argv) {
  const args = parseArgs(argv, { values: ['lock', 'owner', 'wait', 'ttl', 'park', 'token'], booleans: ['json'] });
  const [cmd, ...rest] = args._;
  if (!['acquire', 'release', 'status'].includes(cmd) || rest.length) throw new UsageError(cmd ? `unknown command ${[cmd, ...rest].join(' ')}` : 'missing command');
  args.lock = args.lock || DEFAULT_LOCK;
  requireFlock();
  const r = cmd === 'acquire' ? await acquire(args) : cmd === 'release' ? await release(args) : status(args);
  return args.json ? JSON.stringify(r) : render(cmd, r);
}

try {
  process.stdout.write(`${await main(process.argv.slice(2))}\n`);
} catch (err) {
  const msg = err && err.message ? err.message : String(err);
  process.stderr.write(`awm-lock: ${msg}\n${err instanceof UsageError ? `${USAGE}\n` : ''}`);
  process.exitCode = err instanceof UsageError ? 1 : err instanceof NotHeld ? 3 : 2;
}
