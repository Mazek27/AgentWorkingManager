#!/usr/bin/env node
// Zero-downtime update of the AWM board container (blue/green behind the Caddy proxy).
//
//   node scripts/deploy.mjs [--project <name>] [--no-build] [--no-backup] [--dry-run] [--migrate-legacy] [--proxy] [--llm [--cpu]]
//                           [--rust [--cutover]] [--no-prune] [--skip-disk-check]
//
// --llm starts/updates ONLY the optional GPU LLM service (Ollama, compose profile `gpu`) and waits until it is healthy
// and the embedding model (AWM_EMBED_MODEL, default bge-m3) is pulled; no blue/green, backup or proxy. Honours
// AWM_LLM_PORT (publish on 127.0.0.1), AWM_LLM_VOLUME, AWM_LLM_PULL_TIMEOUT_S (default 1800). Plain deploys never touch it.
// --llm --cpu runs the same service on the CPU (deploy/docker-compose.llm-cpu.yml drops `runtime: nvidia`) and skips the
// nvidia runtime check: for hosts without a GPU or without nvidia-container-toolkit.
// --rust builds and starts the Rust server image (Dockerfile.rust, tag awm-rust:local, deploy/docker-compose.rust.yml
// on top of docker-compose.yml) instead of the Node one; backup and prune run the Rust `awm` binary. Only on a throwaway
// stack: it needs --project <name> other than the real board's and an AWM_PORT other than 4000 (AWM_VOLUME: a new
// volume). Without --rust nothing changes.
// --rust --cutover lifts those three refusals: the live board's idle colour starts on the Rust image while the Node
// colour is drained. Back to Node: a plain `node scripts/deploy.mjs --no-build` (the Node image stays as awm:local).
// --proxy rebuilds and recreates the Caddy proxy (the only way to apply Caddyfile changes; ~1 s gap).
// Run from the repo root. Honours AWM_PORT and AWM_VOLUME (see docker-compose.yml); --project maps to
// `docker compose -p` (a throwaway test project, e.g. `-p awm-zdtest` with AWM_PORT=4100 AWM_VOLUME=awm-zdtest-data).
// Flow: build -> backup (+ prune of old backups) -> start the idle colour -> wait healthy -> make sure the proxy runs -> stop (drain) the
// old colour -> verify through the proxy -> prune. If the new colour never gets healthy the old one keeps serving.
// Disk hygiene: before a build the free space of the repo and Docker data-root filesystems is checked. Under
// AWM_DEPLOY_WARN_FREE_GB (default 10) it warns and prunes build cache older than 24 h and this project's dangling
// images first; under AWM_DEPLOY_MIN_FREE_GB (default 3) it refuses to build (--skip-disk-check only warns). Before the
// build the image the active colour runs is tagged awm:previous (rollback); after a successful deploy this project's
// dangling images plus build cache older than 7 days are pruned (--no-prune skips it). Tagged images are never pruned.
// Host env: compose reads `.env` from the repo root. Run from a linked git worktree (`.git` is a file) that has none,
// the main checkout's `.env` is passed with `--env-file` instead, so a worktree deploy keeps AWM_AUTH, AWM_RATE_LIMIT,
// AWM_ALLOWED_HOSTS and the rest; with no `.env` anywhere it logs that compose defaults apply.
// Dependency-free; works on Windows, Linux and macOS.

