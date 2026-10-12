#!/usr/bin/env node
// Zero-downtime update of the AWM board container (blue/green behind the Caddy proxy).
//
//   node scripts/deploy.mjs [--project <name>] [--no-build] [--no-backup] [--dry-run] [--migrate-legacy] [--proxy]
//
// --proxy rebuilds and recreates the Caddy proxy (the only way to apply Caddyfile changes; ~1 s gap).
// Run from the repo root. Honours AWM_PORT and AWM_VOLUME (see docker-compose.yml); --project maps to
// `docker compose -p` (a throwaway test project, e.g. `-p awm-zdtest` with AWM_PORT=4100 AWM_VOLUME=awm-zdtest-data).
// Flow: build -> backup -> start the idle colour -> wait healthy -> make sure the proxy runs -> stop (drain) the
// old colour -> verify through the proxy. If the new colour never gets healthy the old one keeps serving.
// Dependency-free; works on Windows, Linux and macOS.

import { spawnSync } from 'node:child_process';
import { fstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const COLOURS = ['awm-blue', 'awm-green'];
const LEGACY_CONTAINER = 'awm';
const HEALTHY_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_S = 40;
const CLI = 'packages/server/dist/cli.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const opts = parseArgs(process.argv.slice(2));
const port = process.env.AWM_PORT || '4000';
const composeBase = ['compose', ...(opts.project ? ['-p', opts.project] : [])];
const started = Date.now();

const log = (msg) => console.log(`[deploy] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const o = { project: '', build: true, backup: true, dryRun: false, migrateLegacy: false, proxy: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--project' || a === '-p') o.project = argv[++i] ?? usage('--project needs a name');
    else if (a === '--no-build') o.build = false;
    else if (a === '--no-backup') o.backup = false;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--migrate-legacy') o.migrateLegacy = true;
    else if (a === '--proxy') o.proxy = true;
    else usage(`unknown argument ${a}`);
  }
  return o;
}

function usage(msg) {
  console.error(`[deploy] ${msg}`);
  console.error('usage: node scripts/deploy.mjs [--project <name>] [--no-build] [--no-backup] [--dry-run] [--migrate-legacy] [--proxy]');
  process.exit(2);
}

/**
 * The docker snap (Ubuntu, AppArmor) makes the docker CLI exit 1 without output when its stdout/stderr is a regular
 * file (`node scripts/deploy.mjs > deploy.log`). So when one of ours is a file, docker children get pipes and we
 * forward the output ourselves; on a tty or a pipe they keep inheriting it (live build output).
 */
function isFileFd(fd) {
  try {
    return fstatSync(fd).isFile();
  } catch {
    return false;
  }
}
const pipeChildOutput = isFileFd(1) || isFileFd(2);

/** Runs `docker <args>`. Mutating commands are only printed under --dry-run. Returns {status, stdout}. */
function docker(args, { mutating = true, inherit = false, allowFail = false } = {}) {
  const line = `docker ${args.join(' ')}`;
  if (opts.dryRun && mutating) {
    log(`(dry-run) ${line}`);
    return { status: 0, stdout: '' };
  }
  if (inherit || mutating) log(`$ ${line}`);
  const r = spawnSync('docker', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: inherit && !pipeChildOutput ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
  const forwarded = inherit && pipeChildOutput;
  if (forwarded) {
    process.stdout.write(r.stdout ?? '');
    process.stderr.write(r.stderr ?? '');
  }
  if (r.error) fail(`cannot run docker: ${r.error.message}`);
  if (r.status !== 0 && !allowFail) {
    if (!inherit) process.stderr.write(r.stderr ?? '');
    if (r.status === 1 && !r.stdout && !r.stderr) console.error('[deploy] docker failed silently; if the docker group is missing in this session try `sg docker -c "node scripts/deploy.mjs"`');
    fail(`command failed (${r.status}): ${line}`);
  }
  return { status: r.status, stdout: r.stdout ?? '' };
}

const compose = (args, o) => docker([...composeBase, ...args], o);

function fail(msg) {
  console.error(`[deploy] ERROR: ${msg}`);
  process.exit(1);
}

/** `compose ps -a --format json` is JSON lines or one array depending on the Compose version. */
function parsePs(out) {
  const text = out.trim();
  if (!text) return [];
  if (text.startsWith('[')) return JSON.parse(text);
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function colourStates() {
  const rows = parsePs(compose(['ps', '-a', '--format', 'json'], { mutating: false }).stdout);
  const states = {};
  for (const c of COLOURS) {
    const row = rows.find((r) => r.Service === c);
    states[c] = { running: row?.State === 'running', health: row?.Health || '' };
  }
  return states;
}

function legacyExists() {
  // the legacy container belongs to the real board project; a test project (-p) never takes it over
  if (opts.project && opts.project !== 'agentworkingmanager') return false;
  const out = docker(['ps', '-a', '--filter', `name=^${LEGACY_CONTAINER}$`, '--format', '{{.ID}}'], { mutating: false }).stdout;
  return out.trim() !== '';
}

function containerId(service) {
  return compose(['ps', '-q', service], { mutating: false }).stdout.trim().split('\n')[0];
}

function healthOf(service) {
  const id = containerId(service);
  if (!id) return 'missing';
  const r = docker(['inspect', '-f', '{{if .State.Running}}{{if .State.Health}}{{.State.Health.Status}}{{else}}nohealth{{end}}{{else}}stopped{{end}}', id], { mutating: false, allowFail: true });
  return r.status === 0 ? r.stdout.trim() : 'missing';
}

async function waitHealthy(service) {
  if (opts.dryRun) {
    log(`(dry-run) wait until ${service} is healthy (max ${HEALTHY_TIMEOUT_MS / 1000} s)`);
    return;
  }
  log(`waiting for ${service} to become healthy (max ${HEALTHY_TIMEOUT_MS / 1000} s)`);
  const deadline = Date.now() + HEALTHY_TIMEOUT_MS;
  let h = '';
  while (Date.now() < deadline) {
    h = healthOf(service);
    if (h === 'healthy') return log(`${service} is healthy`);
    if (h === 'stopped' || h === 'missing') break; // crashed on start: no point waiting
    await sleep(1000);
  }
  console.error(`[deploy] ${service} did not become healthy (last state: ${h}); last logs:`);
  compose(['logs', '--tail', '60', service], { mutating: false, inherit: true, allowFail: true });
  compose(['stop', service], { allowFail: true });
  compose(['rm', '-f', service], { allowFail: true });
  fail(`${service} removed again; the old colour (if any) keeps serving, nothing else changed`);
}

function backup(execTarget) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  const path = `/data/backups/awm-deploy-${stamp}.db`;
  const cmd = ['node', CLI, 'backup', '--out', path, '--force'];
  // Piped, not inherited: `docker compose exec -T` exits 1 without output when its stdout is a regular file
  // (`node scripts/deploy.mjs > deploy.log`), although the backup itself is written.
  const r =
    execTarget === LEGACY_CONTAINER ? docker(['exec', LEGACY_CONTAINER, ...cmd]) : compose(['exec', '-T', execTarget, ...cmd]);
  if (r.stdout) process.stdout.write(r.stdout);
  if (!opts.dryRun) log(`backup written inside the container volume: ${path}`);
}

async function verify(expectColour) {
  const url = `http://127.0.0.1:${port}/api/health`;
  if (opts.dryRun) return log(`(dry-run) GET ${url} expecting X-AWM-Upstream ${expectColour}`);
  const deadline = Date.now() + 30_000;
  let last = 'no answer';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      const up = res.headers.get('x-awm-upstream') ?? '';
      last = `${res.status} via ${up || '?'}`;
      if (res.status === 200 && up.startsWith(expectColour)) return log(`proxy answers 200 via ${up}`);
    } catch (e) {
      last = String(e.message ?? e);
    }
    await sleep(500);
  }
  fail(`verification through the proxy failed (${url}: ${last}); check \`docker compose ps\` and \`docker compose logs proxy\``);
}

