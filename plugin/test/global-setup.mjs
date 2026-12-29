// Builds the client and its probe once per run and hands their paths to the tests through the environment.
// AWM_CLIENT_BIN / AWM_CLIENT_PROBE override (e.g. a release binary). Without cargo and Docker the tests that need
// the client are skipped (helpers/client-env.mjs); a failed build, or AWM_REQUIRE_RUST=1, fails the run.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

export default function setup() {
  const root = join(import.meta.dirname, '..', '..');
  const exe = process.platform === 'win32' ? '.exe' : '';
  const target = join(root, 'target');
  const built = {
    AWM_CLIENT_BIN: join(target, 'debug', `awm-client${exe}`),
    AWM_CLIENT_PROBE: join(target, 'debug', 'examples', `probe${exe}`),
  };
  const missing = Object.keys(built).filter((name) => !process.env[name]);
  if (missing.length) {
    const args = ['--optional', 'build', '-q', '-p', 'awm-client', '--bin', 'awm-client', '--example', 'probe'];
    const r = spawnSync(process.execPath, [join(root, 'scripts', 'cargo.mjs'), ...args], {
      stdio: 'inherit',
      env: { ...process.env, CARGO_TARGET_DIR: target },
    });
    if (r.status !== 0) throw new Error(`building awm-client for the tests failed (exit ${r.status ?? r.signal})`);
  }
  for (const name of Object.keys(built)) {
    const path = resolve(process.env[name] || built[name]);
    if (existsSync(path)) process.env[name] = path;
    else if (process.env[name] || process.env.AWM_REQUIRE_RUST === '1') throw new Error(`${name}: ${path} is missing`);
  }
  if (!process.env.AWM_CLIENT_BIN || !process.env.AWM_CLIENT_PROBE)
    console.warn('\n[plugin tests] no awm-client (no cargo, no Docker): the tests that need it are SKIPPED.\n');
}
