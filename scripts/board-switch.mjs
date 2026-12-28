#!/usr/bin/env node
// Moves the AWM board between two systems (e.g. a Windows/Linux dual boot) through a shared directory.
//
//   node scripts/board-switch.mjs leave  --to   <dir> [--project <name>] [--native] [--dry-run]
//   node scripts/board-switch.mjs arrive --from <dir> [--project <name>] [--native] [--yes] [--dry-run]
//
// leave:  a consistent `awm backup` of the board, a pg_dump copied to <dir>/awm.dump (the previous one: awm.prev.dump)
//         plus a sidecar <dir>/awm-switch.json {host, os, at, mode, projects, tasks, bytes, sha256}. Read-only for the
//         board: it keeps running. Run it right before you shut down, writes after it are not in the file.
// arrive: shows the sidecar, checks the checksum, asks [y/N] (--yes in scripts; refused without it when stdin is not a
//         terminal), then replaces the board with the file (`awm import`, which keeps an awm-pre-import-* safety
//         copy in the backup directory) and starts it again.
//
// Docker mode (default; the blue/green stack of docker-compose.yml, run from the repo root): the backup is written
// inside the volume and streamed out through `docker compose exec -T ... cat` (snap Docker can neither bind-mount
// /mnt or /media nor write its stdout to a file), the import runs in a one-off container on the same volume while both
// colours are stopped (a planned stop/start of a few seconds), then the colour that ran before starts again.
// --native: the board runs as a plain `awm serve` on this system (e.g. Windows); runs the release build of `awm`
// (target/release) backup / import directly on the database of AWM_DATABASE_URL (set in the shell). Stop `awm serve`
// before arrive.
// Honours AWM_PORT and AWM_VOLUME like scripts/deploy.mjs; --project maps to `docker compose -p` (a throwaway test
// stack). Dependency-free; works on Windows, Linux and macOS.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const COLOURS = ['awm-blue', 'awm-green'];
const LEGACY_CONTAINER = 'awm';
const DEFAULT_PROJECT = 'agentworkingmanager'; // pinned `name:` in docker-compose.yml
const NATIVE_BIN = join('target', 'release', process.platform === 'win32' ? 'awm.exe' : 'awm');
const SWITCH_FILE = 'awm.dump';
const PREV_FILE = 'awm.prev.dump';
const TMP_FILE = 'awm.tmp.dump'; // `awm backup` wants the `.dump` suffix
const SIDECAR = 'awm-switch.json';
const OUT_IN_VOLUME = '/data/backups/switch-out.dump';
const IN_IN_VOLUME = '/data/backups/switch-in.dump';
const HEALTHY_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_S = 40;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const opts = parseArgs(process.argv.slice(2));
const port = process.env.AWM_PORT || '4000';
const composeBase = ['compose', ...(opts.project ? ['-p', opts.project] : [])];

