// Needs Docker with the PostgreSQL image; skipped without them.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./pg-test.mjs', import.meta.url));
const image = spawnSync('docker', ['image', 'inspect', 'postgres:17-alpine'], { stdio: 'ignore' });
const skip = image.status === 0 ? false : 'no Docker or no postgres:17-alpine image';

/** Runs `js` under pg-test.mjs; `onOutput` sees the first output of the command. */
function run(js, onOutput = () => {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [script, '--', process.execPath, '-e', js]);
    let out = '';
    let err = '';
    p.stdout.once('data', () => onOutput(p));
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, name: err.match(/awm-pgtest-\S+/)?.[0] }));
  });
}

function assertRemoved(name) {
  assert.ok(name, 'the script prints the container name');
  const ps = spawnSync('docker', ['ps', '-aq', '--filter', `name=${name}`], { encoding: 'utf8' });
  assert.equal(ps.status, 0);
  assert.equal(ps.stdout, '');
}

test('passes the URL and the exit code, removes the container', { skip }, async () => {
  const r = await run('console.log(new URL(process.env.AWM_TEST_DATABASE_URL).hostname); process.exit(7)');
  assert.equal(r.code, 7);
  assert.equal(r.out.trim(), '127.0.0.1');
  assertRemoved(r.name);
});

test('SIGTERM stops the command and removes the container', { skip }, async () => {
  const r = await run('console.log(process.pid); setInterval(() => {}, 1000)', (p) => p.kill('SIGTERM'));
  assert.equal(r.code, 143);
  assert.throws(() => process.kill(Number(r.out), 0), { code: 'ESRCH' });
  assertRemoved(r.name);
});

/**
 * `node scripts/cargo.mjs <args>` with a rustup cargo that only says whether it got a database, and exits 5. The cargo
 * on PATH is a distribution's, which must not run: it ignores rust-toolchain.toml.
 */
function cargo(args, path = process.env.PATH) {
  const home = mkdtempSync(join(tmpdir(), 'awm-cargo-'));
  const [rustup, distro] = [join(home, 'bin'), join(home, 'distro')];
  const fake = '#!/bin/sh\n[ "$1" = --version ] && exit 0\necho "database: ${AWM_TEST_DATABASE_URL:-none}"\nexit 5\n';
  for (const dir of [rustup, distro]) mkdirSync(dir);
  for (const name of ['cargo', 'cc']) writeFileSync(join(rustup, name), fake, { mode: 0o755 });
  writeFileSync(join(distro, 'cargo'), '#!/bin/sh\necho distro cargo\n', { mode: 0o755 });
  const { AWM_TEST_DATABASE_URL: _, ...env } = process.env;
  const cargoScript = fileURLToPath(new URL('./cargo.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [cargoScript, ...args], {
    encoding: 'utf8',
    env: { ...env, CARGO_HOME: home, PATH: `${distro}:${path}` },
  });
  rmSync(home, { recursive: true });
  return r;
}
const noCargo = process.platform === 'win32' ? 'the fake cargo is a shell script' : false;

test('cargo.mjs starts PostgreSQL for `test` and passes the exit code', { skip: skip || noCargo }, () => {
  const r = cargo(['test', '-p', 'awm-db']);
  assert.match(r.stdout, /^database: postgres:\/\/\S+\n$/);
  assert.equal(r.status, 5);
  assertRemoved(r.stderr.match(/awm-pgtest-\S+/)?.[0]);
});

test('cargo.mjs starts no PostgreSQL for commands without database tests', { skip: noCargo }, () => {
  for (const args of [['fmt'], ['test', '-p', 'awm-db', '--no-run'], ['test', '-p', 'awm-shared']])
    assert.equal(cargo(args).stdout, 'database: none\n', args.join(' '));
});

test('cargo.mjs `test` without Docker fails and says what to do', { skip: noCargo }, () => {
  const r = cargo(['test', '-p', 'awm-db'], '/nonexistent');
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /install Docker, or set AWM_TEST_DATABASE_URL/);
});
