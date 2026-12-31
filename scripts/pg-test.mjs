#!/usr/bin/env node
// Runs a command against a throwaway PostgreSQL: starts a container (data in RAM, durability off, random port on
// 127.0.0.1), sets AWM_TEST_DATABASE_URL (and AWM_TEST_PG_CONTAINER, the container's name) for the command, removes the
// container and exits with the command's code.
//
//   node scripts/cargo.mjs test -p awm-db                    (goes through this script by itself)
//   node scripts/pg-test.mjs -- pnpm parity rest-b-tasks     (the API suite: a database per spawned server)
//
// A `kill -9` of this script leaves the container behind: `docker ps --filter name=awm-pgtest-`.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

const IMAGE = 'postgres:17-alpine';
const READY_TIMEOUT_MS = 60_000;

const args = process.argv.slice(2);
if (args[0] === '--') args.shift();
if (args.length === 0) {
  console.error('usage: node scripts/pg-test.mjs -- <command>');
  process.exit(2);
}

const name = `awm-pgtest-${process.pid}-${randomBytes(4).toString('hex')}`;
const password = randomBytes(16).toString('hex');
const docker = (a, env = process.env) => spawnSync('docker', a, { encoding: 'utf8', env });
// The command gets its own process group, so a signal reaches everything it started (cargo, the test binaries).
const group = process.platform !== 'win32';

let child;
let stoppedBy;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    stoppedBy = signal;
    if (!child?.pid) return;
    try {
      group ? process.kill(-child.pid, signal) : child.kill(signal);
    } catch {} // already gone
  });
}

async function startPostgres() {
  const started = docker(
    [
      ...['run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::5432'],
      // The tmpfs sits on the image's VOLUME path, so no anonymous volume is created.
      ...['--tmpfs', '/var/lib/postgresql/data:size=1g', '-e', 'POSTGRES_PASSWORD'],
      // Each test logs in several times, and the 4096 hash rounds of a login took 80 % of the CPU time of a debug build.
      ...['-e', 'POSTGRES_INITDB_ARGS=-c scram_iterations=1', IMAGE],
      ...['-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off', '-c', 'max_connections=300'],
    ],
    { ...process.env, POSTGRES_PASSWORD: password },
  );
  if (started.error)
    throw new Error(
      `cannot run docker (${started.error.message}): install Docker, or set AWM_TEST_DATABASE_URL to a PostgreSQL 17 server whose user may create databases`,
    );
  if (started.status !== 0) throw new Error(`docker run failed: ${started.stderr}`);
  const deadline = Date.now() + READY_TIMEOUT_MS;
  // Over TCP: the temporary server of the image's init phase listens on the unix socket only.
  while (docker(['exec', name, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', 'postgres']).status !== 0) {
    if (stoppedBy) return;
    if (Date.now() > deadline) throw new Error(`PostgreSQL not ready: ${docker(['logs', name]).stderr}`);
    await sleep(100);
  }
  const port = docker(['port', name, '5432/tcp']).stdout.trim().split(':').pop();
  return `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
}

const runCommand = (url) =>
  new Promise((resolve, reject) => {
    child = spawn(args[0], args.slice(1), {
      stdio: 'inherit',
      detached: group,
      env: { ...process.env, AWM_TEST_DATABASE_URL: url, AWM_TEST_PG_CONTAINER: name },
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(code ?? 128 + constants.signals[signal]));
  });

let code = 1;
try {
  const t = Date.now();
  const url = await startPostgres();
  await sleep(0); // lets a signal that arrived during a docker call run its handler
  if (!stoppedBy) {
    console.error(`[pg-test] ${name} ready in ${Date.now() - t} ms`);
    code = await runCommand(url);
  }
} catch (e) {
  console.error(`[pg-test] ${e.message}`);
} finally {
  const removed = docker(['rm', '-f', '-v', name]);
  if (removed.status !== 0 && !/No such container/.test(removed.stderr))
    console.error(`[pg-test] could not remove ${name}: ${removed.stderr || removed.error}`);
}
process.exit(stoppedBy ? 128 + constants.signals[stoppedBy] : code);
