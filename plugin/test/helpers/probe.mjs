// Runs one function of the client library through crates/awm-client/examples/probe, under the function's JS name.
// The probe gets this process's environment (as the test left it) and working directory. `probe` blocks: use
// `probeAsync` when the function calls a server that runs in the test process.
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { PROBE } from './client-env.mjs';

const PLUGIN = join(import.meta.dirname, '..', '..');

function command(name, args) {
  let n = args.length;
  while (n && args[n - 1] === undefined) n--;
  const json = JSON.stringify(args.slice(0, n));
  const long = json.length > 30_000; // too long for a command line: on stdin
  const env = { CLAUDE_PLUGIN_ROOT: PLUGIN, ...process.env };
  return [PROBE, [name, long ? '-' : json], { env, input: long ? json : '' }];
}

function answer(name, status, stdout, stderr) {
  if (status !== 0) throw new Error(`probe ${name}: exit ${status}\n${stderr}`);
  return JSON.parse(stdout);
}

/** The whole answer: `{value}`, `{}` (undefined) or `{error, ...}`. */
export function rawProbe(name, args) {
  if (!PROBE) return {};
  const [exe, argv, opts] = command(name, args);
  const r = spawnSync(exe, argv, { ...opts, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  if (r.error) throw r.error;
  return answer(name, r.status, r.stdout, r.stderr);
}

export function rawProbeAsync(name, args) {
  return new Promise((resolve, reject) => {
    const [exe, argv, opts] = command(name, args);
    const child = spawn(exe, argv, { ...opts, timeout: 60_000 });
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input);
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', reject);
    child.on('close', (status) => {
      try {
        resolve(answer(name, status, Buffer.concat(out).toString(), Buffer.concat(err).toString()));
      } catch (e) {
        reject(e);
      }
    });
  });
}

function value(out) {
  if (out.error !== undefined) throw new Error(out.error);
  return out.value;
}

export const probe = (name, ...args) => value(rawProbe(name, args));
export const probeAsync = async (name, ...args) => value(await rawProbeAsync(name, args));