import { spawnSync } from 'node:child_process';
import { existsSync, fstatSync, readFileSync, statfsSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const COLOURS = ['awm-blue', 'awm-green'];
const LEGACY_CONTAINER = 'awm';
const HEALTHY_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_S = 40;
const LLM_SERVICE = 'llm';
const LLM_HEALTHY_TIMEOUT_MS = 180_000; // first start: image just built, GPU runtime init
const DEFAULT_PROJECT = 'agentworkingmanager'; // pinned `name:` in docker-compose.yml
const GB = 1024 ** 3;
const minFreeGb = Number(process.env.AWM_DEPLOY_MIN_FREE_GB || 3);
const warnFreeGb = Number(process.env.AWM_DEPLOY_WARN_FREE_GB || 10);

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const opts = parseArgs(process.argv.slice(2));
const IMAGE = opts.rust ? 'awm-rust:local' : 'awm:local';
const PREVIOUS_TAG = opts.rust ? 'awm-rust:previous' : 'awm:previous';
// Backup and prune run in the OLD colour, which at the cutover (and on the way back) holds the other image: pick the
// CLI that container has.
const CLI = [
  'sh',
  '-c',
  'if command -v awm >/dev/null 2>&1; then exec awm "$@"; else exec node packages/server/dist/cli.js "$@"; fi',
  'awm-cli',
];
const envFile = resolveEnvFile(repoRoot);
const envFileVars = readEnvFile(envFile.path);
// the shell wins; otherwise the value compose reads from the same env file (so `.env` alone is enough)
const setting = (name) => (process.env[name] !== undefined ? process.env[name] : envFileVars[name]);
const port = setting('AWM_PORT') || '4000';
const llmPort = setting('AWM_LLM_PORT') || '';
// --llm only: the `gpu` profile enables the llm service; the override files are added only when asked for (--cpu, a host
// port); the first -f must then be docker-compose.yml itself, as the default file lookup is off once -f is given
const llmOverrides = [
  ...(opts.cpu ? ['-f', 'deploy/docker-compose.llm-cpu.yml'] : []),
  ...(llmPort ? ['-f', 'deploy/docker-compose.llm-port.yml'] : []),
];
const llmComposeArgs = [
  '--profile',
  'gpu',
  ...(llmOverrides.length ? ['-f', 'docker-compose.yml', ...llmOverrides] : []),
];
const composeBase = [
  'compose',
  ...(envFile.pass ? ['--env-file', envFile.path] : []),
  ...(opts.project ? ['-p', opts.project] : []),
  ...(opts.rust ? ['-f', 'docker-compose.yml', '-f', 'deploy/docker-compose.rust.yml'] : []),
  ...(opts.llm ? llmComposeArgs : []),
];
const started = Date.now();

const log = (msg) => console.log(`[deploy] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const o = {
    project: '',
    build: true,
    backup: true,
    dryRun: false,
    migrateLegacy: false,
    proxy: false,
    llm: false,
    cpu: false,
    rust: false,
    cutover: false,
    prune: true,
    diskCheck: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--project' || a === '-p') o.project = argv[++i] ?? usage('--project needs a name');
    else if (a === '--no-build') o.build = false;
    else if (a === '--no-backup') o.backup = false;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--migrate-legacy') o.migrateLegacy = true;
    else if (a === '--proxy') o.proxy = true;
    else if (a === '--llm') o.llm = true;
    else if (a === '--cpu') o.cpu = true;
    else if (a === '--rust') o.rust = true;
    else if (a === '--cutover') o.cutover = true;
    else if (a === '--no-prune') o.prune = false;
    else if (a === '--skip-disk-check') o.diskCheck = false;
    else usage(`unknown argument ${a}`);
  }
  if (o.cpu && !o.llm) usage('--cpu only applies to --llm');
  if (o.rust && (o.llm || o.proxy || o.migrateLegacy))
    usage('--rust cannot be combined with --llm, --proxy or --migrate-legacy');
  if (o.cutover && !o.rust) usage('--cutover only applies to --rust');
  if (o.rust && !o.cutover && (!o.project || o.project === DEFAULT_PROJECT))
    usage(
      '--rust needs --project <throwaway name> (never the live project); the Rust image replaces the Node one only with --cutover',
    );
  return o;
}

/**
 * The main checkout of a linked git worktree, or null when `root` is not one. `<root>/.git` is then a file
 * `gitdir: <main>/.git/worktrees/<name>`; that dir's `commondir` (usually `../..`) names `<main>/.git`.
 * Read from the files, no git call (the worktree guard forbids git on the main checkout).
 */
function mainCheckoutOf(root) {
  try {
    const dotGit = join(root, '.git');
    if (!statSync(dotGit).isFile()) return null;
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!m) return null;
    const gitdir = isAbsolute(m[1]) ? m[1] : resolve(root, m[1]);
    let common = null;
    try {
      const c = readFileSync(join(gitdir, 'commondir'), 'utf8').trim();
      if (c) common = isAbsolute(c) ? c : resolve(gitdir, c);
    } catch {}
    if (!common && basename(dirname(gitdir)) === 'worktrees') common = dirname(dirname(gitdir));
    if (!common || basename(common) !== '.git') return null;
    const main = dirname(common);
    return resolve(main) === resolve(root) ? null : main;
  } catch {
    return null;
  }
}

/** The env file compose gets: the repo root's own `.env`, else the main checkout's (with --env-file), else none. */
function resolveEnvFile(root) {
  const own = join(root, '.env');
  if (existsSync(own)) return { path: own, pass: false, source: 'repo root' };
  const main = mainCheckoutOf(root);
  if (main && existsSync(join(main, '.env')))
    return { path: join(main, '.env'), pass: true, source: 'main checkout of this linked worktree, via --env-file' };
  return { path: null, pass: false, source: main ? 'none in this worktree nor in the main checkout' : 'none' };
}

/** KEY=value lines of a compose env file (comments, `export `, quotes handled); {} when absent or unreadable. */
function readEnvFile(path) {
  const vars = {};
  if (!path) return vars;
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return vars;
  }
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    const q = v[0];
    if ((q === '"' || q === "'") && v.indexOf(q, 1) > 0) v = v.slice(1, v.indexOf(q, 1));
    else v = v.replace(/\s+#.*$/, '');
    vars[m[1]] = v;
  }
  return vars;
}

function logEnvFile() {
  if (envFile.path) log(`env file: ${envFile.path} (${envFile.source})`);
  else log(`env file: ${envFile.source}; compose defaults apply (AWM_AUTH, AWM_RATE_LIMIT, AWM_ALLOWED_HOSTS unset)`);
}

function usage(msg) {
  console.error(`[deploy] ${msg}`);
  console.error(
    'usage: node scripts/deploy.mjs [--project <name>] [--no-build] [--no-backup] [--dry-run] [--migrate-legacy] [--proxy] [--llm [--cpu]] [--rust [--cutover]] [--no-prune] [--skip-disk-check]',
  );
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
    if (r.status === 1 && !r.stdout && !r.stderr)
      console.error(
        '[deploy] docker failed silently; if the docker group is missing in this session try `sg docker -c "node scripts/deploy.mjs"`',
      );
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
  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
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
  const out = docker(['ps', '-a', '--filter', `name=^${LEGACY_CONTAINER}$`, '--format', '{{.ID}}'], {
    mutating: false,
  }).stdout;
  return out.trim() !== '';
}

function containerId(service) {
  return compose(['ps', '-q', service], { mutating: false }).stdout.trim().split('\n')[0];
}

function healthOf(service) {
  const id = containerId(service);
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

async function waitHealthy(service, { timeoutMs = HEALTHY_TIMEOUT_MS, keepOnFailure = false } = {}) {
  if (opts.dryRun) {
    log(`(dry-run) wait until ${service} is healthy (max ${timeoutMs / 1000} s)`);
    return;
  }
  log(`waiting for ${service} to become healthy (max ${timeoutMs / 1000} s)`);
  const deadline = Date.now() + timeoutMs;
  let h = '';
  while (Date.now() < deadline) {
    h = healthOf(service);
    if (h === 'healthy') return log(`${service} is healthy`);
    if (h === 'stopped' || h === 'missing') break; // crashed on start: no point waiting
    await sleep(1000);
  }
  console.error(`[deploy] ${service} did not become healthy (last state: ${h}); last logs:`);
  compose(['logs', '--tail', '60', service], { mutating: false, inherit: true, allowFail: true });
  // llm: keep the container (and its model download) for inspection, nothing else depends on it
  if (keepOnFailure) fail(`${service} is not healthy (last state: ${h}); left running for inspection`);
  compose(['stop', service], { allowFail: true });
  compose(['rm', '-f', service], { allowFail: true });
  fail(`${service} removed again; the old colour (if any) keeps serving, nothing else changed`);
}

function backup(execTarget) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  // `.db.gz`: `awm backup` gzips an output ending in `.gz` (AWM-525); retention prunes it with the older raw `.db` files.
  const path = `/data/backups/awm-deploy-${stamp}.db.gz`;
  const cmd = [...CLI, 'backup', '--out', path, '--force'];
  // Piped, not inherited: `docker compose exec -T` exits 1 without output when its stdout is a regular file
  // (`node scripts/deploy.mjs > deploy.log`), although the backup itself is written.
  const r =
    execTarget === LEGACY_CONTAINER
      ? docker(['exec', LEGACY_CONTAINER, ...cmd])
      : compose(['exec', '-T', execTarget, ...cmd]);
  if (r.stdout) process.stdout.write(r.stdout);
  if (!opts.dryRun) log(`backup written inside the container volume: ${path}`);
  pruneBackups(execTarget);
}

/**
 * Applies the server's own backup retention (`awm backup-prune`: AWM_BACKUP_KEEP / AWM_BACKUP_MAX_AGE_DAYS of the
 * container, `applyRetention`) to /data/backups right after the deploy backup, so raw and compressed
 * awm-deploy-*.db[.gz] files do not wait for the 03:00 run. This is the OLD image's CLI: an image from before the
 * command rejects it ("unknown command"), so it is a separate best-effort exec (allowFail) and never fails the deploy.
 */
function pruneBackups(execTarget) {
  const cmd = [...CLI, 'backup-prune', '--dir', '/data/backups'];
  const r =
    execTarget === LEGACY_CONTAINER
      ? docker(['exec', LEGACY_CONTAINER, ...cmd], { allowFail: true })
      : compose(['exec', '-T', execTarget, ...cmd], { allowFail: true });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.status !== 0)
    log('warning: pruning old backups failed (the running image may predate `awm backup-prune`); continuing');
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
  fail(
    `verification through the proxy failed (${url}: ${last}); check \`docker compose ps\` and \`docker compose logs proxy\``,
  );
}

