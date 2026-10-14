// The merge + deploy lock helper: the pure parts (plugin/scripts/lib/lock.mjs) and plugin/scripts/awm-lock.mjs as a
// child process against a lock file in a temp folder (needs the util-linux `flock` binary; skipped without it).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_PARK_SEC,
  DEFAULT_TTL_SEC,
  DEFAULT_WAIT_SEC,
  HOLDER_SCRIPT,
  MAX_PARK_SEC,
  QUEUE_STALE_SEC,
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
} from '../scripts/lib/lock.mjs';
import { DEFAULT_LOCK } from '../scripts/lib/orchestrate.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'awm-lock.mjs');
const hasFlock = spawnSync('flock', ['--version'], { stdio: 'ignore' }).status === 0;

describe('lock.mjs (pure)', () => {
  it('holderArgs: flock -w <wait> on the lock, the holder script, owner and release files of the token', () => {
    const args = holderArgs({ lock: '/tmp/x.lock', token: 'abc', waitSec: 7, ttlSec: 60, owner: 'AWM-1\nbad' });
    expect(args.slice(0, 6)).toEqual(['-w', '7', '/tmp/x.lock', 'sh', '-c', HOLDER_SCRIPT]);
    expect(args.slice(6)).toEqual(['awm-lock', '/tmp/x.lock.owner', '/tmp/x.lock.release.abc', 'abc', '60', 'AWM-1 bad', '']);
    expect(holderArgs({ lock: '/l', token: 't', waiterPid: 42 }).at(-1)).toBe('42');
    expect(holderArgs({ lock: '/l', token: 't' })).toContain(String(DEFAULT_WAIT_SEC));
    expect(holderArgs({ lock: '/l', token: 't' })).toContain(String(DEFAULT_TTL_SEC));
    expect(DEFAULT_WAIT_SEC).toBeLessThan(600);
  });

  it('the holder script never removes the lock file itself', () => {
    expect(HOLDER_SCRIPT).toContain('rm -f "$1" "$2"');
    expect(HOLDER_SCRIPT).not.toMatch(/noclobber|set -C|mkdir/);
    expect(lockPaths('/tmp/x.lock', 't')).toEqual({ owner: '/tmp/x.lock.owner', release: '/tmp/x.lock.release.t', queue: '/tmp/x.lock.queue' });
  });

  it('parseOwner / cleanOwner / describeOwner', () => {
    expect(parseOwner('token=ab\npid=12\nowner=AWM-1 x\nsince=2026-01-01T00:00:00Z\nttl=60\n')).toEqual({
      token: 'ab',
      pid: 12,
      owner: 'AWM-1 x',
      since: '2026-01-01T00:00:00Z',
      ttl: 60,
    });
    expect(parseOwner('')).toBeNull();
    expect(parseOwner('pid=1\n')).toBeNull();
    expect(parseOwner(undefined)).toBeNull();
    expect(cleanOwner(' a\tb\u0007c ')).toBe('a b c');
    expect(cleanOwner('x'.repeat(300))).toHaveLength(200);
    expect(describeOwner(null)).toBe('a plain flock user (no owner file)');
    expect(describeOwner({ token: 't', pid: 3, owner: 'o', since: 's' })).toBe('owner=o pid=3 since=s token=t');
  });
});

