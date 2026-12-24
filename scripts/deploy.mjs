#!/usr/bin/env node
// Zero-downtime update of the AWM board container (blue/green behind the Caddy proxy).
//
//   node scripts/deploy.mjs [--project <name>] [--no-build] [--no-backup] [--dry-run] [--migrate-legacy] [--proxy]
//                           [--no-prune] [--skip-disk-check]
//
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
// PostgreSQL: AWM_DATABASE_URL (shell, else the env file) = postgres://... When its host is the compose service `postgres`,
// that service is started if needed (AWM_PG_PASSWORD required) and must be healthy before the backup and the new colour;
// it is never stopped, removed or recreated here. An external database is only used, not managed. The backup follows the
// database the OLD colour runs on: pg_dump `.dump` or SQLite `.db.gz`. Both colours share the database for a moment, so
// migrations must be expand/contract as on SQLite; the server serialises them with an advisory lock. The two databases
// are not synced: a deploy that changes from one to the other serves whatever the new one holds, so copy the data first.
// The disk thresholds stay 3 / 10 GB with PostgreSQL: the postgres image is a one-time ~0.45 GB, the pg client is part of
// the server image, and the volume lies on the Docker data root that is checked anyway (its WAL stays around
// max_wal_size, 1 GB, under the 3 GB floor). The prunes take only images and build cache, never a volume.
// Dependency-free; works on Windows, Linux and macOS.

import { spawnSync } from 'node:child_process';
import { existsSync, fstatSync, readFileSync, statfsSync, statSync } from 'node:fs';
import { release } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const COLOURS = ['awm-blue', 'awm-green'];
const LEGACY_CONTAINER = 'awm';
const HEALTHY_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_S = 40;
const DEFAULT_PROJECT = 'agentworkingmanager'; // pinned `name:` in docker-compose.yml
const GB = 1024 ** 3;
const minFreeGb = Number(process.env.AWM_DEPLOY_MIN_FREE_GB || 3);
const warnFreeGb = Number(process.env.AWM_DEPLOY_WARN_FREE_GB || 10);

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const opts = parseArgs(process.argv.slice(2));
const IMAGE = 'awm:local';
const PREVIOUS_TAG = 'awm:previous';
const PG_SERVICE = 'postgres';
// Backup and prune run in the OLD colour. After a manual rollback to the last Node image (awm:node-before-cutover) that
// container has no `awm` binary: fall back to its CLI.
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
const composeBase = [
  'compose',
  ...(envFile.pass ? ['--env-file', envFile.path] : []),
  ...(opts.project ? ['-p', opts.project] : []),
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
    else if (a === '--no-prune') o.prune = false;
    else if (a === '--skip-disk-check') o.diskCheck = false;
    else usage(`unknown argument ${a}`);
  }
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
    'usage: node scripts/deploy.mjs [--project <name>] [--no-build] [--no-backup] [--dry-run] [--migrate-legacy] [--proxy] [--no-prune] [--skip-disk-check]',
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

async function waitHealthy(service, { timeoutMs = HEALTHY_TIMEOUT_MS, remove = true } = {}) {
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
  if (!remove) fail(`${service} is not healthy and was left as it is; the old colour (if any) keeps serving`);
  compose(['stop', service], { allowFail: true });
  compose(['rm', '-f', service], { allowFail: true });
  fail(`${service} removed again; the old colour (if any) keeps serving, nothing else changed`);
}

// same test as the server and `awm backup` (crates/awm-db/src/pg_backup.rs)
const isPostgresUrl = (url) => /^postgres(ql)?:\/\//.test(url ?? '');

/** True when the configured database is the compose service `postgres`. Fails on bad settings; never prints the URL. */
function usesComposePostgres() {
  const url = setting('AWM_DATABASE_URL');
  if (!isPostgresUrl(url)) return false;
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    fail('AWM_DATABASE_URL is not a valid URL (percent-encode special characters in the password)');
  }
  if (host !== PG_SERVICE) {
    log('database: external PostgreSQL (AWM_DATABASE_URL), not managed by this script');
    return false;
  }
  if (!setting('AWM_PG_PASSWORD'))
    fail(
      `AWM_DATABASE_URL points at the compose service ${PG_SERVICE}, but AWM_PG_PASSWORD is not set (host .env or shell)`,
    );
  log(`database: PostgreSQL, compose service ${PG_SERVICE}`);
  return true;
}

/** True when a running colour was started on PostgreSQL. Its own env decides: the env file may already name another database. */
function runsOnPostgres(target) {
  const id = target === LEGACY_CONTAINER ? target : containerId(target);
  const env = docker(['inspect', '-f', '{{range .Config.Env}}{{println .}}{{end}}', id], { mutating: false }).stdout;
  return env.split('\n').some((l) => isPostgresUrl(l.match(/^AWM_DATABASE_URL=(.*)/)?.[1]));
}

/** The new colour on another kind of database than the old one: refuse when it looks like a missing `.env`, else warn. */
function checkDatabaseSwitch(old, oldOnPg) {
  const url = setting('AWM_DATABASE_URL');
  if (oldOnPg === isPostgresUrl(url)) return;
  if (oldOnPg && url === undefined)
    fail(
      `${old} runs on PostgreSQL but AWM_DATABASE_URL is not set, so the new colour would serve the old SQLite file. ` +
        'Set it in the host .env (set it to empty to go back to SQLite on purpose)',
    );
  const [from, to] = oldOnPg ? ['PostgreSQL', 'SQLite'] : ['SQLite', 'PostgreSQL'];
  log(`WARNING: database switch ${from} -> ${to}: only data already copied to ${to} is served after this deploy`);
}

