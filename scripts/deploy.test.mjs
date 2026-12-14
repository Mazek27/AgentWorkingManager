// Tests for scripts/deploy.mjs (--llm flow, compose profile). Run: node --test scripts/deploy.test.mjs
// deploy.mjs runs as a child process against a fake `docker` first on PATH; no real docker needed
// (except the optional `docker compose config` check, skipped when docker compose is unavailable).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
else if (a[0] === 'info') process.stdout.write(process.env.FAKE_RUNTIMES ?? '{"nvidia":{},"runc":{}}');
else if (a[0] === 'inspect' && a.includes('{{.Image}}')) process.stdout.write(process.env.FAKE_IMAGE ?? '');
else if (a[0] === 'image' && a[1] === 'inspect' && a.includes('{{.Id}}')) process.stdout.write(process.env.FAKE_LOCAL_ID ?? '');
else if (a[0] === 'compose' && a.includes('ps')) process.stdout.write(process.env.FAKE_PS ?? '');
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
  const e = { ...process.env, PATH: `${join(tmp, 'bin')}${delimiter}${process.env.PATH}`, FAKE_LOG: logFile, ...env };
  for (const k of [
    'AWM_LLM_PORT',
    'AWM_EMBED_MODEL',
    'AWM_PORT',
    'AWM_VOLUME',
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
// compose calls only: under ~10 GB free the pre-build prune adds `docker image prune -f` lines (not compose, no -f file)
const composeLines = (dry) => dry.filter((l) => l.includes('(dry-run) docker compose '));

test('--llm --dry-run prints build/up for the gpu profile only', { skip }, () => {
  const r = run(['--llm', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    r.dry.some((l) => l.includes('docker compose --profile gpu build llm')),
    r.stdout,
  );
  assert.ok(
    r.dry.some((l) => l.includes('docker compose --profile gpu up -d --no-deps llm')),
    r.stdout,
  );
  for (const l of r.dry) assert.doesNotMatch(l, /awm-blue|awm-green|proxy|backup/);
  assert.deepEqual(mutatingCalls(r.calls), []);
  assert.ok(r.calls.some((c) => c[0] === 'info'));
});

test('--llm with -p and AWM_LLM_PORT adds the port override file', { skip }, () => {
  const r = run(['--llm', '--dry-run', '-p', 'awm-llmtest'], { AWM_LLM_PORT: '11500' });
  assert.equal(r.status, 0, r.stderr);
  const want = '-p awm-llmtest --profile gpu -f docker-compose.yml -f deploy/docker-compose.llm-port.yml';
  assert.ok(r.dry.length >= 2);
  for (const l of composeLines(r.dry)) assert.ok(l.includes(want), l);
  assert.match(r.lines.at(-1), /127\.0\.0\.1:11500/);
});

test('--llm without AWM_LLM_PORT uses no -f', { skip }, () => {
  const r = run(['--llm', '--dry-run']);
  for (const l of composeLines(r.dry)) assert.doesNotMatch(l, / -f /);
});

test('--llm fails without an nvidia runtime', { skip }, () => {
  const r = run(['--llm', '--dry-run'], { FAKE_RUNTIMES: '{"runc":{}}' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /nvidia-container-toolkit/);
  assert.deepEqual(r.dry, []);
});

test('--llm --cpu adds the cpu override and needs no nvidia runtime', { skip }, () => {
  const r = run(['--llm', '--cpu', '--dry-run'], { FAKE_RUNTIMES: '{"runc":{}}' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.dry.length >= 2);
  for (const l of composeLines(r.dry))
    assert.ok(l.includes('--profile gpu -f docker-compose.yml -f deploy/docker-compose.llm-cpu.yml '), l);
  assert.ok(
    r.dry.some((l) => l.includes('up -d --no-deps llm')),
    r.stdout,
  );
  assert.match(r.stdout, /llm: .*, CPU, model bge-m3/);
  assert.ok(!r.calls.some((c) => c[0] === 'info' && c.includes('{{json .Runtimes}}')), JSON.stringify(r.calls));
  const p = run(['--llm', '--cpu', '--dry-run'], { AWM_LLM_PORT: '11500' });
  for (const l of composeLines(p.dry))
    assert.ok(
      l.includes('-f docker-compose.yml -f deploy/docker-compose.llm-cpu.yml -f deploy/docker-compose.llm-port.yml'),
      l,
    );
});

test('--cpu without --llm is rejected', { skip }, () => {
  const r = run(['--cpu', '--dry-run']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--cpu only applies to --llm/);
  assert.deepEqual(r.calls, []);
});

test('--llm --no-build prints no build line', { skip }, () => {
  const r = run(['--llm', '--no-build', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.dry.some((l) => / build( |$)/.test(l)), r.stdout);
  assert.ok(r.dry.some((l) => l.includes('up -d --no-deps llm')));
});

test('AWM_EMBED_MODEL=none skips the model wait', { skip }, () => {
  const r = run(['--llm', '--dry-run'], { AWM_EMBED_MODEL: 'none' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /skipping the model wait/);
  assert.doesNotMatch(r.stdout, /wait until model/);
  const d = run(['--llm', '--dry-run']);
  assert.match(d.stdout, /wait until model bge-m3/);
});

test('AWM_EMBED_MODEL comes from the repo .env when the shell does not set it; the shell wins', { skip }, () => {
  const dir = fakeRepo('envmodel');
  writeFileSync(join(dir, '.env'), '# c\nAWM_AUTH=off\nexport AWM_EMBED_MODEL="hf.co/x/bge-m3-GGUF:Q8_0" # note\n');
  const r = run(['--llm', '--cpu', '--dry-run'], {}, dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /model hf\.co\/x\/bge-m3-GGUF:Q8_0/);
  assert.match(r.stdout, /wait until model hf\.co\/x\/bge-m3-GGUF:Q8_0 /);
  const s = run(['--llm', '--cpu', '--dry-run'], { AWM_EMBED_MODEL: 'nomic-embed-text' }, dir);
  assert.match(s.stdout, /wait until model nomic-embed-text /);
  writeFileSync(join(dir, '.env'), 'AWM_EMBED_MODEL=none\n');
  assert.match(run(['--llm', '--dry-run'], {}, dir).stdout, /skipping the model wait/);
});

test('plain --dry-run never touches the llm service', { skip }, () => {
  const r = run(['--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  for (const l of r.dry) {
    assert.ok(!l.includes('--profile gpu'), l);
    assert.doesNotMatch(l, / llm\b/);
  }
  assert.ok(
    r.dry.some((l) => l.includes('up -d --no-deps --force-recreate awm-blue')),
    r.stdout,
  );
});

const compose = readFileSync(join(root, 'docker-compose.yml'), 'utf8');
const llmBlock = (compose.match(/^ {2}llm:\n((?: {4}.*\n|\s*\n|(?: {2,}#.*\n))*)/m) ?? [])[1] ?? '';

test('docker-compose.yml defines llm in the gpu profile on the nvidia runtime, no host port', () => {
  assert.ok(llmBlock, 'llm service not found');
  assert.match(llmBlock, /profiles:\s*\["gpu"\]/);
  assert.match(llmBlock, /runtime:\s*nvidia/);
  assert.doesNotMatch(llmBlock, /^\s*ports:/m);
  assert.ok(compose.includes('name: ${AWM_LLM_VOLUME:-agentworkingmanager_llm-models}'));
});

test('llm port override only publishes loopback AWM_LLM_PORT', () => {
  const t = readFileSync(join(root, 'deploy/docker-compose.llm-port.yml'), 'utf8')
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');
  const ports = [...t.matchAll(/^\s*-\s*"?([^"\n]+)"?\s*$/gm)].map((m) => m[1]);
  assert.deepEqual(ports, ['127.0.0.1:${AWM_LLM_PORT}:11434']);
  assert.match(t, /services:\s*\n\s+llm:/);
});

test('llm cpu override only resets the nvidia runtime', () => {
  const t = readFileSync(join(root, 'deploy/docker-compose.llm-cpu.yml'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() && !l.trim().startsWith('#'))
    .map((l) => l.trim());
  assert.deepEqual(t, ['services:', 'llm:', 'runtime: !reset null']);
});

const hasCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0;
test('docker compose config: llm only with --profile gpu', {
  skip: skip || (!hasCompose && 'docker compose unavailable'),
}, () => {
  const cfg = (profile) => {
    const r = spawnSync('docker', ['compose', ...(profile ? ['--profile', 'gpu'] : []), 'config', '--format', 'json'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.equal(r.status, 0, r.stderr);
    return Object.keys(JSON.parse(r.stdout).services);
  };
  assert.ok(!cfg(false).includes('llm'));
  assert.ok(cfg(true).includes('llm'));
});

test('docker compose config: the cpu override drops runtime nvidia', {
  skip: skip || (!hasCompose && 'docker compose unavailable'),
}, () => {
  const llm = (files) => {
    const r = spawnSync(
      'docker',
      ['compose', '--profile', 'gpu', ...files.flatMap((f) => ['-f', f]), 'config', '--format', 'json'],
      { cwd: root, encoding: 'utf8', timeout: 20_000 },
    );
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).services.llm;
  };
  assert.equal(llm(['docker-compose.yml']).runtime, 'nvidia');
  assert.equal(llm(['docker-compose.yml', 'deploy/docker-compose.llm-cpu.yml']).runtime, undefined);
});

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

test('--llm checks the disk before its build too', { skip }, () => {
  const r = run(['--llm', '--dry-run'], LOW);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /would refuse to build/);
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

test('the deploy backup inside the active colour is a compressed awm-deploy-<stamp>.db.gz', { skip }, () => {
  const r = run(['--dry-run', '--no-build'], {
    ...ROOMY,
    FAKE_PS: '{"Service":"awm-green","State":"running"}',
  });
  assert.equal(r.status, 0, r.stderr);
  const line = r.dry.find((l) => l.includes(' backup --out '));
  assert.ok(line, r.stdout);
  assert.match(
    line,
    /exec -T awm-green sh -c .* awm-cli backup --out \/data\/backups\/awm-deploy-\d{8}-\d{6}\.db\.gz --force/,
  );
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
  assert.match(r.dry[p], /exec -T awm-green sh -c .* awm-cli backup-prune --dir \/data\/backups$/);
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

test('--rust: only on a throwaway stack (own project and port), not with --llm', { skip }, () => {
  const env = { ...ROOMY, AWM_PORT: '4768', AWM_VOLUME: 'awm768t-data' };
  for (const args of [['--rust'], ['--rust', '-p', 'agentworkingmanager'], ['--rust', '-p', 't', '--llm']]) {
    const r = run([...args, '--dry-run'], env);
    assert.equal(r.status, 2, args.join(' '));
    assert.deepEqual(r.calls, []);
  }
  const live = run(['--rust', '-p', 'awm768t', '--dry-run'], ROOMY); // port 4000
  assert.equal(live.status, 1);
  assert.match(live.stderr, /AWM_PORT other than 4000/);
  for (const AWM_VOLUME of [undefined, '', 'agentworkingmanager_awm-data']) {
    const v = run(['--rust', '-p', 'awm768t', '--dry-run'], { ...ROOMY, AWM_PORT: '4768', AWM_VOLUME });
    assert.equal(v.status, 1, String(AWM_VOLUME));
    assert.match(v.stderr, /AWM_VOLUME/);
    assert.deepEqual(v.calls, []);
  }
});

test('--rust --cutover: allowed on the live project, port and volume; --cutover alone is refused', { skip }, () => {
  const r = run(['--rust', '--cutover', '--dry-run', '--no-build'], RUNNING);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /-f docker-compose\.yml -f deploy\/docker-compose\.rust\.yml/);
  assert.equal(run(['--cutover', '--dry-run'], RUNNING).status, 2);
});

test('--rust: Rust compose override, awm-rust image, `awm backup`; without it nothing of that', { skip }, () => {
  const ps = {
    ...RUNNING,
    AWM_PORT: '4768',
    AWM_VOLUME: 'awm768t-data',
    FAKE_PS: '{"Service":"awm-blue","State":"running"}',
  };
  const r = run(['--rust', '-p', 'awm768t', '--dry-run', '--no-build'], ps);
  assert.equal(r.status, 0, r.stderr);
  const files = '-p awm768t -f docker-compose.yml -f deploy/docker-compose.rust.yml';
  for (const l of composeLines(r.dry)) assert.ok(l.includes(files), l);
  assert.ok(
    r.dry.some((l) =>
      / exec -T awm-blue sh -c .* awm-cli backup --out \/data\/backups\/awm-deploy-.*\.db\.gz --force$/.test(l),
    ),
    r.stdout,
  );
  assert.ok(
    r.dry.some((l) => l.includes('exec -T awm-blue sh -c ') && l.endsWith(' awm-cli backup-prune --dir /data/backups')),
  );
  assert.ok(r.calls.some((c) => c[0] === 'image' && c.includes('awm-rust:local')));
  assert.ok(!r.calls.some((c) => c.includes('awm:local')));
  const node = run(['--dry-run', '--no-build'], RUNNING);
  assert.doesNotMatch(node.stdout, /docker-compose\.rust|awm-rust/);
  assert.ok(node.dry.some((l) => l.includes(' awm-cli backup --out')));
});

test('deploy/docker-compose.rust.yml selects Dockerfile.rust and awm-rust:local for both colours', { skip }, () => {
  const r = spawnSync(
    'docker',
    [
      'compose',
      '-p',
      'awm768t',
      '-f',
      'docker-compose.yml',
      '-f',
      'deploy/docker-compose.rust.yml',
      'config',
      '--format',
      'json',
    ],
    { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: process.env.PATH } },
  );
  if (r.status !== 0) return; // no docker compose here (the other tests use a fake docker)
  const svc = JSON.parse(r.stdout).services;
  for (const c of ['awm-blue', 'awm-green']) {
    assert.equal(svc[c].image, 'awm-rust:local');
    assert.equal(svc[c].build.dockerfile, 'Dockerfile.rust');
    assert.ok(svc[c].healthcheck.test.includes('curl'));
  }
});
