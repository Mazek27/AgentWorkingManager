// Runs one library function in Node and in the Rust client (crates/awm-client) and returns both results, so a test can
// ask for the same answer. The Rust side needs a build:
//   CARGO_TARGET_DIR=$PWD/target node scripts/cargo.mjs build -p awm-client --example probe
//   AWM_CLIENT_PROBE=$PWD/target/debug/examples/probe pnpm --filter @awm/plugin exec vitest run test/client-<area>.test.mjs
// Without AWM_CLIENT_PROBE the comparison tests are skipped (a machine without cargo).
import { spawn } from 'node:child_process';
import { join } from 'node:path';

export const PROBE = process.env.AWM_CLIENT_PROBE || '';
const NODE_PROBE = join(import.meta.dirname, 'node-probe.mjs');

/** `env` replaces the AWM_* variables of this process; `cwd` as for a hook. Resolves to {value} | {} | {error}. */
function run(exe, args, { env = {}, cwd } = {}) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AWM_')));
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env: { ...clean, ...env }, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`${exe} ${args.join(' ')}: exit ${code}\n${err}`));
      else resolve(JSON.parse(out));
    });
  });
}

export const viaNode = (module, name, args = [], opts = {}) =>
  run(process.execPath, [NODE_PROBE, module, name, JSON.stringify(args)], opts);
export const viaRust = (name, args = [], opts = {}) => run(PROBE, [name, JSON.stringify(args)], opts);