function backup(execTarget, onPg) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  // `.db.gz`: `awm backup` gzips an output ending in `.gz` (AWM-525); retention prunes it with the older raw `.db` files.
  // `.dump`: on PostgreSQL it is a pg_dump file, and it refuses a SQLite name.
  const path = `/data/backups/awm-deploy-${stamp}.${onPg ? 'dump' : 'db.gz'}`;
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
 * awm-deploy-* files do not wait for the 03:00 run. This is the OLD image's CLI: an image from before the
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
  const url = `http://127.0.0.1:${port}/api/health?ready=1`;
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

const isLoopback = (address) => /^(127\.|::1$|\[::1\]$|localhost$)/.test(address);

/**
 * The addresses the existing proxy publishes on. A plain deploy does not recreate the proxy, so it can still be on the
 * LAN after AWM_BIND changed. Unknown (no HostIp, a failing inspect) counts as every address, IPv6 included.
 */
function publishedAddresses() {
  const id = compose(['ps', '-a', '-q', 'proxy'], { mutating: false }).stdout.trim().split('\n')[0];
  if (!id) return [];
  const r = docker(['inspect', '-f', '{{json .HostConfig.PortBindings}}', id], { mutating: false, allowFail: true });
  if (r.status !== 0) return ['::'];
  const bindings = Object.values(JSON.parse(r.stdout || '{}') ?? {}).flat();
  return bindings.map((b) => b?.HostIp || '::');
}

/**
 * AWM_LOCAL_PEERS=gateway makes the network gateway a token-free admin. With the port published beyond loopback that is
 * safe only when Docker keeps client addresses, so it is chosen only for a positively native daemon: it runs this
 * machine's own Linux kernel (a VM does not), that is not a VM kernel, it is not Docker Desktop or rootless, and every
 * address beyond loopback, configured or published now, is IPv4 (IPv6 goes through the userland proxy). Anything else,
 * a failing `docker info` too, gets no local peers. An explicit AWM_LOCAL_PEERS, also
 * empty, always wins. Non-mutating.
 */
function guardLocalPeers() {
  const binds = [setting('AWM_BIND') || '127.0.0.1', ...publishedAddresses()].filter((a) => !isLoopback(a));
  if (!binds.length || setting('AWM_LOCAL_PEERS') !== undefined) return;
  const bind = [...new Set(binds)].join(', ');
  const r = docker(['info', '--format', '{{.KernelVersion}}|{{.OperatingSystem}}|{{json .SecurityOptions}}'], {
    mutating: false,
    allowFail: true,
  });
  const native =
    r.status === 0 &&
    process.platform === 'linux' &&
    !binds.some((a) => a.includes(':')) &&
    r.stdout.split('|')[0] === release() &&
    !/microsoft|linuxkit|orbstack/i.test(release()) &&
    !/Docker Desktop|rootless/i.test(r.stdout);
  process.env.AWM_LOCAL_PEERS = native ? 'gateway' : '';
  log(
    native
      ? `AWM_BIND=${bind} on a native Docker daemon: AWM_LOCAL_PEERS=gateway (clients on this host need no token)`
      : `WARNING: AWM_BIND=${bind} and Docker is not known to keep client addresses: AWM_LOCAL_PEERS is empty, so every client needs the token. Set AWM_LOCAL_PEERS explicitly to override.`,
  );
}

async function main() {
  logEnvFile();
  log(`project ${opts.project || '(from docker-compose.yml)'}, port ${port}${opts.dryRun ? ', DRY RUN' : ''}`);
  const legacy = legacyExists();
  if (legacy && !opts.migrateLegacy) {
    fail(
      `a container named "${LEGACY_CONTAINER}" exists: the old single-container layout still holds port ${port}. ` +
        'Switching over costs a ~1-2 s gap once (stop the old container, start the proxy). Re-run with --migrate-legacy to do it.',
    );
  }

  const composePg = usesComposePostgres();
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
  const active = legacy ? LEGACY_CONTAINER : old;
  const oldOnPg = active !== null && runsOnPostgres(active);
  if (active) checkDatabaseSwitch(active, oldOnPg);

  if (opts.build || opts.proxy) checkDiskSpace();
  if (opts.build) tagPrevious(old);
  else tagPreviousIfReplaced(old);
  if (opts.build) compose(['build', 'awm-blue'], { inherit: true });
  else log('skipping build (--no-build)');
  // the proxy image bakes in deploy/Caddyfile; build it when asked (--proxy) or when it does not exist yet
  // (first deploy, --migrate-legacy), before anything is stopped
  if (opts.proxy || !proxyImageExists()) compose(['build', 'proxy'], { inherit: true });

  if (composePg) {
    compose(['up', '-d', '--no-deps', '--no-recreate', PG_SERVICE], { inherit: true });
    await waitHealthy(PG_SERVICE, { remove: false });
  }

  if (!opts.backup) log('skipping backup (--no-backup)');
  else if (active) backup(active, oldOnPg);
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
