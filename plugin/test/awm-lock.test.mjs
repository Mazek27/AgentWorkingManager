// The merge + deploy lock helper: the pure parts (plugin/scripts/lib/lock.mjs) and plugin/scripts/awm-lock.mjs as a
// child process against a lock file in a temp folder (needs the util-linux `flock` binary; skipped without it).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_TTL_SEC, DEFAULT_WAIT_SEC, HOLDER_SCRIPT, cleanOwner, describeOwner, holderArgs, lockPaths, parseOwner } from '../scripts/lib/lock.mjs';
import { DEFAULT_LOCK } from '../scripts/lib/orchestrate.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'awm-lock.mjs');
const hasFlock = spawnSync('flock', ['--version'], { stdio: 'ignore' }).status === 0;

describe('lock.mjs (pure)', () => {
  it('holderArgs: flock -w <wait> on the lock, the holder script, owner and release files of the token', () => {
    const args = holderArgs({ lock: '/tmp/x.lock', token: 'abc', waitSec: 7, ttlSec: 60, owner: 'AWM-1\nbad' });
    expect(args.slice(0, 6)).toEqual(['-w', '7', '/tmp/x.lock', 'sh', '-c', HOLDER_SCRIPT]);
    expect(args.slice(6)).toEqual(['awm-lock', '/tmp/x.lock.owner', '/tmp/x.lock.release.abc', 'abc', '60', 'AWM-1 bad']);
    expect(holderArgs({ lock: '/l', token: 't' })).toContain(String(DEFAULT_WAIT_SEC));
    expect(holderArgs({ lock: '/l', token: 't' })).toContain(String(DEFAULT_TTL_SEC));
    expect(DEFAULT_WAIT_SEC).toBeLessThan(600);
  });

  it('the holder script never removes the lock file itself', () => {
    expect(HOLDER_SCRIPT).toContain('rm -f "$1" "$2"');
    expect(HOLDER_SCRIPT).not.toMatch(/noclobber|set -C|mkdir/);
    expect(lockPaths('/tmp/x.lock', 't')).toEqual({ owner: '/tmp/x.lock.owner', release: '/tmp/x.lock.release.t' });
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

/** Runs awm-lock.mjs and resolves {code, stdout, stderr}. */
function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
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

  it('bad usage exits 1 with the usage line', async () => {
    for (const args of [[], ['nope'], ['release'], ['acquire', '--wait', 'x'], ['acquire', '--ttl', '0'], ['status', '--bogus']]) {
      const r = await run(args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.stderr).toContain('usage: node awm-lock.mjs acquire');
    }
  });

  it('defaults to the shared merge + deploy lock', () => {
    expect(DEFAULT_LOCK).toBe('/tmp/awm-merge-deploy.lock');
  });
});
