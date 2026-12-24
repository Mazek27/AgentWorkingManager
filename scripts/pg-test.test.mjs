// Needs Docker with the PostgreSQL image; skipped without them.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
