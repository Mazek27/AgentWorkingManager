// Tests for scripts/board-switch.mjs. Run: node --test scripts/board-switch.test.mjs
// board-switch.mjs runs as a child process against a fake `docker` first on PATH; no real docker needed.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.platform === 'win32' ? 'fake docker needs a POSIX shebang' : false;

// compose ps -a -> FAKE_PS; ps -q -> an id; inspect -> healthy; backup -> a "Backup written" line; cat <file> -> the
// bytes of FAKE_OUT; sh -c 'cat > ...' -> stdin saved to FAKE_IN; sha256sum -> hash of FAKE_IN (switch-in) or FAKE_OUT
// (FAKE_SHA overrides); import exits FAKE_IMPORT_EXIT.
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('node:fs');
const crypto = require('node:crypto');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(a) + '\\n');
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
if (a[0] === 'inspect') { process.stdout.write('healthy'); process.exit(0); }
if (a[0] !== 'compose') process.exit(0);
if (a.includes('ps') && a.includes('-q')) { process.stdout.write('abc123\\n'); process.exit(0); }
if (a.includes('ps')) { process.stdout.write(process.env.FAKE_PS ?? ''); process.exit(0); }
if (a.includes('backup')) { process.stdout.write('Backup written: /data/backups/switch-out.dump (1 KB; 2 projects, 5 tasks)\\n'); process.exit(0); }
if (a.includes('import')) { process.stdout.write('Restored the database\\n'); process.exit(Number(process.env.FAKE_IMPORT_EXIT ?? 0)); }
if (a.includes('sha256sum')) {
  const p = a[a.length - 1];
  process.stdout.write((process.env.FAKE_SHA || sha(p.includes('switch-in') ? process.env.FAKE_IN : process.env.FAKE_OUT)) + '  ' + p + '\\n');
  process.exit(0);
}
if (a.includes('cat')) { process.stdout.write(fs.readFileSync(process.env.FAKE_OUT)); process.exit(0); }
if (a.includes('sh')) {
  const chunks = [];
  process.stdin.on('data', (d) => chunks.push(d)).on('end', () => { fs.writeFileSync(process.env.FAKE_IN, Buffer.concat(chunks)); process.exit(0); });
  return;
}
process.exit(0);
`;

const RUNNING_BLUE = JSON.stringify([
  { Service: 'awm-blue', State: 'running', Health: 'healthy' },
  { Service: 'awm-green', State: 'exited', Health: '' },
  { Service: 'proxy', State: 'running', Health: '' },
]);

let tmp;
let logFile;
let fakeOut;
let fakeIn;
let server;
let healthPort;

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'awm-switch-test-'));
  mkdirSync(join(tmp, 'bin'));
  const p = join(tmp, 'bin', 'docker');
  writeFileSync(p, FAKE_DOCKER);
  chmodSync(p, 0o755);
  logFile = join(tmp, 'docker.log');
  fakeOut = join(tmp, 'volume-out.dump');
  fakeIn = join(tmp, 'volume-in.dump');
  writeFileSync(fakeOut, Buffer.from('PGDMP fake board bytes ÿ\u0000\u0001'));
  server = createServer((_req, res) => res.end('{"status":"ok"}'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  healthPort = String(server.address().port);
});

after(() => {
  server?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

/** Runs board-switch.mjs with the fake docker (async: the health server answers in this process). */
function run(args, env = {}) {
  rmSync(logFile, { force: true });
  rmSync(fakeIn, { force: true });
  const e = {
    ...process.env,
    PATH: `${join(tmp, 'bin')}${delimiter}${process.env.PATH}`,
    FAKE_LOG: logFile,
    FAKE_OUT: fakeOut,
    FAKE_IN: fakeIn,
    AWM_PORT: healthPort,
    ...env,
  };
  for (const k of ['FAKE_PS', 'FAKE_SHA', 'FAKE_IMPORT_EXIT']) if (!(k in env)) delete e[k];
  return new Promise((res) => {
    const child = spawn(process.execPath, ['scripts/board-switch.mjs', ...args], {
      cwd: root,
      env: e,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => {
      const calls = existsSync(logFile)
        ? readFileSync(logFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [];
      res({ status, stdout, stderr, calls });
    });
  });
}

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const has = (calls, ...words) => calls.some((c) => words.every((w) => c.includes(w)));
const freshDir = (name) => {
  const d = join(tmp, name);
  rmSync(d, { recursive: true, force: true });
  return d;
};

test('usage errors exit 2', { skip }, async () => {
  assert.equal((await run([])).status, 2);
  assert.equal((await run(['leave'])).status, 2);
  assert.equal((await run(['arrive', '--to'])).status, 2);
  assert.equal((await run(['leave', '--to', tmp, '--db', 'x'])).status, 2);
  assert.equal((await run(['leave', '--to', tmp, '--native', '-p', 'x'])).status, 2);
});

test('leave --dry-run runs no mutating docker command and writes nothing', { skip }, async () => {
  const dir = freshDir('dry');
  const r = await run(['leave', '--to', dir, '--dry-run'], { FAKE_PS: RUNNING_BLUE });
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    r.stdout,
    /\(dry-run\) docker compose exec -T awm-blue awm backup --out \/data\/backups\/switch-out\.dump --force/,
  );
  assert.ok(!has(r.calls, 'backup'), JSON.stringify(r.calls));
  assert.ok(!existsSync(dir));
});

test('leave copies the backup out byte for byte, writes the sidecar and keeps the previous file', {
  skip,
}, async () => {
  const dir = freshDir('out');
  const r1 = await run(['leave', '--to', dir, '-p', 'awmtest'], { FAKE_PS: RUNNING_BLUE });
  assert.equal(r1.status, 0, r1.stderr);
  assert.ok(has(r1.calls, '-p', 'awmtest', 'exec', 'awm-blue', 'backup'));
  const bytes = readFileSync(fakeOut);
  assert.deepEqual(readFileSync(join(dir, 'awm.dump')), bytes);
  const s = JSON.parse(readFileSync(join(dir, 'awm-switch.json'), 'utf8'));
  assert.equal(s.sha256, sha(bytes));
  assert.equal(s.bytes, bytes.length);
  assert.equal(s.projects, 2);
  assert.equal(s.tasks, 5);
  assert.equal(s.mode, 'docker');
  assert.equal(s.project, 'awmtest');
  assert.ok(!existsSync(join(dir, 'awm.tmp.dump')));

  const r2 = await run(['leave', '--to', dir], { FAKE_PS: RUNNING_BLUE });
  assert.equal(r2.status, 0, r2.stderr);
  assert.deepEqual(readFileSync(join(dir, 'awm.prev.dump')), bytes);
});

test('leave with no colour running uses a one-off container', { skip }, async () => {
  const dir = freshDir('oneoff');
  const r = await run(['leave', '--to', dir], { FAKE_PS: '' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(has(r.calls, 'run', '--rm', '--entrypoint', 'awm', 'awm-blue', 'backup'));
  assert.ok(has(r.calls, 'run', '--rm', '--entrypoint', 'cat', 'awm-blue'));
  assert.ok(has(r.calls, 'up', '-d', '--wait', 'postgres'));
  assert.ok(existsSync(join(dir, 'awm.dump')));
});

test('leave refuses a copy whose checksum differs and leaves the old file alone', { skip }, async () => {
  const dir = freshDir('badcopy');
  mkdirSync(dir);
  writeFileSync(join(dir, 'awm.dump'), 'old');
  const r = await run(['leave', '--to', dir], { FAKE_PS: RUNNING_BLUE, FAKE_SHA: 'f'.repeat(64) });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /corrupt/);
  assert.equal(readFileSync(join(dir, 'awm.dump'), 'utf8'), 'old');
  assert.ok(!existsSync(join(dir, 'awm.tmp.dump')));
});

/** A switch dir as `leave` writes it, from another system. */
function switchDir(name, { badSha = false } = {}) {
  const dir = freshDir(name);
  mkdirSync(dir);
  const bytes = Buffer.from('PGDMP board from the other system');
  writeFileSync(join(dir, 'awm.dump'), bytes);
  const sidecar = {
    host: 'other-host',
    os: 'win32',
    at: '2026-10-14T10:00:00.000Z',
    mode: 'native',
    projects: 3,
    tasks: 9,
    bytes: bytes.length,
    sha256: badSha ? '0'.repeat(64) : sha(bytes),
  };
  writeFileSync(join(dir, 'awm-switch.json'), JSON.stringify(sidecar));
  return { dir, bytes };
}

test('arrive without --yes and without a terminal refuses before touching docker', { skip }, async () => {
  const { dir } = switchDir('notty');
  const r = await run(['arrive', '--from', dir], { FAKE_PS: RUNNING_BLUE });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /pass --yes/);
  assert.match(r.stdout, /other-host \(win32, native, 3 projects, 9 tasks\)/);
  assert.ok(!has(r.calls, 'stop') && !has(r.calls, 'sh') && !has(r.calls, 'import'));
});

test('arrive refuses a file that does not match its sidecar', { skip }, async () => {
  const { dir } = switchDir('mismatch', { badSha: true });
  const r = await run(['arrive', '--from', dir, '--yes'], { FAKE_PS: RUNNING_BLUE });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /does not match its sidecar/);
  assert.ok(!has(r.calls, 'stop') && !has(r.calls, 'import'));
});

test('arrive --yes copies in, stops, imports in a one-off container and starts the colour again', {
  skip,
}, async () => {
  const { dir, bytes } = switchDir('arrive');
  const r = await run(['arrive', '--from', dir, '--yes'], { FAKE_PS: RUNNING_BLUE });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(readFileSync(fakeIn), bytes);
  const order = ['sh', 'stop', 'import', 'up'].map((w) => r.calls.findIndex((c) => c.includes(w)));
  assert.ok(
    order.every((i, n) => i >= 0 && (n === 0 || i > order[n - 1])),
    JSON.stringify(r.calls),
  );
  assert.ok(
    has(
      r.calls,
      'run',
      '--rm',
      '-T',
      '--no-deps',
      '--entrypoint',
      'awm',
      'awm-blue',
      'import',
      '/data/backups/switch-in.dump',
      '--yes',
    ),
  );
  assert.ok(has(r.calls, 'up', '-d', '--no-deps', 'awm-blue'));
  assert.ok(has(r.calls, 'up', '-d', '--no-recreate', 'proxy'));
  assert.match(r.stdout, /done: the board now holds/);
});

test('arrive starts the old board again when the import fails', { skip }, async () => {
  const { dir } = switchDir('importfail');
  const r = await run(['arrive', '--from', dir, '--yes'], { FAKE_PS: RUNNING_BLUE, FAKE_IMPORT_EXIT: '1' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /import failed; starting awm-blue again/);
  assert.ok(has(r.calls, 'up', '-d', '--no-deps', 'awm-blue'));
});

test('arrive --dry-run prints the plan and changes nothing', { skip }, async () => {
  const { dir } = switchDir('arrivedry');
  const r = await run(['arrive', '--from', dir, '--dry-run'], { FAKE_PS: RUNNING_BLUE });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\(dry-run\) docker compose stop -t 40 awm-blue/);
  assert.ok(!has(r.calls, 'stop') && !has(r.calls, 'sh') && !has(r.calls, 'import') && !has(r.calls, 'up'));
});
