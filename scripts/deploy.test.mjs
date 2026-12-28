// Tests for scripts/deploy.mjs. Run: node --test scripts/deploy.test.mjs
// deploy.mjs runs as a child process against a fake `docker` first on PATH; no real docker needed
// (except the optional `docker compose config` check, skipped when docker compose is unavailable).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.platform === 'win32' ? 'fake docker needs a POSIX shebang' : false;

let tmp;
let logFile;
let plainRoot;

const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('node:fs');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(a) + '\\n');
if (a[0] === 'info' && a.includes('{{.DockerRootDir}}')) process.stdout.write(process.env.FAKE_ROOT ?? '/');
else if (a[0] === 'info' && a.includes('{{.KernelVersion}}|{{.OperatingSystem}}|{{json .SecurityOptions}}')) {
  const kernel = process.env.FAKE_KERNEL ?? require('node:os').release();
  process.stdout.write(kernel + '|' + (process.env.FAKE_OS ?? 'Ubuntu 24.04|["name=apparmor"]'));
  process.exit(Number(process.env.FAKE_OS_STATUS ?? 0));
} else if (a[0] === 'ps') process.stdout.write(process.env.FAKE_LEGACY ?? '');
else if (a[0] === 'info') process.stdout.write(process.env.FAKE_RUNTIMES ?? '{"nvidia":{},"runc":{}}');
else if (a[0] === 'inspect' && a.includes('{{json .HostConfig.PortBindings}}')) process.stdout.write(process.env.FAKE_BINDINGS ?? '{}');
else if (a[0] === 'compose' && a.includes('-q') && a.includes('proxy')) process.stdout.write(process.env.FAKE_PROXY_ID ?? '');
else if (a[0] === 'inspect' && a.some((x) => x.includes('.Config.Env'))) process.stdout.write(process.env.FAKE_ENV ?? '');
else if (a[0] === 'inspect' && a.some((x) => x.includes('.State.Health'))) process.stdout.write(process.env.FAKE_HEALTH ?? '');
else if (a[0] === 'inspect' && a.includes('{{.Image}}')) process.stdout.write(process.env.FAKE_IMAGE ?? '');
else if (a[0] === 'image' && a[1] === 'inspect' && a.includes('{{.Id}}')) process.stdout.write(process.env.FAKE_LOCAL_ID ?? '');
else if (a[0] === 'compose' && a.includes('ps')) {
  fs.writeFileSync(process.env.FAKE_LOG + '.peers', JSON.stringify(process.env.AWM_LOCAL_PEERS ?? null));
  process.stdout.write(process.env.FAKE_PS ?? '');
}
process.exit(0);
`;

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'awm-deploy-test-'));
  mkdirSync(join(tmp, 'bin'));
  const p = join(tmp, 'bin', 'docker');
  writeFileSync(p, FAKE_DOCKER);
  chmodSync(p, 0o755);
  logFile = join(tmp, 'docker.log');
  plainRoot = fakeRepo('plain');
});

/**
 * A copy of deploy.mjs in `<tmp>/<name>/scripts/`, so the script's repo root is that dir and not this checkout
 * (whose `.env` / linked-worktree `.git` would otherwise change the compose lines). Returns the root.
 */
function fakeRepo(name) {
  const dir = join(tmp, name);
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  copyFileSync(join(root, 'scripts', 'deploy.mjs'), join(dir, 'scripts', 'deploy.mjs'));
  return dir;
}

after(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

/** Runs deploy.mjs with the fake docker; returns output lines and the docker calls it saw. */
function run(args, env = {}, cwd = plainRoot) {
  rmSync(logFile, { force: true });
  const e = {
    ...process.env,
    PATH: `${join(tmp, 'bin')}${delimiter}${process.env.PATH}`,
    FAKE_LOG: logFile,
    AWM_PG_PASSWORD: PG_PASSWORD,
    FAKE_ENV: OLD_PG.FAKE_ENV,
    ...env,
  };
  for (const k of [
    'AWM_PORT',
    'AWM_VOLUME',
    'AWM_BIND',
    'AWM_LOCAL_PEERS',
    'AWM_DATABASE_URL',
    'AWM_DEPLOY_MIN_FREE_GB',
    'AWM_DEPLOY_WARN_FREE_GB',
  ])
    if (!(k in env)) delete e[k];
  const r = spawnSync(process.execPath, ['scripts/deploy.mjs', ...args], {
    cwd,
    env: e,
    encoding: 'utf8',
    timeout: 20_000,
  });
  const calls = existsSync(logFile)
    ? readFileSync(logFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
  const lines = (r.stdout ?? '').split('\n').filter(Boolean);
  return {
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    lines,
    calls,
    dry: lines.filter((l) => l.includes('(dry-run) docker ')),
  };
}

const mutatingCalls = (calls) => calls.filter((c) => c.includes('build') || c.includes('up'));
// The password is generated, and `pg()` asserts for every run that the output never shows it.
const PG_PASSWORD = randomBytes(12).toString('hex');
const pgUrl = (host) => `postgres://awm:${PG_PASSWORD}@${host}:5432/awm`;
const ON_PG = { AWM_DATABASE_URL: pgUrl('postgres'), AWM_PG_PASSWORD: PG_PASSWORD };
const OLD_PG = { FAKE_ENV: `PATH=/bin\nAWM_DATABASE_URL=${pgUrl('postgres')}\n` };

