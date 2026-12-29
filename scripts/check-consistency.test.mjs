// Tests for scripts/check-consistency.mjs. Run: node --test scripts/check-consistency.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkClientManifest,
  checkHooks,
  checkMigrations,
  checkNoNodeCommand,
  checkPluginVersions,
  checkProtocol,
  checkProtocolTexts,
  clientHook,
  hashLines,
  protocolLinesSource,
} from './check-consistency.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = resolve(root, 'scripts/check-consistency.mjs');
const mig = (...ids) => ids.map((id) => `  {\n    id: '${id}',\n    sql: ''\n  },`).join('\n');
const has = (r, re) =>
  assert.ok(
    r.errors.some((e) => re.test(e)),
    `expected error ${re}, got ${JSON.stringify(r.errors)}`,
  );

test('migrations: clean sequence passes', () => {
  assert.deepEqual(checkMigrations(mig('0001_init', '0002_a', '0003_b_c')).errors, []);
});
test('migrations: duplicate number is an error', () => {
  has(checkMigrations(mig('0001_init', '0002_a', '0002_b')), /0002 is used more than once/);
});
test('migrations: gap, wrong start and out-of-order are errors', () => {
  has(checkMigrations(mig('0001_init', '0003_a')), /expected 0002/);
  has(checkMigrations(mig('0002_a')), /expected 0001/);
  has(checkMigrations(mig('0001_init', '0003_a', '0002_b')), /expected 0002/);
});
test('migrations: bad name is an error', () => {
  has(checkMigrations(mig('0001_Init')), /must match NNNN_name/);
});
test('migrations: a renumbered base migration is an error, an appended one is fine', () => {
  const base = mig('0001_init', '0002_a', '0003_b');
  has(checkMigrations(mig('0001_init', '0002_a', '0003_c', '0004_b'), base), /"0003_b" exists on base/);
  assert.deepEqual(checkMigrations(mig('0001_init', '0002_a', '0003_b', '0004_c'), base).errors, []);
});
test('migrations: a file without an entry and an entry without a file are errors', () => {
  const src = mig('0001_init', '0002_a');
  assert.deepEqual(checkMigrations(src, null, ['0001_init.sql', '0002_a.sql']).errors, []);
  has(checkMigrations(src, null, ['0001_init.sql', '0002_a.sql', '0003_b.sql']), /"0003_b.sql" is not registered/);
  has(checkMigrations(src, null, ['0001_init.sql']), /"0002_a" has no file/);
});

const fp = (obj) =>
  'const FINGERPRINTS = {\n' +
  Object.entries(obj)
    .map(
      ([n, h]) =>
        `  ${n}: {\n    claudeMdBlock: 'aa${n}',\n    mcpInstructions: 'bb${n}',\n    pluginProtocolLines: '${h}',\n  },\n`,
    )
    .join('') +
  '};\n';
const shared = (n) => `export const AWM_PROTOCOL_VERSION = ${n} as const;`;
const client = (n) => `pub const PROTOCOL_VERSION: i64 = ${n};`;
const cur = (n, o = {}) => ({
  sharedSrc: shared(n),
  clientSrc: client(n),
  fingerprintsSrc: fp({ 1: 'c1', 2: 'c2', 3: 'c3' }),
  pluginVersion: '0.5.0',
  ...o,
});
const baseP = (n, o = {}) => ({
  sharedSrc: shared(n),
  fingerprintsSrc: fp({ 1: 'c1', 2: 'c2', 3: 'c3' }),
  pluginVersion: '0.5.0',
  ...o,
});

test('protocol: consistent, unchanged passes', () => {
  assert.deepEqual(checkProtocol(cur(3, { pluginHash: 'c3' }), baseP(3)).errors, []);
});
test('protocol: shared/plugin mismatch and missing fingerprint entry', () => {
  has(checkProtocol(cur(3, { clientSrc: client(2) }), null), /!= plugin PROTOCOL_VERSION/);
  has(checkProtocol(cur(4), null), /no entry for protocol 4/);
});
test('protocol: recomputed plugin hash must match the fingerprint', () => {
  has(checkProtocol(cur(3, { pluginHash: 'zz' }), null), /plugin protocolLines hash/);
});
test('protocol: jump by 2 is an error', () => {
  const c = cur(5, { fingerprintsSrc: fp({ 1: 'c1', 2: 'c2', 3: 'c3', 5: 'c5' }), pluginVersion: '0.6.0' });
  has(checkProtocol(c, baseP(3)), /must be main \+ 1/);
});
test('protocol: bump needs a plugin minor bump', () => {
  const f = fp({ 1: 'c1', 2: 'c2', 3: 'c3', 4: 'c4' });
  has(checkProtocol(cur(4, { fingerprintsSrc: f, pluginVersion: '0.5.1' }), baseP(3)), /needs a plugin minor bump/);
  assert.deepEqual(checkProtocol(cur(4, { fingerprintsSrc: f, pluginVersion: '0.6.0' }), baseP(3)).errors, []);
});
test('protocol: frozen old entry changed is an error', () => {
  const f = fp({ 1: 'c1', 2: 'XX', 3: 'c3' });
  has(checkProtocol(cur(3, { fingerprintsSrc: f }), baseP(3)), /FINGERPRINTS\[2\] changed/);
});
test('protocol: current entry changed without bump is a notice; plugin lines change needs a plugin version bump', () => {
  const f = fp({ 1: 'c1', 2: 'c2', 3: 'new' });
  const r = checkProtocol(cur(3, { fingerprintsSrc: f }), baseP(3));
  assert.ok(r.notices.some((n) => /without a protocol bump/.test(n)));
  has(r, /plugin version was not bumped/);
  assert.deepEqual(checkProtocol(cur(3, { fingerprintsSrc: f, pluginVersion: '0.5.1' }), baseP(3)).errors, []);
});

