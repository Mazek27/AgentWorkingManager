#!/usr/bin/env node
// The merge + deploy lock of /awm:awm-orchestrate, held across several tool calls. One protocol: `flock` on a lock
// file (default /tmp/awm-merge-deploy.lock) that is never removed; plain `flock <lock> <cmd>` users share the same lock.
//   acquire  start a detached holder (`flock -w <wait> <lock> sh -c ...`) and wait until it holds the lock; prints the token
//   release  end the holder of --token (the lock file stays)
//   status   free / held, and by whom (the owner file the holder writes)
// Between acquire and release, run git as plain Bash calls in your worktree (the worktree guard refuses git inside
// `flock ... bash -c`), and MCP calls such as post_message. The holder exits by itself after --ttl seconds.
// Exit 0 = done (acquired / released / status), 1 = bad usage or no `flock` binary, 3 = not acquired within --wait
// (acquire) or not held by --token (release: already released or expired).
// Dependency-free Node >= 20 ESM.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { UsageError, parseArgs } from './lib/cli.mjs';
import { DEFAULT_TTL_SEC, DEFAULT_WAIT_SEC, MAX_TTL_SEC, MAX_WAIT_SEC, describeOwner, holderArgs, lockPaths, parseOwner } from './lib/lock.mjs';
import { DEFAULT_LOCK } from './lib/orchestrate.mjs';

const USAGE = [
  'usage: node awm-lock.mjs acquire [--lock <file>] [--owner <label>] [--wait <sec>] [--ttl <sec>] [--json]',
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

async function acquire(args) {
  const lock = args.lock;
  const waitSec = intArg(args.wait, 'wait', DEFAULT_WAIT_SEC, 0, MAX_WAIT_SEC);
  const ttlSec = intArg(args.ttl, 'ttl', DEFAULT_TTL_SEC, 1, MAX_TTL_SEC);
  const owner = args.owner || basename(process.cwd());
  const token = randomBytes(6).toString('hex');
  const child = spawn('flock', holderArgs({ lock, token, waitSec, ttlSec, owner }), { detached: true, stdio: 'ignore' });
  let exited = null;
  child.on('exit', (code) => (exited = code ?? 1));
  child.on('error', () => (exited = 1));
  // Interrupted while still queued: drop the queued holder, or it would take the lock later with nobody to release it.
  let held = false;
  const abort = () => {
    if (!held) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {}
    }
    process.exit(130);
  };
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  const deadline = Date.now() + (waitSec + 5) * 1000;
  for (;;) {
    const o = readOwner(lock);
    if (o && o.token === token) {
      held = true;
      child.unref();
      return { held: true, lock, token, pid: o.pid, owner: o.owner, since: o.since, ttl: ttlSec, release: `node "${process.argv[1]}" release --token ${token} --lock "${lock}"` };
    }
    if (exited !== null || Date.now() > deadline) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {}
      throw new NotHeld(`not acquired within ${waitSec}s: held by ${describeOwner(readOwner(lock))}; run acquire again`);
    }
    await sleep(200);
  }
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
  return { lock, free, holder: o, exists: existsSync(lock) };
}

function render(cmd, r) {
  if (cmd === 'acquire') return `held ${r.lock} token=${r.token} pid=${r.pid} ttl=${r.ttl}s\nrelease: ${r.release}`;
  if (cmd === 'release') return `released ${r.lock} (token ${r.token})`;
  return r.free ? `free ${r.lock}` : `held ${r.lock} by ${describeOwner(r.holder)}`;
}

async function main(argv) {
  const args = parseArgs(argv, { values: ['lock', 'owner', 'wait', 'ttl', 'token'], booleans: ['json'] });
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