describe('lock.mjs queue (pure)', () => {
  it('ticket names sort in arrival order and match TICKET_RE', () => {
    const a = ticketName(5, 'ab12');
    const b = ticketName(1792015016138, '00ff');
    expect(a).toBe('00000000000005-ab12');
    expect(a < b).toBe(true);
    expect(TICKET_RE.test(a) && TICKET_RE.test(b)).toBe(true);
    expect(TICKET_RE.test('.tmp-00000000000005-ab12-1')).toBe(false);
  });

  it('formatTicket / parseTicket round-trip; park is clamped', () => {
    const text = formatTicket({ pid: 42, owner: 'AWM-1\nx', since: '2026-01-01T00:00:00.000Z', park: 30, parked: true });
    expect(parseTicket(text)).toEqual({ pid: 42, owner: 'AWM-1 x', since: '2026-01-01T00:00:00.000Z', park: 30, parked: true });
    expect(parseTicket('pid=1\npark=99999\n').park).toBe(MAX_PARK_SEC);
    expect(parseTicket('pid=1\npark=x\n')).toMatchObject({ park: DEFAULT_PARK_SEC, parked: false, owner: '' });
    expect(parseTicket('')).toBeNull();
  });

  it('ticketState: waiting while alive and fresh, parked for its park time, else dead', () => {
    const now = 1_000_000;
    const alive = (pid) => pid === 1;
    const t = { pid: 1, park: 60, parked: false };
    expect(ticketState(t, { now, mtimeMs: now - 1000, alive })).toBe('waiting');
    expect(ticketState(t, { now, mtimeMs: now - QUEUE_STALE_SEC * 1000, alive })).toBe('dead');
    expect(ticketState({ ...t, pid: 2 }, { now, mtimeMs: now, alive })).toBe('dead');
    expect(ticketState({ ...t, pid: null }, { now, mtimeMs: now, alive })).toBe('dead');
    expect(ticketState({ ...t, pid: 2, parked: true }, { now, mtimeMs: now - 59_000, alive })).toBe('parked');
    expect(ticketState({ ...t, pid: 2, parked: true }, { now, mtimeMs: now - 60_000, alive })).toBe('dead');
    expect(ticketState(null, { now, mtimeMs: now, alive })).toBe('dead');
  });

  it('mayTry: a waiting ticket ahead holds the turn, a parked one only while the lock is busy', () => {
    const q = [
      { name: '00000000000003-c', state: 'waiting' },
      { name: '00000000000001-a', state: 'parked' },
      { name: '00000000000002-b', state: 'waiting' },
    ];
    expect(mayTry(q, '00000000000001-a', false)).toBe(true);
    expect(mayTry(q, '00000000000002-b', false)).toBe(false);
    expect(mayTry(q, '00000000000002-b', true)).toBe(true);
    expect(mayTry(q, '00000000000003-c', true)).toBe(false);
    expect(mayTry([], '00000000000009-z', false)).toBe(true);
    expect(onlyParkedAhead(q, '00000000000002-b')).toBe(true);
    expect(onlyParkedAhead(q, '00000000000003-c')).toBe(false);
    expect(onlyParkedAhead(q, '00000000000001-a')).toBe(false);
  });

  it('describeQueue', () => {
    expect(describeQueue([])).toBe('empty');
    expect(describeQueue([{ position: 1, owner: 'A', state: 'waiting', since: 's' }, { position: 2, owner: '', state: 'parked' }])).toBe(
      '1. owner=A waiting since=s; 2. parked',
    );
  });
});

