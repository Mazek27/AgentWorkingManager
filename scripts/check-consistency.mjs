#!/usr/bin/env node
// CI consistency checks for collisions that parallel branches cause on main (a migration number used twice, a plugin
// version or protocol bump taken twice). Dependency-free. Usage: node scripts/check-consistency.mjs [--base <ref>] [--no-base]
// Exit 0 when clean, 1 with one `error:` line per problem; `notice:` lines are informational.
// The check* functions are pure (file contents in, {errors, notices} out) so tests can use fixtures.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const res = () => ({ errors: [], notices: [] });
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const semver = (v) => (SEMVER.exec(String(v)) ?? []).slice(1).map(Number);
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// --- 1. Migrations: the `id:` entries of crates/awm-db/src/migrations.rs; the `_migrations` table is keyed by
// these ids, so they act as the journal. `files`: the names in crates/awm-db/migrations-pg.
export const migrationIds = (src) => [...src.matchAll(/^\s*id:\s*['"]([^'"]+)['"]/gm)].map((m) => m[1]);

export function checkMigrations(src, baseSrc, files) {
  const r = res();
  const seen = new Set();
  for (const id of migrationIds(src)) {
    if (!/^\d{4}_[a-z0-9_]+$/.test(id)) {
      r.errors.push(`migration id "${id}" must match NNNN_name (lowercase, digits, underscore)`);
      continue;
    }
    const n = Number(id.slice(0, 4));
    if (seen.has(n)) {
      r.errors.push(`migration number ${id.slice(0, 4)} is used more than once (${id})`);
      continue;
    }
    // Starts at 0001, gapless, ascending file order: each new number must be the count of numbers seen so far, plus one.
    if (n !== seen.size + 1)
      r.errors.push(
        `migration "${id}": numbers must start at 0001, be gapless and ascending (expected ${String(seen.size + 1).padStart(4, '0')})`,
      );
    seen.add(n);
  }
  if (files) {
    const ids = migrationIds(src);
    for (const f of files)
      if (!ids.includes(f.replace(/\.sql$/, '')))
        r.errors.push(`migration file "${f}" is not registered in MIGRATIONS`);
    for (const id of ids) if (!files.includes(`${id}.sql`)) r.errors.push(`migration "${id}" has no file ${id}.sql`);
  }
  // A merged migration is never renumbered, renamed or removed.
  if (baseSrc != null) {
    const have = new Set(migrationIds(src));
    for (const id of migrationIds(baseSrc))
      if (!have.has(id))
        r.errors.push(`migration "${id}" exists on base but is missing or renamed (merged migrations are immutable)`);
  }
  return r;
}

// --- 2. Protocol: shared version == plugin version, fingerprints entry exists, vs base +0/+1 with the matching bumps.
export const sharedProtocolVersion = (src) => Number(/AWM_PROTOCOL_VERSION\s*=\s*(\d+)/.exec(src)?.[1]);
export const pluginProtocolVersion = (src) => Number(/pub const PROTOCOL_VERSION: i64 = (\d+);/.exec(src)?.[1]);
// The source text of `protocol_lines` (signature to closing brace; rustfmt puts that one in column 0), hashed without
// compiling the client.
export const protocolLinesSource = (src) =>
  /^pub fn protocol_lines\b[\s\S]*?^\}/m.exec(src.replace(/\r\n/g, '\n'))?.[0] ?? '';
// FINGERPRINTS entries `N: { key: 'hex', ... }` -> { N: { key: hex } }
export function parseFingerprints(src) {
  const out = {};
  for (const m of src.matchAll(/^\s*(\d+):\s*\{([^}]*)\}/gm))
    out[m[1]] = Object.fromEntries([...m[2].matchAll(/(\w+):\s*'([0-9a-f]+)'/g)].map((k) => [k[1], k[2]]));
  return out;
}
export const hashLines = (lines) => createHash('sha256').update(lines.join('\n').replace(/\r\n/g, '\n')).digest('hex');

