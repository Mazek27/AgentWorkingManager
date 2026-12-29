// Runs one library function of the Rust client (crates/awm-client/examples/probe) and resolves to its whole answer.
// The probe is built by global-setup.mjs.
import { spawn } from 'node:child_process';
import { PROBE } from './client-env.mjs';

export { PROBE };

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

export const viaRust = (name, args = [], opts = {}) => run(PROBE, [name, JSON.stringify(args)], opts);