// compose calls only: under ~10 GB free the pre-build prune adds `docker image prune -f` lines (not compose, no -f file)
const composeLines = (dry) => dry.filter((l) => l.includes('(dry-run) docker compose '));

// Disk hygiene: free-space check before a build, prune after a deploy. Huge thresholds force the low-space paths.
const LOW = { AWM_DEPLOY_WARN_FREE_GB: '1000000', AWM_DEPLOY_MIN_FREE_GB: '1000000' };
const ROOMY = { AWM_DEPLOY_WARN_FREE_GB: '0', AWM_DEPLOY_MIN_FREE_GB: '0' };
const pruneLines = (lines) => lines.filter((l) => / (image|builder) prune /.test(l));

test('plain --dry-run reports the free space and prints the post-deploy prune for this project only', { skip }, () => {
  const r = run(['--dry-run'], ROOMY);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    r.lines.some((l) => /\[deploy\] disk: [\d.]+ GB free on the /.test(l)),
    r.stdout,
  );
  const p = pruneLines(r.dry);
  assert.ok(
    p.some((l) => l.includes('docker image prune -f --filter label=com.docker.compose.project=agentworkingmanager')),
    r.stdout,
  );
  assert.ok(
    p.some((l) => l.includes('docker builder prune -f --filter until=168h')),
    r.stdout,
  );
  for (const l of r.dry) assert.doesNotMatch(l, /\bsystem prune\b|prune -a|--all/);
  // the prune comes after the switch-over, never before the new colour is up
  const up = r.dry.findIndex((l) => l.includes('up -d --no-deps --force-recreate awm-blue'));
  const firstPrune = r.dry.findIndex((l) => / prune /.test(l));
  assert.ok(up >= 0 && firstPrune > up, r.stdout);
});

test('--no-prune skips the post-deploy prune; -p prunes only the test project images', { skip }, () => {
  const n = run(['--dry-run', '--no-prune'], ROOMY);
  assert.equal(n.status, 0, n.stderr);
  assert.deepEqual(pruneLines(n.dry), []);
  assert.match(n.stdout, /skipping prune \(--no-prune\)/);
  const t = run(['--dry-run', '-p', 'awm424test'], ROOMY);
  assert.ok(
    t.dry.some((l) => l.includes('image prune -f --filter label=com.docker.compose.project=awm424test')),
    t.stdout,
  );
  assert.ok(!t.dry.some((l) => l.includes('awm:previous')), t.stdout);
});

test('low space under --dry-run warns, prints the pre-build prune and "would refuse", exits 0', { skip }, () => {
  const r = run(['--dry-run'], LOW);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /WARNING: disk: only/);
  assert.ok(
    r.dry.some((l) => l.includes('docker builder prune -f --filter until=24h')),
    r.stdout,
  );
  assert.match(r.stdout, /\(dry-run\) would refuse to build/);
  assert.ok(
    r.dry.some((l) => l.includes('compose build awm-blue')),
    r.stdout,
  );
});

test('low space refuses to build, after pruning first; nothing else changes', { skip }, () => {
  const r = run([], LOW);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /under 1000000 GB \(AWM_DEPLOY_MIN_FREE_GB\).*--skip-disk-check/);
  assert.ok(
    r.calls.some((c) => c.join(' ') === 'builder prune -f --filter until=24h'),
    JSON.stringify(r.calls),
  );
  assert.ok(
    r.calls.some((c) => c.join(' ') === 'image prune -f --filter label=com.docker.compose.project=agentworkingmanager'),
  );
  assert.deepEqual(mutatingCalls(r.calls), []);
});