// cur: { sharedSrc, clientSrc, fingerprintsSrc, pluginHash?, pluginVersion }; base: { sharedSrc, fingerprintsSrc, pluginVersion } | null
export function checkProtocol(cur, base) {
  const r = res();
  const n = sharedProtocolVersion(cur.sharedSrc);
  const pn = pluginProtocolVersion(cur.clientSrc);
  const fps = parseFingerprints(cur.fingerprintsSrc);
  if (!Number.isInteger(n)) return { ...r, errors: ['AWM_PROTOCOL_VERSION not found in packages/shared/src/index.ts'] };
  if (n !== pn) r.errors.push(`AWM_PROTOCOL_VERSION (${n}) != plugin PROTOCOL_VERSION (${pn})`);
  if (!fps[n]) r.errors.push(`protocol-fingerprints.mjs FINGERPRINTS has no entry for protocol ${n}`);
  else if (cur.pluginHash && fps[n].pluginProtocolLines !== cur.pluginHash)
    r.errors.push(
      `plugin protocolLines hash ${cur.pluginHash} != FINGERPRINTS[${n}].pluginProtocolLines (${fps[n].pluginProtocolLines})`,
    );
  if (!base) return r;
  const bn = sharedProtocolVersion(base.sharedSrc);
  const bfps = parseFingerprints(base.fingerprintsSrc);
  if (n !== bn && n !== bn + 1) r.errors.push(`protocol version must be main + 1 (main is ${bn}, this branch ${n})`);
  const bumped = n === bn + 1;
  const curV = semver(cur.pluginVersion);
  const baseV = semver(base.pluginVersion);
  // A protocol bump changes agent behaviour, so the plugin needs a minor bump too.
  if (bumped && curV.length && baseV.length && cmp([curV[0], curV[1], 0], [baseV[0], baseV[1], 0]) <= 0)
    r.errors.push(
      `protocol bump ${bn} -> ${n} needs a plugin minor bump (plugin ${base.pluginVersion} -> ${cur.pluginVersion})`,
    );
  // Old protocol entries are frozen: every entry < n that exists on base must be unchanged.
  for (const [v, entry] of Object.entries(bfps))
    if (Number(v) < n && JSON.stringify(fps[v]) !== JSON.stringify(entry))
      r.errors.push(`FINGERPRINTS[${v}] changed vs base: old protocol entries are frozen`);
  if (!bumped && bfps[n] && fps[n] && JSON.stringify(fps[n]) !== JSON.stringify(bfps[n])) {
    r.notices.push(`FINGERPRINTS[${n}] changed without a protocol bump (ok for non-behaviour text edits)`);
    // plugin protocol text changed -> the plugin version must move so installed plugins refresh
    if (fps[n].pluginProtocolLines !== bfps[n].pluginProtocolLines && cmp(curV, baseV) <= 0)
      r.errors.push(`plugin protocolLines changed but the plugin version was not bumped (${base.pluginVersion})`);
  }
  return r;
}

// The protocol texts the server serves (crates/awm-core/protocol/*.txt) against FINGERPRINTS[n], plus the rules every
// copy of the protocol follows. texts: { claudeMdBlock, mcpInstructions, mcpGuide }; skills: { name: text }.
export function checkProtocolTexts(n, entry, texts, skills = {}) {
  const r = res();
  for (const [k, text] of Object.entries(texts))
    if (hashLines([text]) !== entry?.[k])
      r.errors.push(
        `protocol text ${k} changed: bump AWM_PROTOCOL_VERSION if agent behaviour changes, then update scripts/protocol-fingerprints.mjs`,
      );
  for (const [k, text] of Object.entries({ ...texts, ...skills }))
    if (!new RegExp(`protocolVersion\\W+(= )?\`?${n}\\b`).test(text))
      r.errors.push(`${k} does not name protocolVersion ${n}`);
  const mcp = texts.mcpInstructions;
  if (!texts.claudeMdBlock.includes(`<!-- awm:start protocol=${n} -->`))
    r.errors.push(`claudeMdBlock lacks the marker <!-- awm:start protocol=${n} -->`);
  if (!mcp.startsWith(`AWM agent protocol v${n}.`))
    r.errors.push(`mcpInstructions must start with "AWM agent protocol v${n}."`);
  if (mcp.length > 3600) r.errors.push(`mcpInstructions is ${mcp.length} chars (client limit 3600)`);
  if ((mcp.match(/^\d+\. /gm)?.length ?? 0) > 8) r.errors.push('mcpInstructions has more than 8 numbered rules');
  if (!mcp.includes('awm://guide')) r.errors.push('mcpInstructions must mention awm://guide');
  return r;
}

