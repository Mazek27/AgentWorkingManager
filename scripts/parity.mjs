#!/usr/bin/env node
// Black-box parity suite (packages/server/parity): runs the same scenarios against a spawned server and prints the
// failing scenarios per checklist line.
//   node scripts/parity.mjs                          the built Node server (needs `pnpm build`)
//   node scripts/parity.mjs --target <binary> [..]   a binary (or command) that takes `serve --host --port --token --db --no-push`
//   node scripts/parity.mjs --record                 rewrite the golden files from the target (Node only!)
// Anything else is passed on to vitest (e.g. a file filter such as `rest-tasks`).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const env = { ...process.env };
const rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--target') env.AWM_PARITY_TARGET = args[++i];
  else if (args[i] === '--record') rest.push('-u');
  else rest.push(args[i]);
}
if (!env.AWM_PARITY_TARGET && !existsSync(join(root, 'packages/server/dist/cli.js'))) {
  console.error('parity: packages/server/dist/cli.js is missing; run `pnpm build` or pass --target <binary>');
  process.exit(2);
}
if (rest.includes('-u') && env.AWM_PARITY_TARGET) {
  console.error('parity: --record rewrites the golden files; only do that against the Node server (no --target)');
  process.exit(2);
}
const r = spawnSync(
  'pnpm',
  ['--filter', '@awm/server', 'exec', 'vitest', 'run', '-c', 'vitest.parity.config.ts', ...rest],
  {
    cwd: root,
    env,
    stdio: 'inherit',
  },
);
process.exit(r.status ?? 1);