const log = (msg) => console.log(`[board-switch] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const o = { cmd: argv[0], dir: '', project: '', native: false, yes: false, dryRun: false };
  if (o.cmd !== 'leave' && o.cmd !== 'arrive') usage(o.cmd ? `unknown command ${o.cmd}` : 'missing command');
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const value = () => argv[++i] ?? usage(`${a} needs a value`);
    if (a === '--to' || a === '--from' || a === '--dir') o.dir = value();
    else if (a === '--project' || a === '-p') o.project = value();
    else if (a === '--native') o.native = true;
    else if (a === '--yes' || a === '-y') o.yes = true;
    else if (a === '--dry-run') o.dryRun = true;
    else usage(`unknown argument ${a}`);
  }
  if (!o.dir) usage(o.cmd === 'leave' ? 'leave needs --to <dir>' : 'arrive needs --from <dir>');
  if (o.native && o.project) usage('--project only applies to Docker mode');
  o.dir = resolve(o.dir);
  return o;
}

function usage(msg) {
  console.error(`[board-switch] ${msg}`);
  console.error('usage: node scripts/board-switch.mjs leave  --to   <dir> [--project <name>] [--native] [--dry-run]');
  console.error(
    '       node scripts/board-switch.mjs arrive --from <dir> [--project <name>] [--native] [--yes] [--dry-run]',
  );
  process.exit(2);
}

class SwitchError extends Error {}
const fail = (msg) => {
  throw new SwitchError(msg);
};

/** Runs `docker <args>` with piped output (snap Docker fails silently when its stdout is a file). */
function docker(args, { mutating = true, allowFail = false, quiet = false } = {}) {
  const line = `docker ${args.join(' ')}`;
  if (opts.dryRun && mutating) {
    log(`(dry-run) ${line}`);
    return { status: 0, stdout: '', stderr: '' };
  }
  if (mutating) log(`$ ${line}`);
  const r = spawnSync('docker', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) fail(`cannot run docker: ${r.error.message}`);
  if (mutating && !quiet) {
    process.stdout.write(r.stdout ?? '');
    process.stderr.write(r.stderr ?? '');
  }
  if (r.status !== 0 && !allowFail) {
    if (!mutating || quiet) process.stderr.write(r.stderr ?? '');
    if (r.status === 1 && !r.stdout && !r.stderr)
      console.error(
        '[board-switch] docker failed silently; if the docker group is missing in this session try `sg docker -c "node scripts/board-switch.mjs ..."`',
      );
    fail(`command failed (${r.status}): ${line}`);
  }
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const compose = (args, o) => docker([...composeBase, ...args], o);

/** `compose ps -a --format json` is JSON lines or one array depending on the Compose version. */
function parsePs(out) {
  const text = out.trim();
  if (!text) return [];
  if (text.startsWith('[')) return JSON.parse(text);
  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function runningColours() {
  const rows = parsePs(compose(['ps', '-a', '--format', 'json'], { mutating: false }).stdout);
  return COLOURS.filter((c) => rows.some((r) => r.Service === c && r.State === 'running'));
}

function checkNoLegacy() {
  if (opts.project && opts.project !== DEFAULT_PROJECT) return;
  const out = docker(['ps', '-a', '--filter', `name=^${LEGACY_CONTAINER}$`, '--format', '{{.ID}}'], {
    mutating: false,
  }).stdout;
  if (out.trim())
    fail(
      `a container named "${LEGACY_CONTAINER}" exists (the old single-container SQLite layout); this release cannot move it, use main 302c74ee`,
    );
}

/** `awm backup` / `import` need the database server; a running colour implies it. Harmless with an external one. */
function ensurePostgres() {
  compose(['up', '-d', '--no-deps', '--no-recreate', '--wait', 'postgres'], { allowFail: true });
}

/**
 * Compose args that run `argv` against the board volume: `exec -T` in the running colour, or a one-off container of
 * awm-blue (same image and volume) when no colour runs.
 */
function inVolume(colour, argv) {
  if (colour) return ['exec', '-T', colour, ...argv];
  return ['run', '--rm', '-T', '--no-deps', '--entrypoint', argv[0], 'awm-blue', ...argv.slice(1)];
}

/** Streams `docker <args>` between a child and a local file; stdout -> file (direction 'out') or file -> stdin ('in'). */
function streamDocker(args, file, direction) {
  log(`$ docker ${args.join(' ')} ${direction === 'out' ? '>' : '<'} ${file}`);
  return new Promise((res, rej) => {
    const child = spawn('docker', args, {
      cwd: repoRoot,
      stdio: direction === 'out' ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    const done = new Promise((ok, ko) => {
      child.on('error', ko);
      child.on('close', (code) =>
        code === 0 ? ok() : ko(new SwitchError(`docker exited ${code}: ${stderr.trim() || '(no output)'}`)),
      );
    });
    let pipeDone;
    if (direction === 'out') {
      const ws = createWriteStream(file);
      child.stdout.pipe(ws);
      pipeDone = new Promise((ok, ko) => {
        ws.on('finish', ok);
        ws.on('error', ko);
      });
    } else {
      child.stdout.on('data', (d) => process.stdout.write(d));
      const rs = createReadStream(file);
      rs.on('error', (e) => {
        child.kill();
        rej(e);
      });
      child.stdin.on('error', () => {}); // EPIPE when docker exits early; its exit code reports the failure
      rs.pipe(child.stdin);
      pipeDone = Promise.resolve();
    }
    Promise.all([done, pipeDone]).then(() => res(), rej);
  });
}

function sha256File(file) {
  return new Promise((res, rej) => {
    const h = createHash('sha256');
    createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('end', () => res(h.digest('hex')))
      .on('error', rej);
  });
}

function sha256InVolume(colour, path) {
  const out = compose(inVolume(colour, ['sha256sum', path]), { mutating: false }).stdout.trim();
  return out.split(/\s+/)[0];
}

/** "Backup written: <path> (1.2 MiB; 3 projects, 120 tasks)" -> { projects, tasks } */
function parseCounts(text) {
  const m = /(\d+) projects?, (\d+) tasks?/.exec(text);
  return m ? { projects: Number(m[1]), tasks: Number(m[2]) } : {};
}

/** Puts the new switch file in place: the previous one becomes awm.prev.dump, then the sidecar is written. */
async function publish(tmp, counts, mode) {
  const target = join(opts.dir, SWITCH_FILE);
  const sha256 = await sha256File(tmp);
  const bytes = statSync(tmp).size;
  if (existsSync(target)) renameSync(target, join(opts.dir, PREV_FILE));
  renameSync(tmp, target);
  const sidecar = {
    host: hostname(),
    os: process.platform,
    at: new Date().toISOString(),
    mode,
    ...(opts.project ? { project: opts.project } : {}),
    ...counts,
    bytes,
    sha256,
  };
  writeFileSync(join(opts.dir, SIDECAR), `${JSON.stringify(sidecar, null, 2)}\n`);
  log(
    `board written to ${target} (${bytes} bytes${counts.tasks !== undefined ? `, ${counts.projects} projects, ${counts.tasks} tasks` : ''}); sidecar ${join(opts.dir, SIDECAR)}`,
  );
  log(
    'changes made on this board from now on are not in the file: shut down now, then run `arrive` on the other system.',
  );
}

function prepareOutDir() {
  if (opts.dryRun) return;
  mkdirSync(opts.dir, { recursive: true });
}

async function leaveDocker() {
  checkNoLegacy();
  const running = runningColours();
  const colour = running[0] ?? '';
  log(colour ? `active colour: ${colour}` : 'no colour running: using a one-off awm-blue container on the volume');
  if (!colour) ensurePostgres();
  prepareOutDir();
  const r = compose(inVolume(colour, ['awm', 'backup', '--out', OUT_IN_VOLUME, '--force']));
  if (opts.dryRun) {
    log(`(dry-run) stream ${OUT_IN_VOLUME} to ${join(opts.dir, SWITCH_FILE)} and write ${SIDECAR}`);
    return;
  }
  const tmp = join(opts.dir, TMP_FILE);
  try {
    await streamDocker([...composeBase, ...inVolume(colour, ['cat', OUT_IN_VOLUME])], tmp, 'out');
    const want = sha256InVolume(colour, OUT_IN_VOLUME);
    const got = await sha256File(tmp);
    if (want !== got)
      fail(`copy is corrupt (sha256 ${got} != ${want} in the volume); nothing was replaced in ${opts.dir}`);
    await publish(tmp, parseCounts(r.stdout), 'docker');
  } finally {
    rmSync(tmp, { force: true });
  }
}

function nativeCli() {
  const cli = join(repoRoot, NATIVE_BIN);
  if (!existsSync(cli) && !opts.dryRun)
    fail(`${cli} not found: build the server first (node scripts/cargo.mjs build --release -p awm-cli)`);
  return cli;
}

function runCli(args) {
  const line = args.join(' ');
  if (opts.dryRun) {
    log(`(dry-run) ${line}`);
    return { status: 0, stdout: '' };
  }
  log(`$ ${line}`);
  const r = spawnSync(args[0], args.slice(1), { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  process.stdout.write(r.stdout ?? '');
  process.stderr.write(r.stderr ?? '');
  if (r.error) fail(`cannot run awm: ${r.error.message}`);
  if (r.status !== 0) fail(`command failed (${r.status}): ${line}`);
  return r;
}

async function leaveNative() {
  const cli = nativeCli();
  prepareOutDir();
  const tmp = join(opts.dir, TMP_FILE);
  try {
    const r = runCli([cli, 'backup', '--out', tmp, '--force']);
    if (opts.dryRun) return log(`(dry-run) rename to ${join(opts.dir, SWITCH_FILE)} and write ${SIDECAR}`);
    await publish(tmp, parseCounts(r.stdout), 'native');
  } finally {
    if (!opts.dryRun) rmSync(tmp, { force: true });
  }
}

/** Reads and checks the switch file + sidecar; returns { file, sha256 }. */
async function inspectSwitchFile() {
  const file = join(opts.dir, SWITCH_FILE);
  if (!existsSync(file))
    fail(
      `${file} not found: run \`leave --to ${opts.dir}\` on the other system first` +
        ' (an awm.db there is from a SQLite release: it needs main 302c74ee)',
    );
  const sidecarPath = join(opts.dir, SIDECAR);
  const sha256 = await sha256File(file);
  if (!existsSync(sidecarPath)) {
    log(`WARNING: no ${SIDECAR} next to ${file}; cannot tell where and when it was written`);
    return { file, sha256 };
  }
  const s = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  const counts = s.tasks !== undefined ? `, ${s.projects} projects, ${s.tasks} tasks` : '';
  log(`switch file: written ${s.at} on ${s.host} (${s.os}, ${s.mode}${counts})`);
  if (s.sha256 && s.sha256 !== sha256)
    fail(
      `${file} does not match its sidecar (sha256 ${sha256} != ${s.sha256}): incomplete copy? Run leave again on the other system`,
    );
  if (s.os === process.platform && s.host === hostname()) {
    log('WARNING: this file was written by this same system; arriving replaces the board here with that copy');
  }
  return { file, sha256 };
}

