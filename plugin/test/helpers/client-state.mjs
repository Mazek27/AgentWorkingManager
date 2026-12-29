// The Rust side of client-state / -identity / -board.test.mjs: `sequence` of the probe runs several calls in one process
// (crates/awm-client/examples/probe/state.rs). The Node side was recorded into test/golden (golden.mjs).
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { viaRust } from './client-probe.mjs';
import { golden } from './golden.mjs';

/** Every file and directory under `dir`: `{<path>: 'mode text'}`; `updatedAt` written since `since` is masked. */
export function tree(dir, since) {
  const out = {};
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name);
    const mode = (statSync(path).mode & 0o777).toString(8);
    const text = e.isDirectory()
      ? '<dir>'
      : readFileSync(path, 'utf8')
          .replaceAll(dir, '<home>')
          .replace(/("updatedAt": ?)"([^"]+)"/g, (m, key, at) => (Date.parse(at) >= since ? `${key}"<now>"` : m));
    out[relative(dir, path)] = `${mode} ${text}`;
  }
  return Object.fromEntries(Object.entries(out).sort());
}

/**
 * Runs `calls(home)` in Rust, in a home filled by `setup(home)`. Returns `{node, rust}` (`node`: as recorded), each
 * `{results, files}` with the home's path replaced by `<home>`.
 */
export async function both(calls, { setup = () => {}, env = {}, cwd, vars = {} } = {}) {
  const run = async (via) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'awm-client-state-')));
    try {
      mkdirSync(join(home, 'awm'));
      setup(home);
      const since = Date.now();
      const { value, error } = await via(calls(home), {
        env: { AWM_HOME: join(home, 'awm'), HOME: home, AWM_URL: 'http://127.0.0.1:9', ...env },
        cwd: cwd ?? home,
      });
      if (error) throw new Error(error);
      const results = JSON.parse(
        JSON.stringify(value)
          .replaceAll(home, '<home>')
          .replace(/"updatedAt":"([^"]+)"/g, (m, at) => (Date.parse(at) >= since ? '"updatedAt":"<now>"' : m)),
      );
      return { results, files: tree(home, since) };
    } finally {
      const sessions = join(home, 'awm', 'sessions');
      if (existsSync(sessions)) chmodSync(sessions, 0o700); // a test may have made it read-only
      rmSync(home, { recursive: true, force: true });
    }
  };
  const node = await golden(vars);
  const rust = await run((c, opts) => viaRust('sequence', [c], opts));
  return { node, rust };
}
