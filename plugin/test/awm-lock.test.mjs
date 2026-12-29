// The merge + deploy lock helper: the pure parts (plugin/scripts/lib/lock.mjs) and plugin/scripts/awm-lock.mjs as a
// child process against a lock file in a temp folder (needs the util-linux `flock` binary; skipped without it).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  clampLeaseTtl,
  cleanOwner,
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
  HOLDER_SCRIPT,
  holderArgs,
  lockPaths,
  MAX_PARK_SEC,
  mayTry,
  onlyParkedAhead,
  parseLeaseToken,
  parseOwner,
  parseTicket,
  QUEUE_STALE_SEC,
  renewRetryMs,
  TICKET_RE,
  ticketName,
  ticketState,
} from '../scripts/lib/lock.mjs';
import { DEFAULT_LOCK } from '../scripts/lib/orchestrate.mjs';
import { argv } from './helpers/command.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'awm-lock.mjs');
const hasFlock = spawnSync('flock', ['--version'], { stdio: 'ignore' }).status === 0;

describe('lock.mjs (pure)', () => {
  it('holderArgs: flock -w <wait> on the lock, the holder script, owner and release files of the token', () => {
    const args = holderArgs({ lock: '/tmp/x.lock', token: 'abc', waitSec: 7, ttlSec: 60, owner: 'AWM-1\nbad' });
    expect(args.slice(0, 6)).toEqual(['-w', '7', '/tmp/x.lock', 'sh', '-c', HOLDER_SCRIPT]);
    expect(args.slice(6)).toEqual([
      'awm-lock',
      '/tmp/x.lock.owner',
      '/tmp/x.lock.release.abc',
      'abc',
      '60',
      'AWM-1 bad',
      '',
    ]);
    expect(holderArgs({ lock: '/l', token: 't', waiterPid: 42 }).at(-1)).toBe('42');
    expect(holderArgs({ lock: '/l', token: 't' })).toContain(String(DEFAULT_WAIT_SEC));
    expect(holderArgs({ lock: '/l', token: 't' })).toContain(String(DEFAULT_TTL_SEC));
    expect(DEFAULT_WAIT_SEC).toBeLessThan(600);
  });

  it('the holder script never removes the lock file itself', () => {
    expect(HOLDER_SCRIPT).toContain('rm -f "$1" "$2"');
    expect(HOLDER_SCRIPT).not.toMatch(/noclobber|set -C|mkdir/);
    expect(lockPaths('/tmp/x.lock', 't')).toEqual({
      owner: '/tmp/x.lock.owner',
      release: '/tmp/x.lock.release.t',
      queue: '/tmp/x.lock.queue',
    });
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
    const text = formatTicket({
      pid: 42,
      owner: 'AWM-1\nx',
      since: '2026-01-01T00:00:00.000Z',
      park: 30,
      parked: true,
    });
    expect(parseTicket(text)).toEqual({
      pid: 42,
      owner: 'AWM-1 x',
      since: '2026-01-01T00:00:00.000Z',
      park: 30,
      parked: true,
    });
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
    expect(
      describeQueue([
        { position: 1, owner: 'A', state: 'waiting', since: 's' },
        { position: 2, owner: '', state: 'parked' },
      ]),
    ).toBe('1. owner=A waiting since=s; 2. parked');
  });
});

/** Runs awm-lock.mjs and resolves {code, stdout, stderr}; onSpawn gets the child process. */
function run(args, onSpawn) {
  return new Promise((resolve) => {
    const child = spawn(...argv(SCRIPT, ...args), { stdio: ['ignore', 'pipe', 'pipe'] });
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
    for (const args of [
      [],
      ['nope'],
      ['release'],
      ['acquire', '--wait', 'x'],
      ['acquire', '--ttl', '0'],
      ['acquire', '--park', '-1'],
      ['status', '--bogus'],
    ]) {
      const r = await run(args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.stderr).toContain('usage: node awm-lock.mjs acquire');
    }
  });

  it('defaults to the shared merge + deploy lock', () => {
    expect(DEFAULT_LOCK).toBe('/tmp/awm-merge-deploy.lock');
  });
});