function proxyImageExists() {
  if (opts.dryRun) return true;
  return docker(['image', 'inspect', 'awm-proxy:local'], { mutating: false, allowFail: true }).status === 0;
}

function imageId() {
  if (opts.dryRun) return '(dry-run)';
  return (
    docker(['image', 'inspect', IMAGE, '-f', '{{.Id}}'], { mutating: false, allowFail: true }).stdout.trim() || '?'
  );
}

/** Bytes available on the filesystem holding `path` (the nearest existing, reachable ancestor), or null. */
function freeBytesAt(path) {
  let p = resolve(path);
  for (;;) {
    try {
      const st = statfsSync(p);
      return Number(st.bavail) * Number(st.bsize);
    } catch {
      const up = dirname(p);
      if (up === p) return null;
      p = up;
    }
  }
}

/** Lowest free space of the repo (build context) and the Docker data root, with a label for the log. Non-mutating. */
function diskFree() {
  const r = docker(['info', '--format', '{{.DockerRootDir}}'], { mutating: false, allowFail: true });
  const dockerRoot = r.status === 0 ? r.stdout.trim() : '';
  const where = [['repo', repoRoot], ...(dockerRoot ? [['docker root', dockerRoot]] : [])];
  let min = null;
  for (const [label, path] of where) {
    const bytes = freeBytesAt(path);
    if (bytes !== null && (min === null || bytes < min.bytes)) min = { bytes, label, path };
  }
  return min;
}

