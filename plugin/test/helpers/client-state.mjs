// The Node side of client-state / client-identity.test.mjs: `sequence([[name, args], ...])` runs several calls in one
// process (module state such as remembered secrets counts), like `sequence` of the Rust probe. The Rust side is
// crates/awm-client/examples/probe/state.rs.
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
import * as agentTypes from '../../hooks/scripts/agent-types.mjs';
import * as marker from '../../hooks/scripts/delegate-marker.mjs';
import * as reservations from '../../hooks/scripts/lib/path-reservations.mjs';
import * as lib from '../../hooks/scripts/lib.mjs';
import * as settings from '../../hooks/scripts/settings.mjs';
import { viaNode, viaRust } from './client-probe.mjs';

const track = (sid, id, status, more, now) =>
  lib.trackSubtaskTransitions(sid, [{ subtaskId: id, status, ...more }], '', { now });

// Functions with another shape in Rust, or not exported by lib.mjs (reached through an exported caller).
const adapted = {
  loadState: (sid) => ({ ...lib.loadState(sid) }),
  subagentSubtaskIds: (sid) => [...lib.subagentSubtaskIds(sid)].sort(),
  startTimer: async (sid, id, { startedAt, ...seen }) => {
    const more = 'seenMeasuredAt' in seen ? { effort: { measuredAt: seen.seenMeasuredAt } } : {};
    await track(sid, id, 'in_progress', more, Date.parse(startedAt));
  },
  takeTimer: async (sid, id) => {
    await track(sid, id, 'todo', {}, 0);
  },
  migrateLegacyTimers: async (sid, now) => {
    await track(sid, '', 'todo', {}, now);
  },
  hookDefaults: () => settings.HOOK_DEFAULTS,
};
const all = { ...lib, ...agentTypes, ...marker, ...settings, ...reservations, ...adapted };

export async function sequence(calls) {
  const out = [];
  for (const [name, args = []] of calls) {
    try {
      out.push({ value: await all[name](...args) });
    } catch (err) {
      out.push({ error: err.code ? 'fs' : err.message });
    }
  }
  return out;
}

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
 * Runs `calls(home)` in Node and in Rust, each in its own home filled by `setup(home)`. Returns `{node, rust}`, each
 * `{results, files}` with the home's path replaced by `<home>`.
 */
export async function both(calls, { setup = () => {}, env = {}, cwd } = {}) {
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
  const node = await run((c, opts) => viaNode('../../test/helpers/client-state.mjs', 'sequence', [c], opts));
  const rust = await run((c, opts) => viaRust('sequence', [c], opts));
  return { node, rust };
}