test('--skip-disk-check only warns and builds', { skip }, () => {
  const r = run(['--skip-disk-check'], LOW);
  assert.match(r.stdout, /building anyway \(--skip-disk-check\)/);
  assert.ok(
    r.calls.some((c) => c.includes('build') && c.includes('awm-blue')),
    JSON.stringify(r.calls),
  );
});

test('--no-build skips the disk check', { skip }, () => {
  const r = run(['--dry-run', '--no-build'], LOW);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /disk:|would refuse/);
});

test('awm:previous is tagged from the active colour before the build, never from a -p test stack', { skip }, () => {
  const env = { ...ROOMY, FAKE_PS: '{"Service":"awm-green","State":"running"}', FAKE_IMAGE: 'sha256:0ld' };
  const r = run(['--dry-run'], env);
  assert.equal(r.status, 0, r.stderr);
  const tag = r.dry.findIndex((l) => l.includes('docker tag sha256:0ld awm:previous'));
  const build = r.dry.findIndex((l) => l.includes('compose build awm-blue'));
  assert.ok(tag >= 0 && build > tag, r.stdout);
  const t = run(['--dry-run', '-p', 'awm424test'], env);
  assert.ok(!t.dry.some((l) => l.includes('awm:previous')), t.stdout);
});

test('--no-build tags awm:previous only when awm:local no longer is the image the active colour runs (docker load, rollback)', {
  skip,
}, () => {
  const env = { ...ROOMY, FAKE_PS: '{"Service":"awm-green","State":"running"}', FAKE_IMAGE: 'sha256:0ld' };
  const same = run(['--dry-run', '--no-build'], { ...env, FAKE_LOCAL_ID: 'sha256:0ld' });
  assert.equal(same.status, 0, same.stderr);
  assert.ok(!same.dry.some((l) => l.includes('awm:previous')), same.stdout);
  const replaced = run(['--dry-run', '--no-build'], { ...env, FAKE_LOCAL_ID: 'sha256:l0aded' });
  assert.equal(replaced.status, 0, replaced.stderr);
  const tag = replaced.dry.findIndex((l) => l.includes('docker tag sha256:0ld awm:previous'));
  const up = replaced.dry.findIndex((l) => l.includes('up -d --no-deps --force-recreate awm-blue'));
  assert.ok(tag >= 0 && up > tag, replaced.stdout);
  assert.match(replaced.stdout, /replaced outside this script/);
  const unknown = run(['--dry-run', '--no-build'], { ...env, FAKE_LOCAL_ID: '' });
  assert.ok(!unknown.dry.some((l) => l.includes('awm:previous')), unknown.stdout);
  const test = run(['--dry-run', '--no-build', '-p', 'awm471test'], { ...env, FAKE_LOCAL_ID: 'sha256:l0aded' });
  assert.ok(!test.dry.some((l) => l.includes('awm:previous')), test.stdout);
});

test('the deploy backup inside the active colour is a compressed awm-deploy-<stamp>.dump', { skip }, () => {
  const r = run(['--dry-run', '--no-build'], {
    ...ROOMY,
    FAKE_PS: '{"Service":"awm-green","State":"running"}',
  });
  assert.equal(r.status, 0, r.stderr);
  const line = r.dry.find((l) => l.includes(' backup --out '));
  assert.ok(line, r.stdout);
  assert.match(line, /exec -T awm-green awm backup --out \/data\/backups\/awm-deploy-\d{8}-\d{6}\.dump --force/);
});

test('the deploy backup is followed by a best-effort backup-prune with the container retention', { skip }, () => {
  const r = run(['--dry-run', '--no-build'], {
    ...ROOMY,
    FAKE_PS: '{"Service":"awm-green","State":"running"}',
  });
  assert.equal(r.status, 0, r.stderr);
  const b = r.dry.findIndex((l) => l.includes(' backup --out '));
  const p = r.dry.findIndex((l) => l.includes(' backup-prune --dir /data/backups'));
  assert.ok(b >= 0 && p > b, r.stdout);
  assert.match(r.dry[p], /exec -T awm-green awm backup-prune --dir \/data\/backups$/);
  const none = run(['--dry-run', '--no-build', '--no-backup'], {
    ...ROOMY,
    FAKE_PS: '{"Service":"awm-green","State":"running"}',
  });
  assert.ok(!none.dry.some((l) => l.includes('backup-prune')), none.stdout);
});