async function confirm(what) {
  if (opts.yes || opts.dryRun) return;
  if (!process.stdin.isTTY)
    fail('refusing to replace the board without confirmation: stdin is not a terminal, pass --yes');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`[board-switch] ${what} Continue? [y/N] `);
  rl.close();
  if (!/^y(es)?$/i.test(answer.trim())) fail('cancelled; nothing was changed');
}

function healthOf(service) {
  const id = compose(['ps', '-q', service], { mutating: false }).stdout.trim().split('\n')[0];
  if (!id) return 'missing';
  const r = docker(
    [
      'inspect',
      '-f',
      '{{if .State.Running}}{{if .State.Health}}{{.State.Health.Status}}{{else}}nohealth{{end}}{{else}}stopped{{end}}',
      id,
    ],
    { mutating: false, allowFail: true },
  );
  return r.status === 0 ? r.stdout.trim() : 'missing';
}

async function waitHealthy(service) {
  if (opts.dryRun) return log(`(dry-run) wait until ${service} is healthy`);
  log(`waiting for ${service} to become healthy (max ${HEALTHY_TIMEOUT_MS / 1000} s)`);
  const deadline = Date.now() + HEALTHY_TIMEOUT_MS;
  let h = '';
  while (Date.now() < deadline) {
    h = healthOf(service);
    if (h === 'healthy') return;
    if (h === 'stopped' || h === 'missing') break;
    await sleep(1000);
  }
  compose(['logs', '--tail', '60', service], { mutating: false, allowFail: true });
  fail(`${service} did not become healthy (last state: ${h}); see \`docker compose logs ${service}\``);
}

