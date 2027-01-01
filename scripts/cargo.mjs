#!/usr/bin/env node
// Runs cargo for the Rust crates (Cargo.toml at the repo root): natively when `cargo` and a C compiler exist, else in
// the `awm-rust:dev` Docker image (scripts/rust-dev.Dockerfile, built on first use), so a host without gcc works.
//
//   node scripts/cargo.mjs [--optional] <cargo args>     e.g. build, test -p awm-core, fmt --check
//   node scripts/cargo.mjs [--optional] @lint            cargo fmt --check, then clippy with warnings as errors
//   node scripts/cargo.mjs [--optional] @test            cargo test for the whole workspace
//
// Tests need a PostgreSQL: with AWM_TEST_DATABASE_URL unset they run on a throwaway one (scripts/pg-test.mjs, Docker).
//
// Neither cargo nor Docker available: without --optional the script exits 1; with --optional (what `pnpm lint`
// passes) it prints a notice and exits 0, so web-only and plugin-only work on such a machine is not
// blocked. `AWM_REQUIRE_RUST=1` turns --optional off (use it where the Rust gate must not be skipped).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const IMAGE = 'awm-rust:dev';
const win = process.platform === 'win32';

const args = process.argv.slice(2);
const optional = args[0] === '--optional' && process.env.AWM_REQUIRE_RUST !== '1';
if (args[0] === '--optional') args.shift();

const works = (cmd, a, env = process.env) => spawnSync(cmd, a, { stdio: 'ignore', env }).status === 0;
const run = (cmd, a, opts = {}) => spawnSync(cmd, a, { stdio: 'inherit', cwd: root, ...opts }).status ?? 1;

function skip(reason) {
  console.error(`[cargo] ${reason}`);
  process.exit(optional ? 0 : 1);
}

if (!existsSync(join(root, 'Cargo.toml'))) skip('no Cargo.toml here, nothing to do');

const steps =
  args[0] === '@lint'
    ? [
        ['fmt', '--check'],
        ['clippy', '--workspace', '--all-targets', '--', '-D', 'warnings'],
      ]
    : args[0] === '@test'
      ? [['test', '--workspace']]
      : [args];
if (steps[0].length === 0) skip('usage: node scripts/cargo.mjs [--optional] <cargo args | @lint | @test>');

// rustup keeps cargo in ~/.cargo/bin, which is often not on PATH. First: a distribution's cargo ignores the version in
// rust-toolchain.toml.
const cargoBin = join(process.env.CARGO_HOME || join(homedir(), '.cargo'), 'bin');
const env = { ...process.env, PATH: `${cargoBin}${win ? ';' : ':'}${process.env.PATH}` };

// A linked git worktree builds into the main checkout's target/ (one 40 GB dir, not one per worktree); an explicit
// CARGO_TARGET_DIR wins. Native cargo only: the Docker runner mounts just this checkout.
function sharedTargetDir() {
  const q = (a) => spawnSync('git', ['rev-parse', '--path-format=absolute', ...a], { cwd: root, encoding: 'utf8' });
  const common = q(['--git-common-dir']);
  const dir = q(['--git-dir']);
  if (common.status !== 0 || dir.status !== 0 || resolve(common.stdout.trim()) === resolve(dir.stdout.trim()))
    return null;
  return join(dirname(common.stdout.trim()), 'target');
}

let runner;
if (works('cargo', ['--version'], env) && (win || works('cc', ['--version'], env))) {
  if (!env.CARGO_TARGET_DIR) {
    const shared = sharedTargetDir();
    if (shared) env.CARGO_TARGET_DIR = shared;
  }
  runner = (a) => run('cargo', a, { env });
} else if (works('docker', ['version', '--format', '{{.Server.Version}}'])) {
  if (!works('docker', ['image', 'inspect', IMAGE])) {
    console.error(`[cargo] building ${IMAGE}`);
    const code = run('docker', ['build', '-t', IMAGE, '-f', 'scripts/rust-dev.Dockerfile', 'scripts']);
    if (code !== 0) process.exit(code);
  }
  const cache = join(homedir(), '.cargo-docker');
  mkdirSync(cache, { recursive: true }); // else docker creates it as root
  const user = process.getuid ? ['--user', `${process.getuid()}:${process.getgid()}`] : [];
  runner = (a) =>
    run('docker', [
      'run',
      '--rm',
      ...user,
      ...(process.platform === 'linux' ? ['--network', 'host'] : []),
      // The image's own toolchain, not the version named in rust-toolchain.toml (rustup would download it).
      '-e',
      'CARGO_HOME=/cargo',
      '-e',
      'HOME=/tmp',
      '-e',
      'RUSTUP_TOOLCHAIN=1.99.1',
      // Database tests; without a value: passed on only when set. 127.0.0.1 needs the host network. The image has its
      // own PostgreSQL client tools and no docker CLI to run others with.
      '-e',
      'AWM_TEST_DATABASE_URL',
      '-e',
      'AWM_PG_DUMP=pg_dump',
      '-e',
      'AWM_PG_RESTORE=pg_restore',
      '-v',
      `${cache}:/cargo`,
      '-v',
      `${root}:/w`,
      '-w',
      '/w',
      IMAGE,
      'cargo',
      ...a,
    ]);
} else {
  skip('neither cargo with a C compiler nor Docker found: Rust step skipped (set AWM_REQUIRE_RUST=1 to fail instead)');
}

// These crates have no database tests.
const packages = args.filter((_, i) => args[i - 1] === '-p' || args[i - 1] === '--package');
const needsPg =
  steps[0][0] === 'test' &&
  !args.includes('--no-run') &&
  !(packages.length > 0 && packages.every((p) => p === 'awm-shared' || p === 'awm-shell'));
if (needsPg && !process.env.AWM_TEST_DATABASE_URL) {
  // In this process, so that a signal reaches the script that removes the container. It runs this script again, with
  // the URL set, and exits with its code.
  process.argv = [process.execPath, 'pg-test.mjs', '--', process.execPath, fileURLToPath(import.meta.url), ...args];
  await import('./pg-test.mjs');
}

for (const step of steps) {
  const code = runner(step);
  if (code !== 0) process.exit(code);
}
