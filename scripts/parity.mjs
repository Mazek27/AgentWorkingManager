#!/usr/bin/env node
// Black-box API suite (packages/parity): runs the scenarios against a spawned server on a temp database and prints the
// failing scenarios per checklist line. The golden files were first recorded from the Node server (removed in AWM-771).
//   node scripts/parity.mjs                          the Rust build: target/release/awm, else target/debug/awm
//   node scripts/parity.mjs --target <binary> [..]   a binary (or command) that takes `serve --host --port --token --db --no-push`
//   node scripts/parity.mjs --record                 rewrite the golden files from the target (a deliberate API change only)
//   node scripts/pg-test.mjs -- pnpm parity [..]     the same suite and golden files on a throwaway PostgreSQL (pg.ts)
//   node scripts/parity.mjs --load <args>            the load generator (packages/parity/load.ts) instead of the scenarios
// Anything else is passed on to vitest (e.g. a file filter such as `rest-b-tasks`).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const env = { ...process.env };
const rest = [];
let load = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--target') {
    const t = args[++i];
    env.AWM_PARITY_TARGET = existsSync(t) ? resolve(t) : t; // the suite runs in packages/parity
  } else if (args[i] === '--record') rest.push('-u');
  else if (args[i] === '--load') load = true;
  else rest.push(args[i]);
}
if (env.AWM_TEST_PG_CONTAINER && rest.includes('-u')) {
  console.error('parity: the golden files are recorded on SQLite only; drop --record');
  process.exit(2);
}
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
const cmd = load ? ['tsx', 'load.ts'] : ['vitest', 'run'];
const r = spawnSync('pnpm', ['--filter', '@awm/parity', 'exec', ...cmd, ...rest], { cwd: root, env, stdio: 'inherit' });
process.exit(r.status ?? 1);