/** Runs awm-lock.mjs and resolves {code, stdout, stderr}; onSpawn gets the child process. */
function run(args, onSpawn) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    onSpawn?.(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!hasFlock)('awm-lock.mjs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'awm-lock-'));
  const lock = join(dir, 'merge.lock');
  const tokens = [];

  afterAll(async () => {
    for (const t of tokens) await run(['release', '--lock', lock, '--token', t]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('acquire holds the lock across calls, plain flock waits on it, release frees it and keeps the lock file', async () => {
    const a = await run(['acquire', '--lock', lock, '--owner', 'AWM-1 test', '--ttl', '60', '--json']);
    expect(a.code, a.stderr).toBe(0);
    const held = JSON.parse(a.stdout);
    tokens.push(held.token);
    expect(held).toMatchObject({ held: true, lock, owner: 'AWM-1 test', ttl: 60 });
    expect(held.release).toContain(`release --token ${held.token}`);

    // A plain flock user (non-blocking) sees the lock taken.
    expect(spawnSync('flock', ['-n', lock, 'true']).status).not.toBe(0);
    const s = await run(['status', '--lock', lock]);
    expect(s.stdout).toContain(`held ${lock} by owner=AWM-1 test`);

    // A second acquire times out with exit 3 and does not take the lock later.
    const b = await run(['acquire', '--lock', lock, '--wait', '0']);
    expect(b.code).toBe(3);
    expect(b.stderr).toContain('not acquired within 0s');

    const wrong = await run(['release', '--lock', lock, '--token', 'nope']);
    expect(wrong.code).toBe(3);

    const r = await run(['release', '--lock', lock, '--token', held.token]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('released');
    expect(spawnSync('flock', ['-n', lock, 'true']).status).toBe(0);
    expect(existsSync(lock)).toBe(true);
    expect(existsSync(lockPaths(lock).owner)).toBe(false);
    expect(existsSync(lockPaths(lock, held.token).release)).toBe(false);
    expect((await run(['status', '--lock', lock])).stdout).toContain(`free ${lock}`);
    expect((await run(['release', '--lock', lock, '--token', held.token])).code).toBe(3);
  });

  it('waits behind a plain flock holder and takes the lock when it ends', async () => {
    const plain = spawn('flock', [lock, 'sleep', '1'], { stdio: 'ignore' });
    await sleep(200);
    const s = await run(['status', '--lock', lock, '--json']);
    expect(JSON.parse(s.stdout)).toMatchObject({ free: false, holder: null });
    const a = await run(['acquire', '--lock', lock, '--wait', '10', '--json']);
    expect(a.code, a.stderr).toBe(0);
    const { token } = JSON.parse(a.stdout);
    tokens.push(token);
    expect(plain.exitCode).toBe(0);
    expect(readFileSync(lockPaths(lock).owner, 'utf8')).toContain(`token=${token}`);
    expect((await run(['release', '--lock', lock, '--token', token])).code).toBe(0);
  });

  it('the holder frees the lock by itself after the ttl', async () => {
    const a = await run(['acquire', '--lock', lock, '--ttl', '1', '--json']);
    expect(a.code, a.stderr).toBe(0);
    tokens.push(JSON.parse(a.stdout).token);
    for (let i = 0; i < 40 && spawnSync('flock', ['-n', lock, 'true']).status !== 0; i++) await sleep(100);
    expect(spawnSync('flock', ['-n', lock, 'true']).status).toBe(0);
    expect(existsSync(lock)).toBe(true);
  });

  /** Polls `status --json` until pred(status) holds (or ~10 s). */
  async function statusUntil(l, pred) {
    let s = null;
    for (let i = 0; i < 100; i++) {
      s = JSON.parse((await run(['status', '--lock', l, '--json'])).stdout);
      if (pred(s)) return s;
      await sleep(100);
    }
    return s;
  }

  /** Acquire result as JSON, its token registered for cleanup. */
  async function held(promise) {
    const r = await promise;
    expect(r.code, r.stderr).toBe(0);
    const h = JSON.parse(r.stdout);
    tokens.push(h.token);
    return h;
  }

  const release = async (l, token) => expect((await run(['release', '--lock', l, '--token', token])).code).toBe(0);

  it('queues waiting acquires in arrival order (FIFO), shown by status', async () => {
    const l = join(dir, 'fifo.lock');
    const a = await held(run(['acquire', '--lock', l, '--owner', 'A', '--json']));
    const b = run(['acquire', '--lock', l, '--owner', 'B', '--wait', '20', '--json']);
    await statusUntil(l, (s) => s.queue.length === 1);
    const c = run(['acquire', '--lock', l, '--owner', 'C', '--wait', '20', '--json']);
    const s = await statusUntil(l, (st) => st.queue.length === 2);
    expect(s.queue.map((e) => [e.position, e.owner, e.state])).toEqual([
      [1, 'B', 'waiting'],
      [2, 'C', 'waiting'],
    ]);
    expect((await run(['status', '--lock', l])).stdout).toContain('queue (2): 1. owner=B waiting');
    await release(l, a.token);
    const hb = await held(b);
    expect(hb.owner).toBe('B');
    expect((await statusUntil(l, (st) => st.queue.length === 1)).queue[0]).toMatchObject({ position: 1, owner: 'C' });
    await release(l, hb.token);
    const hc = await held(c);
    expect(hc.owner).toBe('C');
    await release(l, hc.token);
    expect(readdirSync(lockPaths(l).queue)).toEqual([]);
    expect(existsSync(l)).toBe(true);
  }, 30000);

  it('exit 3 parks the ticket: a re-run with the same owner keeps its place; a parked ticket never idles a free lock', async () => {
    const l = join(dir, 'park.lock');
    const a = await held(run(['acquire', '--lock', l, '--owner', 'A', '--json']));
    const b1 = await run(['acquire', '--lock', l, '--owner', 'B', '--wait', '0']);
    expect(b1.code).toBe(3);
    expect(b1.stderr).toContain(`queue position 1 of 1, kept for ${DEFAULT_PARK_SEC}s`);
    expect((await run(['status', '--lock', l, '--json'])).stdout).toContain('"state":"parked"');
    const c = run(['acquire', '--lock', l, '--owner', 'C', '--wait', '20', '--json']);
    await statusUntil(l, (s) => s.queue.length === 2);
    const b2 = run(['acquire', '--lock', l, '--owner', 'B', '--wait', '20', '--json']);
    const s = await statusUntil(l, (st) => st.queue.length === 2 && st.queue[0].state === 'waiting');
    expect(s.queue.map((e) => e.owner)).toEqual(['B', 'C']);
    await release(l, a.token);
    const hb = await held(b2);
    expect(hb.owner).toBe('B');
    await release(l, hb.token);
    const hc = await held(c);
    expect(hc.owner).toBe('C');
    // D gives up (parked); once the lock is free, E does not wait behind the parked D.
    expect((await run(['acquire', '--lock', l, '--owner', 'D', '--wait', '0'])).code).toBe(3);
    await release(l, hc.token);
    const he = await held(run(['acquire', '--lock', l, '--owner', 'E', '--wait', '2', '--json']));
    await release(l, he.token);
    // --park 0 drops the ticket instead.
    const plain = spawn('flock', [l, 'sleep', '1'], { stdio: 'ignore' });
    await sleep(200);
    expect((await run(['acquire', '--lock', l, '--owner', 'F', '--wait', '0', '--park', '0'])).code).toBe(3);
    expect(JSON.parse((await run(['status', '--lock', l, '--json'])).stdout).queue.map((q) => q.owner)).toEqual(['D']);
    await new Promise((r) => (plain.exitCode !== null ? r() : plain.on('exit', r)));
  }, 30000);

  it('a killed waiter does not block the queue', async () => {
    const l = join(dir, 'dead.lock');
    const plain = spawn('flock', [l, 'sleep', '2'], { stdio: 'ignore' });
    await sleep(200);
    const x = run(['acquire', '--lock', l, '--owner', 'X', '--wait', '20', '--json']);
    await statusUntil(l, (s) => s.queue.length === 1);
    let yChild = null;
    const y = run(['acquire', '--lock', l, '--owner', 'Y', '--wait', '20'], (ch) => (yChild = ch));
    await statusUntil(l, (s) => s.queue.length === 2);
    yChild.kill('SIGKILL');
    await y;
    expect((await statusUntil(l, (s) => s.queue.length === 1)).queue[0].owner).toBe('X');
    const hx = await held(x);
    await release(l, hx.token);
    const hz = await held(run(['acquire', '--lock', l, '--owner', 'Z', '--wait', '2', '--json']));
    await release(l, hz.token);
    expect(readdirSync(lockPaths(l).queue)).toEqual([]);
    await new Promise((r) => (plain.exitCode !== null ? r() : plain.on('exit', r)));
  }, 30000);

  it('a killed head waiter: its queued holder gives the lock up at once instead of holding it for the ttl', async () => {
    const l = join(dir, 'head.lock');
    const plain = spawn('flock', [l, 'sleep', '1'], { stdio: 'ignore' });
    await sleep(200);
    let wChild = null;
    const w = run(['acquire', '--lock', l, '--owner', 'W', '--wait', '20'], (ch) => (wChild = ch));
    await statusUntil(l, (s) => s.queue.length === 1);
    await sleep(300); // W is first in the queue, so its holder is waiting in flock now
    wChild.kill('SIGKILL');
    await w;
    await new Promise((r) => (plain.exitCode !== null ? r() : plain.on('exit', r)));
    const s = await statusUntil(l, (st) => st.free);
    expect(s.free).toBe(true);
    expect(existsSync(lockPaths(l).owner)).toBe(false);
  }, 30000);

  it('bad usage exits 1 with the usage line', async () => {
    for (const args of [[], ['nope'], ['release'], ['acquire', '--wait', 'x'], ['acquire', '--ttl', '0'], ['acquire', '--park', '-1'], ['status', '--bogus']]) {
      const r = await run(args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.stderr).toContain('usage: node awm-lock.mjs acquire');
    }
  });

  it('defaults to the shared merge + deploy lock', () => {
    expect(DEFAULT_LOCK).toBe('/tmp/awm-merge-deploy.lock');
  });
});