/** `<tmp>/<name>/main` (a main checkout with `.git/worktrees/wt`) and its linked worktree `<tmp>/<name>/wt`. */
function fakeWorktree(name, { mainEnv = false, wtEnv = false, commondir = true } = {}) {
  const base = join(tmp, name);
  const main = join(base, 'main');
  const gitdir = join(main, '.git', 'worktrees', 'wt');
  mkdirSync(gitdir, { recursive: true });
  if (commondir) writeFileSync(join(gitdir, 'commondir'), '../..\n');
  const wt = fakeRepo(join(name, 'wt'));
  writeFileSync(join(wt, '.git'), `gitdir: ${gitdir}\n`);
  if (mainEnv) writeFileSync(join(main, '.env'), 'AWM_AUTH=off\n');
  if (wtEnv) writeFileSync(join(wt, '.env'), 'AWM_AUTH=off\n');
  return { main, wt };
}

const RUNNING = { ...ROOMY, FAKE_PS: '{"Service":"awm-green","State":"running"}' };

test('env file: a .env in the repo root wins; compose reads it itself, no --env-file', { skip }, () => {
  const { wt } = fakeWorktree('env-own', { mainEnv: true, wtEnv: true });
  const r = run(['--dry-run', '--no-build'], RUNNING, wt);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    r.lines.some((l) => l === `[deploy] env file: ${join(wt, '.env')} (repo root)`),
    r.stdout,
  );
  assert.ok(!r.stdout.includes('--env-file'), r.stdout);
});

test('env file: a linked worktree without .env passes the main checkout .env to every compose call', { skip }, () => {
  for (const commondir of [true, false]) {
    const { main, wt } = fakeWorktree(`env-main-${commondir}`, { mainEnv: true, commondir });
    const r = run(['--dry-run', '--no-build'], RUNNING, wt);
    assert.equal(r.status, 0, r.stderr);
    const envPath = join(main, '.env');
    assert.match(r.stdout, /env file: .*main checkout of this linked worktree, via --env-file/);
    const calls = r.calls.filter((c) => c[0] === 'compose');
    const dry = composeLines(r.dry);
    assert.ok(calls.length > 0 && dry.length > 1, r.stdout);
    for (const c of calls) assert.deepEqual(c.slice(1, 3), ['--env-file', envPath]);
    for (const l of dry) assert.ok(l.includes(`docker compose --env-file ${envPath} `), l);
  }
});

test('env file: none anywhere logs that compose defaults apply and passes no --env-file', { skip }, () => {
  const { wt } = fakeWorktree('env-none');
  const r = run(['--dry-run', '--no-build'], RUNNING, wt);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /env file: none in this worktree nor in the main checkout; compose defaults apply/);
  assert.ok(!r.stdout.includes('--env-file'), r.stdout);
  const plain = run(['--dry-run', '--no-build'], RUNNING);
  assert.match(plain.stdout, /env file: none; compose defaults apply/);
});

// guardLocalPeers: `peers` is the AWM_LOCAL_PEERS that compose sees (null = unset, compose default applies).
const DESKTOP = { FAKE_OS: 'Docker Desktop|["name=seccomp,profile=unconfined"]' };
const LAN = { AWM_BIND: '0.0.0.0' };
const WARNING = /WARNING: AWM_BIND=.+ and Docker is not known to keep client addresses/;

function guard(env, cwd) {
  rmSync(`${logFile}.peers`, { force: true });
  const r = run(['--dry-run', '--no-build'], { ...ROOMY, ...env }, cwd);
  assert.equal(r.status, 0, r.stderr);
  return { warned: WARNING.test(r.stdout), peers: JSON.parse(readFileSync(`${logFile}.peers`, 'utf8')) };
}
const CLOSED = { warned: true, peers: '' };
const UNTOUCHED = { warned: false, peers: null };