const mk = (v) => ({
  plugin: { version: v },
  marketplace: { plugins: [{ name: 'awm', version: v }] },
  pkg: { version: v },
});
test('plugin version: equal, valid and not lower passes', () => {
  assert.deepEqual(checkPluginVersions(mk('0.5.0'), '0.5.0').errors, []);
  assert.deepEqual(checkPluginVersions(mk('0.10.0'), '0.9.9').errors, []);
});
test('plugin version: mismatch, bad semver, lower than base', () => {
  const m = mk('0.5.0');
  m.pkg.version = '0.5.1';
  has(checkPluginVersions(m, null), /versions differ/);
  has(checkPluginVersions(mk('0.5'), null), /not x\.y\.z/);
  has(checkPluginVersions(mk('0.63.3'), '0.63.5'), /lower than base 0\.63\.5/);
});

test('protocol: the hashed source of protocol_lines runs from its signature to its closing brace', () => {
  const fn = 'pub fn protocol_lines(n: &str) -> Vec<String> {\n    if x {\n    }\n}';
  assert.equal(protocolLinesSource(`fn a() {}\n${fn}\n\nfn b() {\n}\n`), fn);
  assert.equal(protocolLinesSource(fn.replaceAll('\n', '\r\n')), fn);
  assert.equal(protocolLinesSource('fn other() {}'), '');
});

test('hooks: only the native client form, with a command of the client and onFailure', () => {
  const hooks = (command, onFailure) => ({ hooks: { Stop: [{ hooks: [{ type: 'command', command, onFailure }] }] } });
  const check = (...a) => checkHooks(hooks(...a), ['stop-reminder']);
  const cmd = clientHook('stop-reminder');
  assert.deepEqual(check(cmd, 'continue').errors, []);
  has(check(cmd), /onFailure/);
  has(check(clientHook('other'), 'continue'), /no command other/);
  has(check(cmd.replace(/stop-reminder(?=; exit)/, 'other'), 'continue'), /wrong form/);
  has(check(`${cmd} x`, 'continue'), /wrong form/);
  has(check('node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/stop-reminder.mjs"', 'continue'), /wrong form/);
});

test('plugin files name no node command', () => {
  for (const line of [
    'run `node "<dir>/awm-lock.mjs" need`',
    'node "${CLAUDE_PLUGIN_ROOT}/scripts/x.mjs"',
    'node $DIR/x.mjs',
    '`node <dir>/awm-doc.mjs`',
    'node ./x.mjs --a',
    'node scripts/deploy.mjs',
  ])
    has(checkNoNodeCommand({ 'plugin/a.md': `first\n${line}` }), /^plugin\/a\.md:2: names a node command/);
  const fine = 'needs no Node.js; node_modules; the node of a tree; `lib/x.mjs` runs inside vitest';
  assert.deepEqual(checkNoNodeCommand({ 'plugin/a.md': fine }).errors, []);
});

test('CLI on the real repo: --no-base exits 0', () => {
  const r = spawnSync(process.execPath, [script, '--no-base'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
test('CLI on the real repo: default base exits 0', () => {
  const r = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('migrations: the Rust list form (double quotes) is read too', () => {
  const rust = (...ids) => ids.map((i) => `Entry {\n id: "${i}",\n}`).join('\n');
  assert.deepEqual(checkMigrations(rust('0001_init', '0002_a'), null).errors, []);
  has(checkMigrations(rust('0001_init', '0003_a'), null), /gapless/);
});

test('protocol texts: hashes, version markers and the instruction limits', () => {
  const t = {
    claudeMdBlock: '<!-- awm:start protocol=7 -->\nprotocolVersion = 7',
    mcpInstructions: 'AWM agent protocol v7.\nprotocolVersion 7, more in awm://guide',
    mcpGuide: 'protocolVersion: 7',
  };
  const entry = Object.fromEntries(Object.entries(t).map(([k, v]) => [k, hashLines([v])]));
  assert.deepEqual(checkProtocolTexts(7, entry, t, { skill: 'protocolVersion `7`' }).errors, []);
  has(checkProtocolTexts(7, { ...entry, mcpGuide: 'x' }, t), /protocol text mcpGuide changed/);
  has(checkProtocolTexts(7, entry, t, { skill: 'protocolVersion 6' }), /skill does not name protocolVersion 7/);
  const long = { ...t, mcpInstructions: `${t.mcpInstructions}${'x'.repeat(3600)}` };
  has(checkProtocolTexts(7, entry, long), /client limit 3600/);
});

test('client manifest: tag, line form, and a published tag keeps its files', () => {
  const cargo = '[package]\nname = "awm-client"\nversion = "0.2.0"\n';
  const sum = (c) => c.repeat(64);
  const ok = `tag client-v0.2.0\n${sum('a')}  awm-client-linux-x86_64\n${sum('b')}  awm-client-windows-x86_64.exe`;
  assert.deepEqual(checkClientManifest(ok, cargo, null).errors, []);
  assert.deepEqual(checkClientManifest(ok, cargo, ok).errors, []);
  assert.deepEqual(checkClientManifest(ok, cargo, ok.replace('0.2.0', '0.1.0').replaceAll('a', 'c')).errors, []);
  has(checkClientManifest(ok.replace('0.2.0', '0.1.0'), cargo, null), /is not "tag client-v0\.2\.0"/);
  has(checkClientManifest(ok.replace(sum('a'), 'abc'), cargo, null), /every line/);
  has(checkClientManifest('tag client-v0.2.0', cargo, null), /every line/);
  has(checkClientManifest(ok, cargo, ok.replace(sum('a'), sum('c'))), /raise the version/);
});
