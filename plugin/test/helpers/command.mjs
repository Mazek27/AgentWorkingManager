// What to spawn for a plugin script: Node with the .mjs, or, with AWM_CLIENT_BIN=<awm-client binary>, that binary
// for the commands it has ported (`--commands`), so one test runs against both.
import { spawnSync } from 'node:child_process';
import { basename, resolve } from 'node:path';

// Resolved at load: tests spawn with other cwds.
const BIN = process.env.AWM_CLIENT_BIN ? resolve(process.env.AWM_CLIENT_BIN) : '';
let ported;

function askCommands() {
  const r = spawnSync(BIN, ['--commands'], { encoding: 'utf8', timeout: 10_000 });
  const names = (r.stdout ?? '').split(/\r?\n/).filter(Boolean);
  // No fallback to Node: a broken binary would pass the whole suite without running once.
  if (r.error || r.status !== 0 || !names.every((n) => /^[a-z][a-z0-9-]*$/.test(n))) {
    const why = r.error?.message ?? `exit ${r.status}, stdout ${JSON.stringify(r.stdout)}, stderr ${r.stderr}`;
    throw new Error(`AWM_CLIENT_BIN: ${BIN} --commands failed: ${why}`);
  }
  return new Set(names);
}

/** [exe, prefixArgs] for spawn / spawnSync. */
export function command(scriptPath) {
  if (BIN) {
    ported ??= askCommands();
    const name = basename(scriptPath, '.mjs');
    if (ported.has(name)) return [BIN, [name]];
  }
  return [process.execPath, [scriptPath]];
}

/** The first two arguments of spawn / spawnSync for the script with `args`. */
export function argv(scriptPath, ...args) {
  const [exe, prefix] = command(scriptPath);
  return [exe, [...prefix, ...args]];
}