test('local peers: published beyond loopback, anything but a known native daemon gets no local peers', { skip }, () => {
  assert.deepEqual(guard({ ...LAN, ...DESKTOP }), CLOSED);
  const rootless = { FAKE_OS: 'Ubuntu 24.04|["name=seccomp,profile=builtin","name=rootless"]' };
  assert.deepEqual(guard({ ...LAN, ...rootless }), CLOSED);
  // a VM daemon (Colima, Lima, Podman machine, OrbStack): another kernel than this machine's
  assert.deepEqual(guard({ ...LAN, FAKE_KERNEL: '6.8.0-vm' }), CLOSED);
  assert.deepEqual(guard({ ...LAN, FAKE_OS_STATUS: '1' }), CLOSED);
  assert.deepEqual(guard({ AWM_BIND: '[::]' }), CLOSED);
  const dir = fakeRepo('lan-env');
  writeFileSync(join(dir, '.env'), 'AWM_BIND=0.0.0.0\n');
  assert.deepEqual(guard(DESKTOP, dir), CLOSED);
});

test('local peers: a native Linux daemon keeps the gateway', { skip: skip || process.platform !== 'linux' }, () => {
  assert.deepEqual(guard(LAN), { warned: false, peers: 'gateway' });
});

test('local peers: a VM kernel this machine shares with the daemon gets no local peers', { skip }, () => {
  const preload = join(tmp, 'vm-kernel.cjs');
  writeFileSync(
    preload,
    "require('node:os').release = () => process.env.VM_KERNEL;\nrequire('node:module').syncBuiltinESMExports();\n",
  );
  for (const VM_KERNEL of ['5.15.167.4-microsoft-standard-WSL2', '6.10.14-linuxkit', '6.12.0-orbstack-00001'])
    assert.deepEqual(guard({ ...LAN, VM_KERNEL, NODE_OPTIONS: `--require ${preload}` }), CLOSED, VM_KERNEL);
});

test('local peers: an IPv6 address, configured or still published, gets no local peers', { skip }, () => {
  const proxy = (...ips) => ({
    FAKE_PROXY_ID: 'abc',
    FAKE_BINDINGS: JSON.stringify({ '4000/tcp': ips.map((HostIp) => ({ HostIp, HostPort: '4000' })) }),
  });
  assert.deepEqual(guard({ AWM_BIND: '[::]', ...proxy('0.0.0.0') }), CLOSED);
  assert.deepEqual(guard({ ...LAN, ...proxy('::') }), CLOSED);
  assert.deepEqual(guard({ ...LAN, ...proxy('0.0.0.0', '::') }), CLOSED);
  assert.deepEqual(guard({ ...LAN, ...proxy('') }), CLOSED);
});

test('local peers: a proxy still published on the LAN counts, whatever AWM_BIND says now', { skip }, () => {
  const proxy = (HostIp) => ({
    ...DESKTOP,
    FAKE_PROXY_ID: 'abc',
    FAKE_BINDINGS: JSON.stringify({ '4000/tcp': [{ HostIp, HostPort: '4000' }] }),
  });
  for (const ip of ['0.0.0.0', '192.168.1.5']) assert.deepEqual(guard(proxy(ip)), CLOSED, ip);
  assert.deepEqual(guard(proxy('127.0.0.1')), UNTOUCHED);
});

test('local peers: an explicit AWM_LOCAL_PEERS, also empty, wins', { skip }, () => {
  for (const v of ['gateway', ''])
    assert.deepEqual(guard({ ...LAN, ...DESKTOP, AWM_LOCAL_PEERS: v }), { warned: false, peers: v });
});

test('local peers: a loopback bind changes nothing', { skip }, () => {
  assert.deepEqual(guard(DESKTOP), UNTOUCHED);
  for (const AWM_BIND of ['127.0.0.1', 'localhost', '::1', '[::1]'])
    assert.deepEqual(guard({ ...DESKTOP, AWM_BIND }), UNTOUCHED, AWM_BIND);
});

const OLD_SQLITE = ['PATH=/bin\nAWM_DATABASE_URL=\n', 'PATH=/bin\nAWM_DB_PATH=/data/awm.db\n'];
const PG_UP = 'up -d --no-deps --no-recreate postgres';

function pg(args, env, cwd) {
  const r = run(['--no-build', ...args], { ...RUNNING, ...env }, cwd);
  assert.ok(!`${r.stdout}${r.stderr}${JSON.stringify(r.calls)}`.includes(PG_PASSWORD), 'the password was printed');
  for (const l of [...r.dry, ...r.calls.map((c) => c.join(' '))]) {
    assert.doesNotMatch(l, /(stop|rm|--force-recreate)\b.* postgres$/);
    assert.doesNotMatch(l, /volume|down/);
  }
  return r;
}