// --- 3. Plugin version: plugin.json == marketplace.json (awm entry) == plugin/package.json, semver, not below base.
export function checkPluginVersions({ plugin, marketplace, pkg }, baseVersion) {
  const r = res();
  const entry = marketplace?.plugins?.find((p) => p.name === 'awm');
  const vs = {
    'plugin/.claude-plugin/plugin.json': plugin?.version,
    '.claude-plugin/marketplace.json (awm)': entry?.version,
    'plugin/package.json': pkg?.version,
  };
  for (const [f, v] of Object.entries(vs))
    if (!SEMVER.test(String(v))) r.errors.push(`${f}: version "${v}" is not x.y.z`);
  if (new Set(Object.values(vs)).size > 1)
    r.errors.push(
      `plugin versions differ: ${Object.entries(vs)
        .map(([f, v]) => `${f}=${v}`)
        .join(', ')}`,
    );
  if (
    baseVersion &&
    SEMVER.test(baseVersion) &&
    SEMVER.test(String(plugin?.version)) &&
    cmp(semver(plugin.version), semver(baseVersion)) < 0
  )
    r.errors.push(`plugin version ${plugin.version} is lower than base ${baseVersion}`);
  return r;
}

// --- 4. hooks.json: every command starts the native client in the form that sh and PowerShell both read, with a command
// the client has. No file the plugin ships names a node command: the machine needs no Node.js.
export const clientHook = (name) =>
  `set a \\'; exec sh "\${CLAUDE_PLUGIN_ROOT}/client/awm.sh" ${name}; #'; ` +
  `powershell -NoProfile -ExecutionPolicy Bypass -File "\${CLAUDE_PLUGIN_ROOT}/client/awm.ps1" ${name}; exit $LASTEXITCODE`;
export function checkHooks(hooksJson, clientCommands = []) {
  const r = res();
  const handlers = Object.values(hooksJson?.hooks ?? {})
    .flat()
    .flatMap((g) => g.hooks ?? [])
    .filter((h) => h.command !== undefined);
  for (const { command: c, onFailure } of handlers) {
    const name = /client\/awm\.sh" ([a-z0-9-]+);/.exec(c)?.[1];
    if (!name || c !== clientHook(name)) r.errors.push(`hooks.json command has the wrong form: ${c}`);
    else {
      if (!clientCommands.includes(name)) r.errors.push(`hooks.json: awm-client has no command ${name}`);
      // Without Git Bash any PreToolUse exit code other than 0 or 2 would block the tool.
      if (onFailure !== 'continue') r.errors.push(`hooks.json: ${name} needs "onFailure": "continue"`);
    }
  }
  return r;
}