describe('lock.mjs lease helpers (pure)', () => {
  it('formatAge: seconds, minutes, hours; empty for junk', () => {
    const t = Date.parse('2026-01-01T00:00:00Z');
    const age = (sec) => formatAge('2026-01-01T00:00:00Z', t + sec * 1000);
    expect([age(45), age(185), age(7620), age(-5)]).toEqual(['45s', '3m05s', '2h07m', '0s']);
    expect(formatAge('a')).toBe('');
  });

  it('formatLeaseToken / parseLeaseToken round trip; file tokens and junk are not lease tokens', () => {
    const t = formatLeaseToken({ projectId: 'P1', agentId: 'A_b-c', name: 'merge-deploy' });
    expect(t).toBe('lease:P1:A_b-c:merge-deploy');
    expect(parseLeaseToken(t)).toEqual({ projectId: 'P1', agentId: 'A_b-c', name: 'merge-deploy' });
    for (const bad of [
      'a1b2c3d4e5f6',
      '',
      undefined,
      null,
      'lease:P1:A',
      'lease:P1:A:Bad Name',
      'lease:P1:A:UPPER',
      'lease::A:x',
      'xlease:P:A:n',
    ]) {
      expect(parseLeaseToken(bad), String(bad)).toBeNull();
    }
  });

  it('clampLeaseTtl: 10..7200, default 1800 on junk', () => {
    expect(clampLeaseTtl(1)).toBe(10);
    expect(clampLeaseTtl(60)).toBe(60);
    expect(clampLeaseTtl(99999)).toBe(7200);
    expect(clampLeaseTtl('90')).toBe(90);
    expect(clampLeaseTtl(12.9)).toBe(12);
    for (const junk of ['abc', undefined, NaN, Infinity]) expect(clampLeaseTtl(junk), String(junk)).toBe(1800);
  });

  it('renewRetryMs: backoff, Retry-After, never past half of the lease time left', () => {
    const at = (o) => renewRetryMs({ failures: 1, leftMs: 180000, ...o });
    expect([1, 2, 3, 4, 5, 9].map((failures) => at({ failures }))).toEqual([5000, 10000, 20000, 40000, 60000, 60000]);
    expect(at({ retryAfter: '30' })).toBe(30000);
    expect(at({ retryAfter: '1' })).toBe(5000);
    expect(at({ retryAfter: 'Thu, 01 Jan 2026 00:00:20 GMT', now: Date.parse('2026-01-01T00:00:00Z') })).toBe(20000);
    expect(at({ retryAfter: 'junk' })).toBe(5000);
    expect(at({ retryAfter: '3600' })).toBe(90000);
    expect(at({ retryAfter: '3600', leftMs: 1000 })).toBe(1000);
    expect(at({ retryAfter: '3600', leftMs: -5 })).toBe(60000);
  });

  it('describeLeaseHolder / describeLeaseQueue / describeLeaseBusy', () => {
    expect(describeLeaseHolder(null)).toBe('nobody');
    const holder = {
      agentId: 'A',
      agent: { name: 'alice' },
      taskKey: 'AWM-1',
      note: 'T',
      acquiredAt: '2026-01-01T00:00:00Z',
      expiresAt: '2026-01-01T00:30:00Z',
    };
    expect(describeLeaseHolder(holder)).toBe(
      'agent=alice task=AWM-1 note=T since=2026-01-01T00:00:00Z expires=2026-01-01T00:30:00Z',
    );
    expect(describeLeaseHolder({ agentId: 'B', acquiredAt: 's', expiresAt: 'e' })).toBe('agent=B since=s expires=e');
    expect(describeLeaseQueue([])).toBe('empty');
    expect(describeLeaseQueue(undefined)).toBe('empty');
    expect(
      describeLeaseQueue([
        { position: 1, agentId: 'B', taskKey: 'AWM-2', enqueuedAt: 'x' },
        { position: 2, agent: { name: 'carol' }, enqueuedAt: 'y' },
      ]),
    ).toBe('1. B task=AWM-2 since=x; 2. carol since=y');
    const msg = describeLeaseBusy({ name: 'merge-deploy', holder, queue: [{}, {}] }, 2, 5);
    expect(msg).toContain('not acquired within 5s');
    expect(msg).toContain('agent=alice');
    expect(msg).toContain('queue position 2 of 2');
    expect(msg).toContain('within 180s');
    expect(describeLeaseBusy({ name: 'n', holder: null, queue: [] }, 0, 1)).toContain('not queued');
  });
});

// --- awm-lock.mjs lease mode against a fake AWM REST server ---