/** Asserts that the lines containing `parts` appear in this order in the dry-run output. */
function assertOrder(r, ...parts) {
  assert.equal(r.status, 0, r.stderr);
  const at = parts.map((p) => r.lines.findIndex((l) => l.includes(p)));
  assert.ok(
    at.every((n, i) => n >= 0 && (i === 0 || n > at[i - 1])),
    `${parts} at ${at}\n${r.stdout}`,
  );
}
const NEW_UP = 'up -d --no-deps --force-recreate awm-blue';

test('postgres: healthy postgres, then a .dump backup, then the new colour; also with the URL in .env or unset', {
  skip,
}, () => {
  const dir = fakeRepo('pg-env');
  writeFileSync(join(dir, '.env'), `AWM_PG_PASSWORD=${PG_PASSWORD}\nAWM_DATABASE_URL=${pgUrl('postgres')}\n`);
  for (const r of [
    pg(['--dry-run'], ON_PG),
    pg(['--dry-run'], {}, dir),
    pg(['--dry-run'], {}),
    pg(['--dry-run'], { AWM_DATABASE_URL: '' }),
  ]) {
    assertOrder(
      r,
      PG_UP,
      'wait until postgres is healthy',
      '.dump --force',
      'backup-prune',
      NEW_UP,
      'stop -t 40 awm-green',
    );
    assert.doesNotMatch(r.stdout, /\.db\.gz|--db /);
  }
});

test('an old colour without a PostgreSQL URL (SQLite) is refused before anything changes', { skip }, () => {
  for (const FAKE_ENV of OLD_SQLITE) {
    const r = pg([], { FAKE_ENV });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /awm-green runs without a PostgreSQL URL.*302c74ee.*awm:last-sqlite/);
    assert.deepEqual(mutatingCalls(r.calls), []);
  }
});

test('a lost AWM_DATABASE_URL is refused when the old colour is on an external server', { skip }, () => {
  const r = pg([], { FAKE_ENV: `AWM_DATABASE_URL=${pgUrl('db.example.com')}\n` });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /AWM_DATABASE_URL is not set/);
  assert.deepEqual(mutatingCalls(r.calls), []);
});

test('a leftover legacy container is refused', { skip }, () => {
  const r = run(['--dry-run'], { FAKE_LEGACY: 'abc' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /a container named "awm" exists.*302c74ee/);
  assert.deepEqual(mutatingCalls(r.calls), []);
});

test('postgres: a missing password or a malformed URL stops before anything changes', { skip }, () => {
  for (const [env, error] of [
    [{ ...ON_PG, AWM_PG_PASSWORD: '' }, /AWM_PG_PASSWORD is not set/],
    [{ AWM_PG_PASSWORD: '' }, /AWM_PG_PASSWORD is not set/],
    [{ AWM_PG_PASSWORD: `${PG_PASSWORD}@x` }, /needs percent-encoding/],
    [{ AWM_DATABASE_URL: 'sqlite:/data/awm.db' }, /must be a postgres/],
    [{ ...ON_PG, AWM_DATABASE_URL: `postgres://awm:${PG_PASSWORD}/x@postgres:5432/awm` }, /not a valid URL/],
  ]) {
    const r = pg([], env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, error);
    assert.deepEqual(mutatingCalls(r.calls), []);
  }
});

test('postgres: an unhealthy postgres stops the deploy, both it and the old colour stay', { skip }, () => {
  const r = pg([], { ...ON_PG, FAKE_HEALTH: 'stopped' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /postgres is not healthy and was left as it is; the old colour \(if any\) keeps serving/);
  const lines = r.calls.map((c) => c.join(' '));
  assert.ok(lines.includes(`compose ${PG_UP}`), lines.join('\n'));
  assert.ok(!lines.some((l) => /backup|awm-blue| stop | rm /.test(l)), lines.join('\n'));
});

test('postgres: an external database is used but the compose service is not started', { skip }, () => {
  const url = pgUrl('db.example.com');
  const r = pg(['--dry-run'], { AWM_DATABASE_URL: url, FAKE_ENV: `AWM_DATABASE_URL=${url}\n` });
  assertOrder(r, 'external PostgreSQL', '.dump --force', NEW_UP);
  assert.ok(!r.stdout.includes(PG_UP), r.stdout);
});