const fmtGb = (bytes) => `${(bytes / GB).toFixed(1)} GB`;
const projectLabel = () => `label=com.docker.compose.project=${opts.project || DEFAULT_PROJECT}`;

/** Removes this project's dangling images (never one a container, running or stopped, still uses) and old build cache. */
function prune(cacheAge) {
  docker(['image', 'prune', '-f', '--filter', projectLabel()], { inherit: true, allowFail: true });
  docker(['builder', 'prune', '-f', '--filter', `until=${cacheAge}`], { inherit: true, allowFail: true });
}

/**
 * Before a build: warns and prunes under AWM_DEPLOY_WARN_FREE_GB, refuses under AWM_DEPLOY_MIN_FREE_GB (unless
 * --skip-disk-check). A full disk truncates files and fails the build half way, so it is cheaper to stop here.
 */
function checkDiskSpace() {
  let free = diskFree();
  if (!free) return log('WARNING: cannot read the free disk space, skipping the disk check');
  const report = () => `${fmtGb(free.bytes)} free on the ${free.label} filesystem (${free.path})`;
  if (free.bytes >= warnFreeGb * GB) return log(`disk: ${report()}`);
  log(
    `WARNING: disk: only ${report()}, under ${warnFreeGb} GB; pruning dangling images and build cache older than 24 h`,
  );
  prune('24h');
  free = diskFree() ?? free;
  if (free.bytes >= minFreeGb * GB) return log(`disk: ${report()} after pruning`);
  const hint =
    'free space first: `docker builder prune -f`, `docker image prune -f`, `docker system df`, stale git worktrees ' +
    '(`git worktree list` / `git worktree prune`); see README "Disk space"';
  if (opts.dryRun) return log(`(dry-run) would refuse to build: ${report()}, under ${minFreeGb} GB; ${hint}`);
  if (!opts.diskCheck) return log(`WARNING: ${report()}, under ${minFreeGb} GB; building anyway (--skip-disk-check)`);
  fail(`only ${report()}, under ${minFreeGb} GB (AWM_DEPLOY_MIN_FREE_GB); ${hint}. Override with --skip-disk-check`);
}