const PID = 'PROJ1';
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** A tiny in-memory AWM: agents A / B in project PROJ1, one lease holder, a request log. */
function startFake() {
  const fake = {
    requests: [],
    holder: null,
    queue: [],
    leases404: false,
    park404: false,
    acquire502: 0,
    leases502: false,
    all502: false,
    acquireDelayMs: 200,
    fail: [], // {status, headers?} answers for the next renew / release calls
    oldBoard: false, // ignores `acquiredAt`
    port: 0,
    server: null,
  };
  const stateOf = () => ({ name: 'merge-deploy', holder: fake.holder, queue: fake.queue });
  const mkHolder = (agentId, body = {}) => ({
    agentId,
    agent: { name: `agent-${agentId}` },
    taskKey: body.taskId || null,
    note: body.note || null,
    acquiredAt: '2026-01-01T00:00:00Z',
    expiresAt: '2026-01-01T00:30:00Z',
    ttlSeconds: body.ttlSeconds || 1800,
  });
  fake.server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      const agent = req.headers['x-awm-agent-id'];
      fake.requests.push({ method: req.method, path: req.url, body, agent });
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (fake.all502) return send(502, { error: 'bad gateway' });
      if (req.url.endsWith('/park')) return send(fake.park404 ? 404 : 200, {});
      const am = /^\/api\/agents\/([^/]+)$/.exec(req.url);
      if (req.method === 'GET' && am)
        return am[1] === 'GHOST' ? send(404, { error: 'agent not found' }) : send(200, { id: am[1], projectId: PID });
      if (req.method === 'GET' && req.url === `/api/projects/${PID}/leases` && fake.leases502)
        return send(502, { error: 'bad gateway' });
      if (req.method === 'GET' && req.url === `/api/projects/${PID}/leases`)
        return fake.leases404
          ? send(404, { error: 'not found' })
          : send(200, { leases: fake.holder ? [stateOf()] : [] });
      const lm = new RegExp(`^/api/projects/${PID}/leases/([^/]+)/(acquire|renew|release)$`).exec(req.url);
      if (req.method === 'POST' && lm) {
        const mine = fake.holder && fake.holder.agentId === agent;
        if (lm[2] === 'acquire') {
          if (fake.acquire502 > 0) {
            fake.acquire502--;
            return send(502, { error: 'bad gateway' });
          }
          if (!fake.holder || mine) {
            fake.holder = mkHolder(agent, body);
            return send(200, { acquired: true, state: stateOf(), position: 0 });
          }
          return setTimeout(
            () =>
              send(200, {
                acquired: false,
                state: { ...stateOf(), queue: [{ position: 1, agentId: agent, enqueuedAt: 'x' }] },
                position: 1,
              }),
            fake.acquireDelayMs,
          );
        }
        const f = fake.fail.shift();
        if (f) {
          res.writeHead(f.status, { 'content-type': 'application/json', ...f.headers });
          return res.end('{"error":"injected"}');
        }
        if (body?.acquiredAt && !fake.oldBoard && !(mine && fake.holder.acquiredAt === body.acquiredAt))
          return send(409, { error: 'the acquisition ended' });
        if (lm[2] === 'renew') {
          if (!mine) return send(409, { error: 'lease not held by you' });
          fake.holder = { ...fake.holder, ttlSeconds: body.ttlSeconds || fake.holder.ttlSeconds };
          return send(200, { state: stateOf() });
        }
        if (mine) fake.holder = null;
        return send(200, { released: Boolean(mine), state: stateOf() });
      }
      send(404, { error: 'not found' });
    });
  });
  return new Promise((r) =>
    fake.server.listen(0, '127.0.0.1', () => ((fake.port = fake.server.address().port), r(fake))),
  );
}

