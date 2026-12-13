#!/usr/bin/env node
// Builds the native `awm` binary for Linux (x86_64) and Windows (x86_64, cross-built in Docker) into dist-release/,
// with a SHA256SUMS file. The Rust server is not live yet: these are pre-cutover builds (docs/INSTALL-NATIVE.md).
//
//   node scripts/build-release.mjs [--linux] [--windows]     (default: both)
//
// The binaries carry only what the crates compile in (SQLite is bundled by sqlx, no sqlite-vec: ADR-8). The script
// refuses to leave a file behind that embeds this checkout's path or a `.env`-looking string.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist-release');
const IMAGE = 'awm-rust-windows:dev';
const flags = process.argv.slice(2);
const both = !flags.includes('--linux') && !flags.includes('--windows');
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: root, ...opts });
  if (r.status !== 0) {
    console.error(`[build-release] failed: ${cmd} ${args.join(' ')}`);
    process.exit(r.status ?? 1);
  }
};

mkdirSync(out, { recursive: true });
const files = []; // only the files built by this run are content-checked; SHA256SUMS lists every artefact present

if (both || flags.includes('--linux')) {
  // remap: no checkout or cargo-home path in the panic strings of the binary
  const remap = `--remap-path-prefix=${root}=/src --remap-path-prefix=${homedir()}=/home -C strip=symbols`;
  run('node', ['scripts/cargo.mjs', 'build', '--release', '-p', 'awm-cli'], {
    env: { ...process.env, CARGO_TARGET_DIR: join(root, 'target/linux-release'), RUSTFLAGS: remap },
  });
  copyFileSync(join(root, 'target/linux-release/release/awm'), join(out, 'awm-linux-x86_64'));
  files.push('awm-linux-x86_64');
}

if (both || flags.includes('--windows')) {
  const probe = spawnSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' });
  if (probe.status !== 0) run('docker', ['build', '-t', IMAGE, '-f', 'scripts/rust-windows.Dockerfile', 'scripts']);
  const cache = join(homedir(), '.cargo-docker');
  mkdirSync(cache, { recursive: true });
  const user = process.getuid ? ['--user', `${process.getuid()}:${process.getgid()}`] : [];
  run('docker', [
    'run',
    '--rm',
    ...user,
    '--network',
    'host',
    '-e',
    'CARGO_HOME=/cargo',
    '-e',
    'HOME=/tmp',
    '-e',
    'RUSTUP_TOOLCHAIN=1.99.1',
    '-e',
    'CARGO_TARGET_DIR=/w/target/windows',
    '-e',
    'RUSTFLAGS=--remap-path-prefix=/w=/src -C strip=symbols',
    '-e',
    'CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc',
    '-v',
    `${cache}:/cargo`,
    '-v',
    `${root}:/w`,
    '-w',
    '/w',
    IMAGE,
    'cargo',
    'build',
    '--release',
    '-p',
    'awm-cli',
    '--target',
    'x86_64-pc-windows-gnu',
  ]);
  copyFileSync(join(root, 'target/windows/x86_64-pc-windows-gnu/release/awm.exe'), join(out, 'awm-windows-x86_64.exe'));
  files.push('awm-windows-x86_64.exe');
}

// Content check: nothing host-specific in the artefacts.
const bad = [root, homedir(), '/.env', 'AWM_TOKEN='];
for (const f of files) {
  const buf = readFileSync(join(out, f)).toString('latin1');
  for (const needle of bad) {
    if (needle.length > 3 && buf.includes(needle)) {
      console.error(`[build-release] ${f} contains "${needle}"; not publishable`);
      process.exit(1);
    }
  }
}
writeFileSync(
  join(out, 'SHA256SUMS'),
  ['awm-linux-x86_64', 'awm-windows-x86_64.exe']
    .filter((f) => existsSync(join(out, f)))
    .map(
      (f) =>
        `${createHash('sha256')
          .update(readFileSync(join(out, f)))
          .digest('hex')}  ${f}`,
    )
    .join('\n') + '\n',
);
console.log(`[build-release] ${files.join(', ')} in ${out}`);