function proxyImageExists() {
  if (opts.dryRun) return true;
  return docker(['image', 'inspect', 'awm-proxy:local'], { mutating: false, allowFail: true }).status === 0;
}

function imageId() {
  if (opts.dryRun) return '(dry-run)';
  return docker(['image', 'inspect', 'awm:local', '-f', '{{.Id}}'], { mutating: false, allowFail: true }).stdout.trim() || '?';
}

async function main() {
  log(`project ${opts.project || '(from docker-compose.yml)'}, port ${port}${opts.dryRun ? ', DRY RUN' : ''}`);
  const legacy = legacyExists();
  if (legacy && !opts.migrateLegacy) {
    fail(
      `a container named "${LEGACY_CONTAINER}" exists: the old single-container layout still holds port ${port}. ` +
        'Switching over costs a ~1-2 s gap once (stop the old container, start the proxy). Re-run with --migrate-legacy to do it.',
    );
  }

  const states = colourStates();
  const running = COLOURS.filter((c) => states[c].running);
  if (running.length > 1) fail(`both colours are running (${running.join(', ')}); stop the one you do not want (docker compose stop <colour>) and retry`);
  const old = running[0] ?? null;
  const next = old === 'awm-blue' ? 'awm-green' : 'awm-blue';
  log(old ? `active colour: ${old}, deploying to ${next}` : `no colour running, starting ${next}`);

  if (opts.build) compose(['build', 'awm-blue'], { inherit: true });
  else log('skipping build (--no-build)');
  // the proxy image bakes in deploy/Caddyfile; build it when asked (--proxy) or when it does not exist yet
  // (first deploy, --migrate-legacy), before anything is stopped
  if (opts.proxy || !proxyImageExists()) compose(['build', 'proxy'], { inherit: true });

  if (!opts.backup) log('skipping backup (--no-backup)');
  else if (legacy) backup(LEGACY_CONTAINER);
  else if (old) backup(old);
  else log('no running colour: nothing to back up');

  compose(['up', '-d', '--no-deps', '--force-recreate', next], { inherit: true });
  await waitHealthy(next);

  if (legacy) {
    log('one-time switch from the legacy container: ~1-2 s gap while the port changes hands');
    docker(['stop', LEGACY_CONTAINER], { inherit: true });
    compose(['up', '-d', 'proxy'], { inherit: true });
    docker(['rm', LEGACY_CONTAINER], { inherit: true });
  } else {
    if (opts.proxy) {
      log('--proxy: recreating the proxy with the new Caddyfile; ~1 s gap while the port changes hands');
      compose(['up', '-d', '--no-deps', '--force-recreate', 'proxy'], { inherit: true });
    } else {
      compose(['up', '-d', '--no-recreate', 'proxy'], { inherit: true });
    }
    if (old) compose(['stop', '-t', String(STOP_TIMEOUT_S), old], { inherit: true });
  }

  await verify(next);
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  log(`done: ${legacy ? LEGACY_CONTAINER : (old ?? 'none')} -> ${next}, image ${imageId()}, ${secs} s`);
}

main().catch((e) => fail(e?.stack ?? String(e)));