describe('awm-lock.mjs lease mode (fake AWM server)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'awm-lock-lease-'));
  let fake;
  let url;

  beforeAll(async () => {
    fake = await startFake();
    url = `http://127.0.0.1:${fake.port}`;
  });
  afterAll(async () => {
    await new Promise((r) => fake.server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  /** Async child run (the fake lives in this process). */
  function runL(args, { awmUrl = url, env = {}, onChild } = {}) {
    return new Promise((resolve) => {
      const e = { ...process.env, AWM_URL: awmUrl, AWM_HOME: dir, AWM_LOCK_RETRY_MS: '0', ...env };
      for (const k of ['AWM_MCP_URL', 'AWM_TOKEN', 'AWM_AGENT_ID', 'AWM_AGENT_SECRET']) if (!(k in env)) delete e[k];
      const child = spawn(...argv(SCRIPT, ...args), { env: e, cwd: dir });
      if (onChild) onChild(child);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  }
  const reset = () => {
    fake.requests.length = 0;
    fake.holder = null;
    fake.queue = [];
    fake.leases404 = false;
    fake.park404 = false;
    fake.acquire502 = 0;
    fake.leases502 = false;
    fake.all502 = false;
    fake.acquireDelayMs = 200;
    fake.fail = [];
    fake.oldBoard = false;
    rmSync(LOG, { force: true });
  };
  const posts = (action) => fake.requests.filter((r) => r.method === 'POST' && r.path.endsWith(`/${action}`));
  const LOG = join(dir, 'lock-renewer.log');
  const TOKEN = formatLeaseToken({ projectId: PID, agentId: 'A', name: 'merge-deploy' });

  it('acquire that waits keeps a lease park record until it gives up; an immediate one makes none', async () => {
    reset();
    const parks = () => fake.requests.filter((r) => r.path.endsWith('/park'));
    const free = await runL(['acquire', '--agent', 'A', '--task', 'T1']);
    expect(free.code, free.stderr).toBe(0);
    expect(parks()).toEqual([]);

    const args = ['acquire', '--agent', 'B.s3cr3t', '--task', 'T1', '--wait', '1'];
    const r = await runL(args);
    expect(r.code).toBe(3);
    expect(parks().map((p) => [p.method, p.path])).toEqual([
      ['PUT', '/api/agents/B/park'],
      ['DELETE', '/api/agents/B/park'],
    ]);
    expect(parks()[0].body).toMatchObject({ taskId: 'T1', kind: 'lease', target: 'lease merge-deploy' });
    expect(parks()[0].body.deadline.endsWith('Z')).toBe(true);
    expect(JSON.stringify(parks()[0].body) + r.stdout + r.stderr).not.toContain('s3cr3t');

    // an old board: the same exit and output, one more line
    fake.park404 = true;
    fake.requests.length = 0;
    const old = await runL(args);
    expect(old.code).toBe(3);
    expect(old.stderr).toContain('no park record');
    expect(parks().map((p) => p.method)).toEqual(['PUT']);

    // inside a live wait of the same agent: its record stays
    mkdirSync(join(dir, 'sessions'), { recursive: true });
    writeFileSync(join(dir, 'sessions', 'B.wait'), String(process.pid));
    fake.requests.length = 0;
    expect((await runL(args)).code).toBe(3);
    expect(parks()).toEqual([]);
    rmSync(join(dir, 'sessions', 'B.wait'));
  });

  /** An acquire of agent A queued behind B, resolved once its park record is on the board. */
  async function parkedAcquire() {
    reset();
    fake.holder = { agentId: 'B', acquiredAt: 'a', expiresAt: 'b', ttlSeconds: 60 };
    let child;
    const done = runL(['acquire', '--agent', 'A', '--task', 'T1', '--wait', '20'], { onChild: (c) => (child = c) });
    for (let i = 0; i < 200 && !fake.requests.some((r) => r.method === 'PUT'); i++) await sleepMs(50);
    return { child, done };
  }
  const parkMethods = () => fake.requests.filter((r) => r.path.endsWith('/park')).map((r) => r.method);

  it('removes the lease park record when it acquires after waiting', async () => {
    const { done } = await parkedAcquire();
    fake.holder = null;
    const r = await done;
    expect(r.code, r.stderr).toBe(0);
    expect(parkMethods()).toEqual(['PUT', 'DELETE']);
  }, 30000);

  it.runIf(process.platform !== 'win32')(
    'removes the lease park record and leaves the queue on SIGTERM',
    async () => {
      const { child, done } = await parkedAcquire();
      child.kill('SIGTERM');
      expect((await done).code).toBe(130);
      expect(parkMethods()).toEqual(['PUT', 'DELETE']);
      expect(posts('release')).toHaveLength(1);
    },
    30000,
  );

  it('acquire: lease token, wait body, agent header, then release frees it', async () => {
    reset();
    const a = await runL(['acquire', '--agent', 'A', '--task', 'AWM-1', '--owner', 'T', '--ttl', '60', '--json']);
    expect(a.code, a.stderr).toBe(0);
    const held = JSON.parse(a.stdout);
    expect(held).toMatchObject({
      held: true,
      mode: 'lease',
      projectId: PID,
      agentId: 'A',
      name: 'merge-deploy',
      token: TOKEN,
    });
    const [req] = posts('acquire');
    expect(req.agent).toBe('A');
    expect(req.path).toBe(`/api/projects/${PID}/leases/merge-deploy/acquire`);
    expect(req.body).toMatchObject({ wait: true, ttlSeconds: 60, taskId: 'AWM-1', note: 'T' });
    expect(req.body.timeoutSec).toBeGreaterThan(0);
    expect(req.body.timeoutSec).toBeLessThanOrEqual(120);

    const rel = await runL(['release', '--token', held.token]);
    expect(rel.code, rel.stderr).toBe(0);
    expect(rel.stdout).toContain('released lease merge-deploy');
    expect(fake.holder).toBeNull();
    expect(posts('release')[0].agent).toBe('A');
  }, 15000);

  it('busy lease: acquire --wait 1 exits 3 naming the holder and 180s, stays queued (no release)', async () => {
    reset();
    fake.holder = {
      agentId: 'B',
      agent: { name: 'bob' },
      taskKey: 'AWM-9',
      acquiredAt: 'a',
      expiresAt: 'b',
      ttlSeconds: 60,
    };
    const r = await runL(['acquire', '--agent', 'A', '--wait', '1']);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('agent=bob');
    expect(r.stderr).toContain('180s');
    expect(posts('acquire').length).toBeGreaterThanOrEqual(1);
    expect(posts('release')).toHaveLength(0);
  }, 15000);

  it('renew: sends ttlSeconds, 409 -> exit 3, file-style token -> exit 1', async () => {
    reset();
    fake.holder = { agentId: 'A', agent: { name: 'a' }, acquiredAt: 'a', expiresAt: 'b', ttlSeconds: 60 };
    const ok = await runL(['renew', '--token', TOKEN, '--ttl', '90', '--json']);
    expect(ok.code, ok.stderr).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ renewed: true, mode: 'lease', ttl: 90 });
    expect(posts('renew')[0].body).toEqual({ ttlSeconds: 90 });
    expect(posts('renew')[0].agent).toBe('A');

    fake.holder = null;
    const lost = await runL(['renew', '--token', TOKEN]);
    expect(lost.code).toBe(3);

    const file = await runL(['renew', '--token', 'a1b2c3d4e5f6']);
    expect(file.code).toBe(1);
    expect(file.stderr).toContain('not renewable');
  }, 15000);

  it('release: released false -> exit 3', async () => {
    reset();
    const r = await runL(['release', '--token', TOKEN]);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('not held by token');
    expect(posts('release')).toHaveLength(1);
  });

  /** A renewer's requests arrive after `hold` returned: wait for them. */
  async function until(pred) {
    for (let i = 0; i < 300 && !pred(); i++) await sleepMs(50);
    expect(pred()).toBe(true);
  }
  const mine = () => ({ agentId: 'A', agent: { name: 'a' }, acquiredAt: 'first', expiresAt: 'b', ttlSeconds: 1800 });
  const holdEnv = { AWM_LOCK_HOLD_MS: '100' };
  const sleeper = () => spawn('sleep', ['30'], { stdio: 'ignore' });
  const hold = (pid) =>
    runL(['hold', '--agent', 'A', '--token', TOKEN, '--pid', String(pid), '--json'], { env: holdEnv });

  it('hold: renews process-bound while the pid lives, releases after it exits', async () => {
    reset();
    fake.holder = mine();
    const p = sleeper();
    try {
      const r = await hold(p.pid);
      expect(r.code, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout)).toMatchObject({ holding: true, pid: p.pid });
      expect(posts('renew')[0]).toMatchObject({
        agent: 'A',
        body: { ttlSeconds: 180, processBound: true, acquiredAt: 'first' },
      });
      await until(() => posts('renew').length >= 3);
      expect(posts('release')).toHaveLength(0);
    } finally {
      p.kill('SIGKILL');
    }
    await until(() => posts('release').length === 1);
    expect(posts('release')[0].body).toEqual({ acquiredAt: 'first' });
    expect(fake.holder).toBeNull();
    expect(existsSync(LOG)).toBe(false);
  }, 20000);

  it('hold: the renewer stops on 409 and leaves a later acquisition alone', async () => {
    for (const lost of [null, { ...mine(), acquiredAt: 'second' }]) {
      reset();
      fake.holder = mine();
      const p = sleeper();
      try {
        expect((await hold(p.pid)).code).toBe(0);
        fake.holder = lost;
        const seen = posts('renew').length;
        await until(() => posts('renew').length > seen);
        await sleepMs(500);
        const after = posts('renew').length;
        await sleepMs(500);
        expect(posts('renew')).toHaveLength(after);
        expect(readFileSync(LOG, 'utf8')).toContain('lease lost while the process runs');
        expect(fake.holder?.ttlSeconds).toBe(lost?.ttlSeconds); // a later acquisition is not renewed
      } finally {
        p.kill('SIGKILL');
      }
      await sleepMs(500);
      expect(posts('release')).toHaveLength(0);
    }
  }, 30000);

  it('hold: a pid that exits after the lease was acquired again releases nothing, also on an older board', async () => {
    reset();
    fake.oldBoard = true;
    fake.holder = mine();
    const p = sleeper();
    const child = runL(['hold', '--agent', 'A', '--token', TOKEN, '--pid', String(p.pid)], {
      env: { AWM_LOCK_HOLD_MS: '3000' },
    });
    expect((await child).code).toBe(0);
    const later = { ...mine(), acquiredAt: 'second' };
    fake.holder = later;
    const seen = fake.requests.length;
    p.kill('SIGKILL');
    await until(() => fake.requests.length > seen);
    await sleepMs(500);
    expect(posts('release')).toHaveLength(0);
    expect(posts('renew')).toHaveLength(1);
    expect(fake.holder).toBe(later);
  }, 20000);

  it('hold: 429 / 408 / 403 on a renewal and on the release are retried and logged', async () => {
    reset();
    fake.holder = mine();
    const p = sleeper();
    try {
      expect((await hold(p.pid)).code).toBe(0);
      const seen = posts('renew').length;
      fake.fail = [{ status: 429, headers: { 'retry-after': '7' } }];
      await until(() => existsSync(LOG));
      expect(readFileSync(LOG, 'utf8')).toMatch(/renewal failed \(1 in a row\), retry in 7s: .*HTTP 429: injected/);
      await until(() => posts('renew').length > seen + 1);
      await until(() => readFileSync(LOG, 'utf8').includes('renewed again after 1 failed'));
      fake.fail = [{ status: 408 }];
      await until(() => /retry in 5s: .*HTTP 408/.test(readFileSync(LOG, 'utf8')));
    } finally {
      p.kill('SIGKILL');
    }
    fake.fail = [{ status: 403 }];
    await until(() => /release failed .*HTTP 403/.test(readFileSync(LOG, 'utf8')));
    await until(() => fake.holder === null);
  }, 60000);

  it('hold fails loudly: dead pid, lost lease, file token, no pid', async () => {
    reset();
    const dead = spawnSync('true').pid;
    expect((await hold(dead)).stderr).toContain('no such process');
    expect((await hold(process.pid)).code).toBe(3);
    const file = await runL(['hold', '--token', 'a1b2c3', '--pid', '1']);
    expect(file.code).toBe(1);
    expect(file.stderr).toContain('flock');
    expect((await runL(['hold', '--token', TOKEN])).code).toBe(1);
  }, 15000);

  it('status: age and the caller place (holder, queued, not queued)', async () => {
    reset();
    fake.holder = { ...mine(), acquiredAt: new Date(Date.now() - 185000).toISOString(), taskKey: 'AWM-9' };
    const own = await runL(['status', '--agent', 'A']);
    expect(own.stdout).toMatch(/task=AWM-9 .*age=3m0\ds\nyou: holder/);
    expect((await runL(['status', '--agent', 'C'])).stdout).toContain('you: not queued');
    fake.queue = ['B', 'C'].map((agentId, i) => ({ position: i + 1, agentId, enqueuedAt: 'x' }));
    const queued = await runL(['status', '--agent', 'C']);
    expect(queued.stdout).toContain('queue (2): ');
    expect(queued.stdout).toContain('you: queue position 2 of 2');
  }, 15000);

  it('status prints the holder (and queue when there is one)', async () => {
    reset();
    const free = await runL(['status', '--agent', 'A']);
    expect(free.code, free.stderr).toBe(0);
    expect(free.stdout).toContain('free lease merge-deploy');
    fake.holder = {
      agentId: 'B',
      agent: { name: 'bob' },
      taskKey: 'AWM-9',
      acquiredAt: 'a',
      expiresAt: 'b',
      ttlSeconds: 60,
    };
    const held = await runL(['status', '--agent', 'A']);
    expect(held.stdout).toContain('held lease merge-deploy by agent=bob task=AWM-9');
    const json = JSON.parse((await runL(['status', '--agent', 'A', '--json'])).stdout);
    expect(json).toMatchObject({ mode: 'lease', free: false, queue: [] });
    expect(json.holder.agentId).toBe('B');
  }, 15000);

  it('bad --name exits 1; unknown agent exits 2 without falling back', async () => {
    reset();
    const bad = await runL(['acquire', '--agent', 'A', '--name', 'Bad Name']);
    expect(bad.code).toBe(1);
    expect(fake.requests).toHaveLength(0);
    const ghost = await runL(['acquire', '--agent', 'GHOST']);
    expect(ghost.code).toBe(2);
    expect(ghost.stderr).toContain('unknown agent GHOST');
    expect(ghost.stderr).not.toContain('falling back');
  });

  it('SIGINT while queued sends a release POST and exits 130', async () => {
    reset();
    fake.holder = { agentId: 'B', agent: { name: 'bob' }, acquiredAt: 'a', expiresAt: 'b', ttlSeconds: 60 };
    let child;
    const done = runL(['acquire', '--agent', 'A', '--wait', '30'], { onChild: (c) => (child = c) });
    for (let i = 0; i < 100 && !posts('acquire').length; i++) await sleepMs(50);
    expect(posts('acquire').length).toBeGreaterThanOrEqual(1);
    child.kill('SIGINT');
    const r = await done;
    expect(r.code).toBe(130);
    expect(posts('release')).toHaveLength(1);
    expect(posts('release')[0].agent).toBe('A');
  }, 15000);

  it('a 502 burst on the acquire after the board answered: retried, then granted, no file lock', async () => {
    reset();
    fake.acquire502 = 2;
    const r = await runL(['acquire', '--agent', 'A', '--ttl', '60', '--json'], { env: { AWM_LOCK_RETRY_MS: '1000' } });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).not.toContain('falling back');
    const held = JSON.parse(r.stdout);
    expect(held).toMatchObject({ held: true, mode: 'lease', token: TOKEN });
    expect(posts('acquire')).toHaveLength(3);
    expect((await runL(['release', '--token', held.token])).code).toBe(0);
  }, 15000);

  it('the board answers, then only 502: acquire --wait 3 exits 3 naming the 502, no file lock', async () => {
    reset();
    fake.acquire502 = Number.POSITIVE_INFINITY;
    const r = await runL(['acquire', '--agent', 'A', '--wait', '3'], { env: { AWM_LOCK_RETRY_MS: '1000' } });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('502');
    expect(r.stderr).toContain('not acquired within 3s');
    expect(r.stderr).not.toContain('falling back');
    expect(r.stdout).not.toContain('held');
  }, 15000);

  it('status after the board answered, then 502: exit 2, no file lock', async () => {
    reset();
    fake.leases502 = true;
    const r = await runL(['status', '--agent', 'A'], { env: { AWM_LOCK_RETRY_MS: '1000' } });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('502');
    expect(r.stderr).not.toContain('falling back');
  }, 15000);

  describe.skipIf(!hasFlock)('fallback to the file lock', () => {
    const fileLock = join(dir, 'fb.lock');

    it('a board that never answers (502 from the start): acquire falls back to the file lock after the retry window', async () => {
      reset();
      fake.all502 = true;
      const lock = join(dir, 'never.lock');
      const a = await runL(['acquire', '--agent', 'A', '--lock', lock, '--ttl', '60', '--json'], {
        env: { AWM_LOCK_RETRY_MS: '1000' },
      });
      expect(a.code, a.stderr).toBe(0);
      expect(a.stderr).toContain('unreachable for');
      expect(a.stderr).toContain('falling back');
      const held = JSON.parse(a.stdout);
      expect(held).toMatchObject({ held: true, mode: 'file', lock });
      expect((await runL(['release', '--lock', lock, '--token', held.token])).code).toBe(0);
    }, 20000);

    it('a board without leases (404): acquire warns, uses the file lock, release by its token', async () => {
      reset();
      fake.leases404 = true;
      const a = await runL(['acquire', '--agent', 'A', '--lock', fileLock, '--ttl', '60', '--json']);
      expect(a.code, a.stderr).toBe(0);
      expect(a.stderr).toContain('falling back');
      const held = JSON.parse(a.stdout);
      expect(held).toMatchObject({ held: true, mode: 'file', lock: fileLock });
      expect(posts('acquire')).toHaveLength(0);
      const rel = await runL(['release', '--lock', fileLock, '--token', held.token]);
      expect(rel.code, rel.stderr).toBe(0);
      expect(rel.stdout).toContain('released');
    }, 20000);

    it('an unreachable board: status falls back to the file lock', async () => {
      const closed = createServer();
      await new Promise((r) => closed.listen(0, '127.0.0.1', r));
      const port = closed.address().port;
      await new Promise((r) => closed.close(r));
      const r = await runL(['status', '--agent', 'A', '--lock', fileLock, '--json'], {
        awmUrl: `http://127.0.0.1:${port}`,
      });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toContain('falling back');
      expect(JSON.parse(r.stdout)).toMatchObject({ mode: 'file', lock: fileLock, free: true });
    }, 15000);

    it('--local uses the file lock without contacting the server', async () => {
      reset();
      const a = await runL(['acquire', '--agent', 'A', '--local', '--lock', fileLock, '--json']);
      expect(a.code, a.stderr).toBe(0);
      const held = JSON.parse(a.stdout);
      expect(held.mode).toBe('file');
      const s = await runL(['status', '--agent', 'A', '--local', '--lock', fileLock]);
      expect(s.stdout).toContain(`held ${fileLock}`);
      const rel = await runL(['release', '--lock', fileLock, '--token', held.token]);
      expect(rel.code, rel.stderr).toBe(0);
      expect(fake.requests).toHaveLength(0);
    }, 20000);
  });
});

