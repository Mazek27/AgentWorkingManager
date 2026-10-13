// Tests for scripts/deploy.mjs (--llm flow, compose profile). Run: node --test scripts/deploy.test.mjs
// deploy.mjs runs as a child process against a fake `docker` first on PATH; no real docker needed
// (except the optional `docker compose config` check, skipped when docker compose is unavailable).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.platform === 'win32' ? 'fake docker needs a POSIX shebang' : false;

let tmp;
let logFile;

const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('node:fs');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(a) + '\\n');
if (a[0] === 'info') process.stdout.write(process.env.FAKE_RUNTIMES ?? '{"nvidia":{},"runc":{}}');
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
});

after(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

/** Runs deploy.mjs with the fake docker; returns output lines and the docker calls it saw. */
function run(args, env = {}) {
  rmSync(logFile, { force: true });
  const e = { ...process.env, PATH: `${join(tmp, 'bin')}${delimiter}${process.env.PATH}`, FAKE_LOG: logFile, ...env };
  for (const k of ['AWM_LLM_PORT', 'AWM_EMBED_MODEL', 'AWM_PORT']) if (!(k in env)) delete e[k];
  const r = spawnSync(process.execPath, ['scripts/deploy.mjs', ...args], { cwd: root, env: e, encoding: 'utf8', timeout: 20_000 });
  const calls = existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const lines = (r.stdout ?? '').split('\n').filter(Boolean);
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', lines, calls, dry: lines.filter((l) => l.includes('(dry-run) docker ')) };
}

const mutatingCalls = (calls) => calls.filter((c) => c.includes('build') || c.includes('up'));

test('--llm --dry-run prints build/up for the gpu profile only', { skip }, () => {
  const r = run(['--llm', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.dry.some((l) => l.includes('docker compose --profile gpu build llm')), r.stdout);
  assert.ok(r.dry.some((l) => l.includes('docker compose --profile gpu up -d --no-deps llm')), r.stdout);
  for (const l of r.dry) assert.doesNotMatch(l, /awm-blue|awm-green|proxy|backup/);
  assert.deepEqual(mutatingCalls(r.calls), []);
  assert.ok(r.calls.some((c) => c[0] === 'info'));
});

test('--llm with -p and AWM_LLM_PORT adds the port override file', { skip }, () => {
  const r = run(['--llm', '--dry-run', '-p', 'awm-llmtest'], { AWM_LLM_PORT: '11500' });
  assert.equal(r.status, 0, r.stderr);
  const want = '-p awm-llmtest --profile gpu -f docker-compose.yml -f deploy/docker-compose.llm-port.yml';
  assert.ok(r.dry.length >= 2);
  for (const l of r.dry) assert.ok(l.includes(want), l);
  assert.match(r.lines.at(-1), /127\.0\.0\.1:11500/);
});

test('--llm without AWM_LLM_PORT uses no -f', { skip }, () => {
  const r = run(['--llm', '--dry-run']);
  for (const l of r.dry) assert.doesNotMatch(l, / -f /);
});

test('--llm fails without an nvidia runtime', { skip }, () => {
  const r = run(['--llm', '--dry-run'], { FAKE_RUNTIMES: '{"runc":{}}' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /nvidia-container-toolkit/);
  assert.deepEqual(r.dry, []);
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

test('plain --dry-run never touches the llm service', { skip }, () => {
  const r = run(['--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  for (const l of r.dry) {
    assert.ok(!l.includes('--profile gpu'), l);
    assert.doesNotMatch(l, / llm\b/);
  }
  assert.ok(r.dry.some((l) => l.includes('up -d --no-deps --force-recreate awm-blue')), r.stdout);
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
    .split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  const ports = [...t.matchAll(/^\s*-\s*"?([^"\n]+)"?\s*$/gm)].map((m) => m[1]);
  assert.deepEqual(ports, ['127.0.0.1:${AWM_LLM_PORT}:11434']);
  assert.match(t, /services:\s*\n\s+llm:/);
});

const hasCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0;
test('docker compose config: llm only with --profile gpu', { skip: skip || (!hasCompose && 'docker compose unavailable') }, () => {
  const cfg = (profile) => {
    const r = spawnSync('docker', ['compose', ...(profile ? ['--profile', 'gpu'] : []), 'config', '--format', 'json'], { cwd: root, encoding: 'utf8', timeout: 20_000 });
    assert.equal(r.status, 0, r.stderr);
    return Object.keys(JSON.parse(r.stdout).services);
  };
  assert.ok(!cfg(false).includes('llm'));
  assert.ok(cfg(true).includes('llm'));
});
