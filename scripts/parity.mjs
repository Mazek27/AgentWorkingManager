#!/usr/bin/env node
// Black-box API suite (packages/parity): runs the scenarios against a spawned server on a temp database and prints the
// failing scenarios per checklist line. The golden files were first recorded from the Node server (removed in AWM-771).
//   node scripts/parity.mjs                          the Rust build: target/release/awm, else target/debug/awm
//   node scripts/parity.mjs --target <binary> [..]   a binary (or command) that takes `serve --host --port --token --no-push` and AWM_DATABASE_URL
//   node scripts/parity.mjs --record                 rewrite the golden files from the target (a deliberate API change only)
// The database is PostgreSQL (pg.ts): without AWM_TEST_DATABASE_URL the runner starts itself again through
// scripts/pg-test.mjs, which needs Docker.
//   node scripts/parity.mjs --load <args>            the load generator (packages/parity/load.ts) instead of the scenarios
// Anything else is passed on to vitest (e.g. a file filter such as `rest-b-tasks`).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseParityArgs } from './parity-args.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const env = { ...process.env };
const { target, load, record, rest } = parseParityArgs(args);
if (target !== undefined) env.AWM_PARITY_TARGET = existsSync(target) ? resolve(target) : target; // the suite runs in packages/parity
if (record) env.AWM_PARITY_RECORD = '1';
if (!env.AWM_PARITY_TARGET) {
  const exe = process.platform === 'win32' ? 'awm.exe' : 'awm';
  env.AWM_PARITY_TARGET = ['release', 'debug'].map((p) => join(root, 'target', p, exe)).find((p) => existsSync(p));
  if (!env.AWM_PARITY_TARGET) {
    console.error(
      'parity: no target/release/awm; run `node scripts/cargo.mjs build --release -p awm-cli` or pass --target <binary>',
    );
    process.exit(2);
  }
}
if (!env.AWM_TEST_DATABASE_URL) {
  const self = [join(root, 'scripts', 'pg-test.mjs'), '--', process.execPath, fileURLToPath(import.meta.url), ...args];
  process.exit(spawnSync(process.execPath, self, { stdio: 'inherit' }).status ?? 1);
}
const cmd = load ? ['tsx', 'load.ts'] : ['vitest', 'run'];
const r = spawnSync('pnpm', ['--filter', '@awm/parity', 'exec', ...cmd, ...rest], { cwd: root, env, stdio: 'inherit' });
process.exit(r.status ?? 1);