/** Image id a service container (running or stopped) was created from, or ''. Non-mutating. */
function containerImage(service) {
  const id = containerId(service);
  if (!id) return '';
  const r = docker(['inspect', '-f', '{{.Image}}', id], { mutating: false, allowFail: true });
  return r.status === 0 ? r.stdout.trim() : '';
}

/**
 * Before the build: tag the image the old colour runs as awm:previous (rollback). It has to happen before the build
 * moves awm:local: with the containerd image store an image that loses its last tag is gone as an image right away,
 * even while a container still runs from it. Real board only (a -p test stack never moves the tag); never fails.
 */
function tagPrevious(old) {
  if (!old || (opts.project && opts.project !== DEFAULT_PROJECT)) return;
  const image = containerImage(old);
  if (!image) return;
  if (!opts.dryRun && docker(['image', 'inspect', image], { mutating: false, allowFail: true }).status !== 0) {
    return log(`the image ${old} runs is no longer tagged, ${PREVIOUS_TAG} not moved`);
  }
  if (docker(['tag', image, PREVIOUS_TAG], { allowFail: true }).status === 0)
    log(`${old}'s image kept for rollback as ${PREVIOUS_TAG}`);
}

/** Id of the image awm:local points at right now ('' when none). Read-only, so it runs under --dry-run too. */
function localImageId() {
  const r = docker(['image', 'inspect', IMAGE, '-f', '{{.Id}}'], { mutating: false, allowFail: true });
  return r.status === 0 ? r.stdout.trim() : '';
}

/**
 * --no-build: awm:local may have been replaced outside this script (`docker load` of an image built on another
 * machine, `docker tag awm:previous awm:local` for a rollback). When the active colour runs a different image than
 * awm:local now, that image loses its last tag the moment the colour stops, so keep it as awm:previous first.
 */
function tagPreviousIfReplaced(old) {
  if (!old) return;
  const running = containerImage(old);
  const local = localImageId();
  if (!running || !local || running === local) return;
  log(`${old} runs ${running.slice(0, 19)} but ${IMAGE} is ${local.slice(0, 19)} (replaced outside this script)`);
  tagPrevious(old);
}