describe('need / acquire --if-needed', () => {
  let dir;
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
    if (r.status !== 0) throw new Error(r.stderr);
  };
  const put = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = (path, text) => {
    put(path, text);
    git('add', '-A');
    git('commit', '-qm', path);
  };
  /** A fresh branch off `main` for one case. */
  const branch = (name) => git('checkout', '-qB', name, 'main');
  const run = (...args) =>
    spawnSync(...argv(SCRIPT, ...args), {
      cwd: dir,
      encoding: 'utf8',
      // No agent and a dead board: nothing here may talk to a real one.
      env: { ...process.env, AWM_AGENT_ID: '', AWM_MCP_URL: 'http://127.0.0.1:9/mcp', AWM_HOME: join(dir, '.git') },
    });
  const need = (...args) => run('need', '--base', 'main', ...args);
  const config = JSON.stringify({
    numberedPaths: ['migrations/**', 'plugin.json'],
    numberedLinePatterns: [{ file: 'src/consts.js', pattern: 'PROTOCOL_VERSION' }],
  });

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'awm-need-'));
    git('init', '-qb', 'main');
    put('src/consts.js', 'const PROTOCOL_VERSION = 1;\nconst other = 1;\n');
    commit('.claude/awm.json', config);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('no lease for a branch without a numbered path or line, also after main took a number', () => {
    branch('plain');
    commit('src/consts.js', 'const PROTOCOL_VERSION = 1;\nconst other = 2;\n');
    git('checkout', '-q', 'main');
    commit('migrations/0001.sql', 'x');
    git('checkout', '-q', 'plain');
    const r = need();
    expect(r.stdout).toContain('no lease needed');
    expect(r.status).toBe(0);
  });

  it('lease needed (exit 10) with the files and lines', () => {
    branch('numbered');
    put('migrations/0002.sql', 'x');
    commit('src/consts.js', 'const PROTOCOL_VERSION = 2;\nconst other = 1;\n');
    const r = need('--json');
    expect(r.status).toBe(10);
    expect(JSON.parse(r.stdout)).toEqual({
      needed: true,
      base: 'main',
      reasons: ['migrations/0002.sql', 'src/consts.js: -const PROTOCOL_VERSION = 1;'],
    });
  });

  it('a moved numbered file counts', () => {
    branch('moved');
    commit('plugin.json', '{}');
    git('checkout', '-qb', 'moved-2');
    git('mv', 'plugin.json', 'renamed.json');
    git('commit', '-qm', 'mv');
    expect(run('need', '--base', 'moved').stdout).toContain('plugin.json');
  });

  it('without numberedPaths the lease is always needed; a broken value or base cannot tell (exit 2)', () => {
    branch('unconfigured');
    put('.claude/awm.json', '{}');
    expect(need().status).toBe(10);
    put('.claude/awm.json', '{"numberedPaths": "migrations/**"}');
    expect(need().status).toBe(2);
    put('.claude/awm.json', config);
    expect(run('need', '--base', 'nope').status).toBe(2);
    expect(run('need').status).toBe(2); // no origin here
  });

  it.skipIf(!hasFlock)('acquire --if-needed: no queue when not needed, else as acquire', () => {
    const lock = join(dir, '.git', 'if-needed.lock');
    const acquire = () => run('acquire', '--if-needed', '--base', 'main', '--local', '--lock', lock, '--json');
    branch('free');
    commit('a.txt', 'a');
    const free = acquire();
    expect(free.status).toBe(0);
    expect(JSON.parse(free.stdout)).toMatchObject({ needed: false });
    expect(existsSync(lock) || existsSync(`${lock}.queue`)).toBe(false);

    commit('migrations/0003.sql', 'x');
    const held = acquire();
    expect(held.status).toBe(0);
    const { token } = JSON.parse(held.stdout);
    expect(run('release', '--token', token, '--lock', lock).status).toBe(0);
  });
});