const NODE_COMMAND = /\bnode +["']|\bnode +[$<]?[\w$<>{}./\\-]*\.mjs\b/;
// files: { path: text }
export function checkNoNodeCommand(files) {
  const r = res();
  for (const [file, text] of Object.entries(files))
    for (const [i, line] of text.split('\n').entries())
      if (NODE_COMMAND.test(line))
        r.errors.push(`${file}:${i + 1}: names a node command: ${line.trim().slice(0, 120)}`);
  return r;
}
// Every file of plugin/ that is installed: not the tests, not what a package manager or `claude plugin` puts there.
const shipped = (root) =>
  Object.fromEntries(
    readdirSync(join(root, 'plugin'), { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => relative(root, join(e.parentPath, e.name)).replaceAll('\\', '/'))
      .filter((p) => !/^plugin\/(test\/|\.claude-plugin\/types\/)|\/node_modules\//.test(p))
      .map((p) => [p, readFileSync(join(root, p), 'utf8')]),
  );

// --- 5. plugin/client/manifest.txt: `tag client-v<crate version>`, then `<sha256>  <file>` lines (what awm.sh reads). A
// published tag never gets other files: launchers of installed plugins pin its sums.
export function checkClientManifest(text, cargoToml, baseText) {
  const r = res();
  const [first, ...lines] = text.split('\n');
  const version = /^version = "([^"]+)"/m.exec(cargoToml)?.[1];
  if (first !== `tag client-v${version}`)
    r.errors.push(
      `client manifest: "${first}" is not "tag client-v${version}" (crates/awm-client): run build-release.mjs --client`,
    );
  const names = lines.map((l) => /^[0-9a-f]{64} {2}(awm-client-[a-z]+-(?:x86_64|arm64)(?:\.exe)?)$/.exec(l)?.[1]);
  if (!lines.length || names.includes(undefined) || new Set(names).size !== names.length)
    r.errors.push('client manifest: every line after the first must be "<sha256>  awm-client-<os>-<arch>", each once');
  if (baseText != null && baseText !== text && baseText.split('\n')[0] === first)
    r.errors.push(`client manifest: the files of ${first.slice(4)} changed; raise the version of crates/awm-client`);
  return r;
}

// --- CLI: read the repo, and the merge-base version of each file via `git show <sha>:<path>`.
export async function run(root, { base = 'origin/main', useBase = true } = {}) {
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const git = (...a) =>
    execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const out = res();
  const add = (r) => {
    out.errors.push(...r.errors);
    out.notices.push(...r.notices);
  };
  let sha = null;
  if (useBase) {
    try {
      sha = git('merge-base', 'HEAD', base);
    } catch {
      out.notices.push(`base "${base}" unavailable: skipping comparisons with base`);
    }
  }
  const show = (p) => {
    if (!sha) return null;
    try {
      return git('show', `${sha}:${p}`);
    } catch {
      return null;
    }
  };

  const P = {
    mig: 'crates/awm-db/src/migrations.rs',
    shared: 'packages/shared/src/index.ts',
    fp: 'scripts/protocol-fingerprints.mjs',
    client: 'crates/awm-client/src/text.rs',
    plugin: 'plugin/.claude-plugin/plugin.json',
  };
  add(checkMigrations(read(P.mig), show(P.mig), readdirSync(join(root, 'crates/awm-db/migrations-pg'))));
  const plugin = JSON.parse(read(P.plugin));
  const baseRaw = show(P.plugin);
  const basePlugin = baseRaw ? JSON.parse(baseRaw) : null;
  add(
    checkPluginVersions(
      {
        plugin,
        marketplace: JSON.parse(read('.claude-plugin/marketplace.json')),
        pkg: JSON.parse(read('plugin/package.json')),
      },
      basePlugin?.version,
    ),
  );

  const protocolSrc = protocolLinesSource(read(P.client));
  if (!protocolSrc) out.errors.push(`${P.client}: pub fn protocol_lines not found`);
  // a base from before AWM-771 keeps the table in the Node server's protocol test
  const baseShared = show(P.shared),
    baseFp = show(P.fp) ?? show('packages/server/src/protocol.test.ts');
  add(
    checkProtocol(
      {
        sharedSrc: read(P.shared),
        clientSrc: read(P.client),
        fingerprintsSrc: read(P.fp),
        pluginHash: hashLines([protocolSrc]),
        pluginVersion: plugin.version,
      },
      baseShared && baseFp && basePlugin
        ? { sharedSrc: baseShared, fingerprintsSrc: baseFp, pluginVersion: basePlugin.version }
        : null,
    ),
  );

  const n = sharedProtocolVersion(read(P.shared));
  const txt = (name) => read(`crates/awm-core/protocol/${name}.txt`);
  add(
    checkProtocolTexts(
      n,
      parseFingerprints(read(P.fp))[n],
      { claudeMdBlock: txt('claude-md-block'), mcpInstructions: txt('mcp-instructions'), mcpGuide: txt('mcp-guide') },
      {
        awmStartSkill: read('plugin/skills/awm-start/SKILL.md'),
        awmPlanSkill: read('plugin/skills/awm-plan/SKILL.md'),
      },
    ),
  );
  // The Rust server declares the version twice (awm-shared for the wire, awm-core for the server).
  for (const [file, re] of [
    ['crates/awm-shared/src/model_a.rs', /pub const AWM_PROTOCOL_VERSION: i64 = (\d+);/],
    ['crates/awm-core/src/lib.rs', /pub const PROTOCOL_VERSION: u32 = (\d+);/],
  ])
    if (Number(re.exec(read(file))?.[1]) !== n)
      out.errors.push(`${file}: protocol version != AWM_PROTOCOL_VERSION (${n})`);

  // The READMEs must not name the current protocol or plugin version: they went stale before (AWM-824).
  for (const [file, re] of [
    ['README.md', /AWM protocol v\d+|awm:start protocol=\d+|\(protocol \d+\)/],
    ['plugin/README.md', /Plugin semver \(`|AWM protocol \(`/],
  ])
    if (re.test(read(file)))
      out.errors.push(`${file}: names a literal protocol / plugin version (${re}); describe it instead`);

  add(
    checkHooks(
      JSON.parse(read('plugin/hooks/hooks.json')),
      Array.from(read('crates/awm-client/src/commands/mod.rs').matchAll(/\("([a-z0-9-]+)", /g), (m) => m[1]),
    ),
  );
  add(checkNoNodeCommand(shipped(root)));
  const manifest = 'plugin/client/manifest.txt';
  // show() trims, so compare without the last newline
  add(checkClientManifest(read(manifest).trimEnd(), read('crates/awm-client/Cargo.toml'), show(manifest)));
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const bi = args.indexOf('--base');
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const { errors, notices } = await run(root, {
    base: bi >= 0 ? args[bi + 1] : 'origin/main',
    useBase: !args.includes('--no-base'),
  });
  for (const n of notices) console.log(`notice: ${n}`);
  for (const e of errors) console.log(`error: ${e}`);
  if (!errors.length) console.log('consistency checks passed');
  process.exit(errors.length ? 1 : 0);
}