/** After a successful deploy: prune dangling images of this project and old build cache. Never fails the deploy. */
function afterDeploy() {
  if (!opts.prune) return log('skipping prune (--no-prune)');
  prune('168h');
  const free = diskFree();
  if (free && !opts.dryRun) log(`disk: ${fmtGb(free.bytes)} free on the ${free.label} filesystem after pruning`);
}

/**
 * Docker Desktop (a VM) and rootless Docker do not keep the client source address: every published-port connection
 * reaches the proxy as the network gateway, which AWM_LOCAL_PEERS=gateway treats as local (token-free, admin). With the
 * port published beyond loopback that would open the board to the LAN, so there the default becomes "no local peers"
 * (an explicit AWM_LOCAL_PEERS, also empty, always wins). Non-mutating; a failing `docker info` changes nothing.
 */
function guardLocalPeers() {
  const bind = setting('AWM_BIND') || '127.0.0.1';
  if (/^(127\.|::1$|\[::1\]$|localhost$)/.test(bind) || setting('AWM_LOCAL_PEERS') !== undefined) return;
  const r = docker(['info', '--format', '{{.OperatingSystem}}|{{json .SecurityOptions}}'], {
    mutating: false,
    allowFail: true,
  });
  if (r.status !== 0 || !/Docker Desktop|rootless/i.test(r.stdout)) return;
  process.env.AWM_LOCAL_PEERS = '';
  log(
    `WARNING: AWM_BIND=${bind} on Docker Desktop / rootless Docker (client addresses are not preserved): AWM_LOCAL_PEERS defaults to empty, so every client needs the token. Set AWM_LOCAL_PEERS explicitly to override.`,
  );
}

/** Fails early when the docker daemon has no nvidia runtime. Non-mutating (also runs under --dry-run); a failing `docker info` only warns. */
function checkNvidiaRuntime() {
  const r = docker(['info', '--format', '{{json .Runtimes}}'], { mutating: false, allowFail: true });
  if (r.status !== 0) return log('WARNING: `docker info` failed, cannot check for the nvidia runtime');
  if (!/nvidia/i.test(r.stdout)) {
    fail(
      'docker has no "nvidia" runtime: install nvidia-container-toolkit (nvidia-ctk runtime configure --runtime=docker) and restart docker',
    );
  }
  log('nvidia runtime found');
}

/** Last pull/init line of the llm container logs (non-mutating), for the progress output. */
function lastLlmLine() {
  const out = compose(['logs', '--no-color', '--tail', '20', LLM_SERVICE], { mutating: false, allowFail: true }).stdout;
  const lines = out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const init = lines.filter((l) => /\[llm-init\]|pull/i.test(l));
  return (init.length ? init : lines).pop() ?? '(no log output yet)';
}

async function waitModel(model) {
  const timeoutS = Number(setting('AWM_LLM_PULL_TIMEOUT_S')) || 1800;
  if (opts.dryRun) return log(`(dry-run) wait until model ${model} is present in ${LLM_SERVICE} (max ${timeoutS} s)`);
  log(`waiting for model ${model} (pulled by the container in the background, max ${timeoutS} s)`);
  const t0 = Date.now();
  const deadline = t0 + timeoutS * 1000;
  let nextReport = t0 + 15_000;
  while (Date.now() < deadline) {
    if (
      compose(['exec', '-T', LLM_SERVICE, 'ollama', 'show', model], { mutating: false, allowFail: true }).status === 0
    )
      return;
    const h = healthOf(LLM_SERVICE);
    if (h === 'stopped' || h === 'missing')
      fail(`${LLM_SERVICE} stopped while waiting for ${model}; see \`docker compose logs ${LLM_SERVICE}\``);
    if (Date.now() >= nextReport) {
      log(`still waiting for ${model}, ${Math.round((Date.now() - t0) / 1000)} s: ${lastLlmLine()}`);
      nextReport = Date.now() + 15_000;
    }
    await sleep(3000);
  }
  console.error(`[deploy] model ${model} not present after ${timeoutS} s; last logs:`);
  compose(['logs', '--tail', '60', LLM_SERVICE], { mutating: false, inherit: true, allowFail: true });
  fail(`model ${model} missing; ${LLM_SERVICE} left running (the pull may still finish; re-run to wait again)`);
}

