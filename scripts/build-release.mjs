#!/usr/bin/env node
// Builds the native `awm` binary for Linux (x86_64) and Windows (x86_64, cross-built in Docker) into dist-release/,
// with a SHA256SUMS file. The Rust server is not live yet: these are pre-cutover builds (docs/INSTALL-NATIVE.md).
//
//   node scripts/build-release.mjs [--linux] [--windows]     (default: both)
//   node scripts/build-release.mjs --client                  only `awm-client`, the plugin's client, for every platform
//
// --client writes dist-release/client/ and pins the new files in plugin/client/manifest.txt.
// The binaries carry only what the crates compile in (no database: `awm serve` needs AWM_DATABASE_URL). The script
// refuses to leave a file behind that embeds this checkout's path or a `.env`-looking string.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist-release');
const IMAGE = 'awm-rust-windows:dev';
const flags = process.argv.slice(2);
const client = flags.includes('--client');
const both = !client && !flags.includes('--linux') && !flags.includes('--windows');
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

if (files.length) {
  checkContent(out, files);
  writeFileSync(
    join(out, 'SHA256SUMS'),
    sums(
      out,
      ['awm-linux-x86_64', 'awm-windows-x86_64.exe'].filter((f) => existsSync(join(out, f))),
    ),
  );
  console.log(`[build-release] ${files.join(', ')} in ${out}`);
}
if (client) buildClient();

// Nothing host-specific in the artefacts.
function checkContent(dir, names) {
  const bad = [root, homedir(), '/.env', 'AWM_TOKEN='];
  for (const f of names) {
    const buf = readFileSync(join(dir, f)).toString('latin1');
    for (const needle of bad) {
      if (needle.length > 3 && buf.includes(needle)) {
        console.error(`[build-release] ${f} contains "${needle}"; not publishable`);
        process.exit(1);
      }
    }
  }
}

function sums(dir, names) {
  const sha = (f) =>
    createHash('sha256')
      .update(readFileSync(join(dir, f)))
      .digest('hex');
  return `${names.map((f) => `${sha(f)}  ${f}`).join('\n')}\n`;
}

function buildClient() {
  const targets = {
    'x86_64-unknown-linux-musl': 'awm-client-linux-x86_64',
    'aarch64-unknown-linux-musl': 'awm-client-linux-arm64',
    'x86_64-pc-windows-gnu': 'awm-client-windows-x86_64.exe',
    'x86_64-apple-darwin': 'awm-client-macos-x86_64',
    'aarch64-apple-darwin': 'awm-client-macos-arm64',
  };
  const image = 'awm-rust-client:dev';
  const probe = spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' });
  if (probe.status !== 0) run('docker', ['build', '-t', image, '-f', 'scripts/rust-client.Dockerfile', 'scripts']);
  const cache = join(homedir(), '.cargo-docker');
  mkdirSync(cache, { recursive: true });
  const env = {
    CARGO_HOME: '/cargo',
    HOME: '/tmp',
    RUSTUP_TOOLCHAIN: '1.99.1',
    CARGO_TARGET_DIR: '/w/target/client',
    RUSTFLAGS: '--remap-path-prefix=/w=/src --remap-path-prefix=/cargo=/cargo-home',
    MACOSX_DEPLOYMENT_TARGET: '11.0',
  };
  run('docker', [
    'run',
    '--rm',
    ...(process.getuid ? ['--user', `${process.getuid()}:${process.getgid()}`] : []),
    '--network',
    'host',
    ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    '-v',
    `${cache}:/cargo`,
    '-v',
    `${root}:/w`,
    '-w',
    '/w',
    image,
    ...['cargo', 'zigbuild', '--locked', '--profile', 'client', '-p', 'awm-client'],
    ...Object.keys(targets).flatMap((t) => ['--target', t]),
  ]);
  const dir = join(out, 'client');
  mkdirSync(dir, { recursive: true });
  const names = Object.values(targets);
  for (const [t, f] of Object.entries(targets))
    copyFileSync(join(root, `target/client/${t}/client/awm-client${f.endsWith('.exe') ? '.exe' : ''}`), join(dir, f));
  checkContent(dir, names);

  // It is downloaded within the 20 s SessionStart hook and started on every hook event.
  const maxBytes = 4_000_000;
  const maxStartMs = 50;
  for (const f of names) {
    const { size } = statSync(join(dir, f));
    console.log(`[build-release] ${f}: ${Math.round(size / 1000)} kB`);
    if (size > maxBytes) fail(`${f} is over ${maxBytes} bytes`);
  }
  const native = join(dir, `awm-client-linux-${process.arch === 'arm64' ? 'arm64' : 'x86_64'}`);
  let version = '';
  const times = Array.from({ length: 20 }, () => {
    const t0 = performance.now();
    const r = spawnSync(native, ['--version'], { encoding: 'utf8' });
    if (r.status !== 0) fail(`${native} --version failed`);
    version = r.stdout.trim().split(' ')[1];
    return performance.now() - t0;
  }).sort((a, b) => a - b);
  console.log(`[build-release] start-up: median ${times[10].toFixed(1)} ms`);
  if (times[10] > maxStartMs) fail(`start-up is over ${maxStartMs} ms`);

  const list = sums(dir, names);
  writeFileSync(join(dir, 'SHA256SUMS'), list);
  writeFileSync(join(root, 'plugin/client/manifest.txt'), `tag client-v${version}\n${list}`);
  console.log(`[build-release] client-v${version} in ${dir}, pinned in plugin/client/manifest.txt`);
}

function fail(message) {
  console.error(`[build-release] ${message}`);
  process.exit(1);
}