async function verifyProxy() {
  const url = `http://127.0.0.1:${port}/api/health`;
  if (opts.dryRun) return log(`(dry-run) GET ${url}`);
  const deadline = Date.now() + 30_000;
  let last = 'no answer';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      last = String(res.status);
      if (res.ok) return log(`board answers on ${url}`);
    } catch (e) {
      last = String(e.message ?? e);
    }
    await sleep(500);
  }
  fail(`${url} does not answer (${last}); check \`docker compose ps\` and \`docker compose logs proxy\``);
}

async function arriveDocker() {
  checkNoLegacy();
  const { file, sha256 } = await inspectSwitchFile();
  const running = runningColours();
  const target = running[0] ?? 'awm-blue';
  await confirm(
    `This replaces the board of compose project ${opts.project || DEFAULT_PROJECT} with ${file}; its current data is kept as an awm-pre-import-* safety copy in the volume, and the board stops for a few seconds.`,
  );

  // 1. copy the file into the volume while the board still runs (nothing is stopped if this fails)
  const copyIn = inVolume(running[0] ?? '', [
    'sh',
    '-c',
    `mkdir -p ${dirname(IN_IN_VOLUME)} && cat > ${IN_IN_VOLUME}.tmp && mv ${IN_IN_VOLUME}.tmp ${IN_IN_VOLUME}`,
  ]);
  if (opts.dryRun) log(`(dry-run) docker ${[...composeBase, ...copyIn].join(' ')} < ${file}`);
  else {
    await streamDocker([...composeBase, ...copyIn], file, 'in');
    const got = sha256InVolume(running[0] ?? '', IN_IN_VOLUME);
    if (got !== sha256) fail(`copy in the volume is corrupt (sha256 ${got} != ${sha256}); the board was not touched`);
  }

  if (!running.length) ensurePostgres();
  // 2. planned stop, import in a one-off container on the same volume, start again (also when the import fails)
  for (const c of running) compose(['stop', '-t', String(STOP_TIMEOUT_S), c]);
  let importError = null;
  try {
    compose(['run', '--rm', '-T', '--no-deps', '--entrypoint', 'awm', 'awm-blue', 'import', IN_IN_VOLUME, '--yes']);
  } catch (e) {
    importError = e;
    console.error(`[board-switch] import failed; starting ${target} again on the unchanged board`);
  }
  compose(['up', '-d', '--no-deps', target]);
  compose(['up', '-d', '--no-recreate', 'proxy']);
  await waitHealthy(target);
  await verifyProxy();
  if (importError) throw importError;
  log(
    `${opts.dryRun ? '(dry-run) ' : ''}done: the board now holds ${file}. Agents call register_agent again on their next start.`,
  );
}

async function arriveNative() {
  const cli = nativeCli();
  const { file } = await inspectSwitchFile();
  await confirm(
    `This replaces the database of AWM_DATABASE_URL with ${file}; the current data is kept as an awm-pre-import-* safety copy.`,
  );
  // awm import itself refuses while an `awm serve` answers on AWM_PORT (default 4000)
  runCli([cli, 'import', file, '--yes']);
  if (!opts.dryRun) log('done: start `awm serve` again (agents call register_agent again on their next start)');
}

async function main() {
  log(
    `${opts.cmd} ${opts.cmd === 'leave' ? 'to' : 'from'} ${opts.dir}, ${opts.native ? 'native awm serve' : `docker project ${opts.project || '(from docker-compose.yml)'}, port ${port}`}${opts.dryRun ? ', DRY RUN' : ''}`,
  );
  if (opts.cmd === 'leave') await (opts.native ? leaveNative() : leaveDocker());
  else await (opts.native ? arriveNative() : arriveDocker());
}

main().catch((e) => {
  console.error(`[board-switch] ERROR: ${e instanceof SwitchError ? e.message : (e?.stack ?? String(e))}`);
  process.exit(1);
});