async function deployLlm() {
  const model = (setting('AWM_EMBED_MODEL') ?? 'bge-m3').trim();
  const skipModel = model === '' || model.toLowerCase() === 'none';
  log(
    `llm: project ${opts.project || '(from docker-compose.yml)'}, ${opts.cpu ? 'CPU' : 'GPU'}, model ${skipModel ? '(none)' : model}${llmPort ? `, host port 127.0.0.1:${llmPort}` : ''}${opts.dryRun ? ', DRY RUN' : ''}`,
  );
  if (opts.cpu) log('--cpu: no nvidia runtime needed, Ollama runs on the CPU');
  else checkNvidiaRuntime();
  if (opts.build) checkDiskSpace();
  if (opts.build) compose(['build', LLM_SERVICE], { inherit: true });
  else log('skipping build (--no-build)');
  // no --force-recreate: compose recreates only when the image or config changed; --no-deps keeps awm/proxy untouched
  compose(['up', '-d', '--no-deps', LLM_SERVICE], { inherit: true });
  await waitHealthy(LLM_SERVICE, { timeoutMs: LLM_HEALTHY_TIMEOUT_MS, keepOnFailure: true });
  if (skipModel) log('no model requested (AWM_EMBED_MODEL=none), skipping the model wait');
  else await waitModel(model);
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  log(
    `done: llm healthy, model ${skipModel ? '(none)' : `${model} present`}, ${secs} s${llmPort ? `, host port 127.0.0.1:${llmPort}` : ''}`,
  );
}

async function main() {
  logEnvFile();
  if (opts.llm) return deployLlm();
  if (opts.rust && !opts.cutover && port === '4000')
    fail("--rust needs AWM_PORT other than 4000 (the live board's port); use a free port for the test stack");
  // docker-compose.yml names the volume ${AWM_VOLUME:-agentworkingmanager_awm-data}, not scoped by -p: unset = the live database
  if (
    opts.rust &&
    !opts.cutover &&
    (!setting('AWM_VOLUME') || setting('AWM_VOLUME') === 'agentworkingmanager_awm-data')
  )
    fail('--rust needs AWM_VOLUME set to a new volume (unset or agentworkingmanager_awm-data is the live database)');
  log(`project ${opts.project || '(from docker-compose.yml)'}, port ${port}${opts.dryRun ? ', DRY RUN' : ''}`);
  const legacy = legacyExists();
  if (legacy && !opts.migrateLegacy) {
    fail(
      `a container named "${LEGACY_CONTAINER}" exists: the old single-container layout still holds port ${port}. ` +
        'Switching over costs a ~1-2 s gap once (stop the old container, start the proxy). Re-run with --migrate-legacy to do it.',
    );
  }

  guardLocalPeers();
  const states = colourStates();
  const running = COLOURS.filter((c) => states[c].running);
  if (running.length > 1)
    fail(
      `both colours are running (${running.join(', ')}); stop the one you do not want (docker compose stop <colour>) and retry`,
    );
  const old = running[0] ?? null;
  const next = old === 'awm-blue' ? 'awm-green' : 'awm-blue';
  log(old ? `active colour: ${old}, deploying to ${next}` : `no colour running, starting ${next}`);

  if (opts.build || opts.proxy) checkDiskSpace();
  if (opts.build) tagPrevious(old);
  else tagPreviousIfReplaced(old);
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
  afterDeploy();
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  log(`done: ${legacy ? LEGACY_CONTAINER : (old ?? 'none')} -> ${next}, image ${imageId()}, ${secs} s`);
}

main().catch((e) => fail(e?.stack ?? String(e)));
