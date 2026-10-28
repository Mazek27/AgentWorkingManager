import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AWM_PROTOCOL_VERSION } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLAUDE_MD_BLOCK, CLAUDE_MD_END, CLAUDE_MD_START, CLAUDE_MD_START_RE } from './claude-md-block.js';
import { InitRefusedError, inspectBlock, runCheck, runInit, runRemove } from './init.js';
import { checkLines, initLines, removeLines } from './init-output.js';
import { defaultRepoSettingsText } from './repo-settings.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'awm-init-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const count = (s: string, needle: string) => s.split(needle).length - 1;

const V = AWM_PROTOCOL_VERSION;
const LEGACY_START = '<!-- awm:start -->';
const md = () => readFile(path.join(dir, 'CLAUDE.md'), 'utf8');
const writeMd = (text: string) => writeFile(path.join(dir, 'CLAUDE.md'), text);
/** The canonical block re-tagged with another protocol version (null = legacy unversioned marker). */
const blockWithVersion = (v: number | null) =>
  CLAUDE_MD_BLOCK.replace(CLAUDE_MD_START, v === null ? LEGACY_START : `<!-- awm:start protocol=${v} -->`);

describe('CLAUDE_MD_BLOCK', () => {
  it('asks for a unique agent name per concurrent session', () => {
    expect(CLAUDE_MD_BLOCK).toContain('unique to each concurrent session');
  });

  it('has the worktree cleanup and questions-via-coordinator rules', () => {
    expect(CLAUDE_MD_BLOCK).toMatch(/^- Worktrees: remove a ticket's git worktree as soon as its work is merged/m);
    expect(CLAUDE_MD_BLOCK).toMatch(/^- Questions for the owner reach them in chat through the coordinator/m);
    expect(CLAUDE_MD_BLOCK).toContain('`ask_human` stays the record on the board');
  });

  it('block mentions claim_task and release_task', () => {
    expect(CLAUDE_MD_BLOCK).toContain('`claim_task`');
    expect(CLAUDE_MD_BLOCK).toContain('`claimableTasks`');
    expect(CLAUDE_MD_BLOCK).toContain('`release_task`');
  });

  it('block mentions the heartbeat and orphaned takeover', () => {
    expect(CLAUDE_MD_BLOCK).toContain('it is your heartbeat');
    expect(CLAUDE_MD_BLOCK).toContain('`orphaned: true`');
  });

  it('block mentions isReady and blockedBy', () => {
    expect(CLAUDE_MD_BLOCK).toContain('`isReady: true`');
    expect(CLAUDE_MD_BLOCK).toContain('`blockedBy`');
  });

  it('block mentions read_messages, post_message and unreadMessages', () => {
    expect(CLAUDE_MD_BLOCK).toContain('`read_messages`');
    expect(CLAUDE_MD_BLOCK).toContain('`post_message`');
    expect(CLAUDE_MD_BLOCK).toContain('`unreadMessages`');
    expect(CLAUDE_MD_BLOCK).toContain('agents with the same name in a project share one `agentId`');
  });

  it('block tells the agent to link commits and files with add_links', () => {
    expect(CLAUDE_MD_BLOCK).toContain('\n6. After each commit, call `add_links`');
    expect(CLAUDE_MD_BLOCK).toContain('`subtaskId`');
  });

  it('block tells the agent to pass summary on done and to read handoffs', () => {
    expect(CLAUDE_MD_BLOCK).toContain('`summary: {changed, files, remaining}`');
    expect(CLAUDE_MD_BLOCK).toContain('`recentHandoffs`');
    expect(CLAUDE_MD_BLOCK).toContain('`dependencyHandoffs`');
  });

  it('block keeps at most 8 numbered rules and points to awm://guide for the rest', () => {
    expect(CLAUDE_MD_BLOCK.match(/^\d+\. /gm)).toHaveLength(8);
    expect(CLAUDE_MD_BLOCK).toContain('the MCP resource `awm://guide` has the full version');
    expect(CLAUDE_MD_BLOCK).toMatch(
      /^Read `awm:\/\/guide` for the rest: .*`reserve_number`.*`attach_document`.*templates/m,
    );
  });

  it('block asks for dodConfirmed (Definition of Done) when finishing', () => {
    expect(CLAUDE_MD_BLOCK).toContain('`dodConfirmed`');
    expect(CLAUDE_MD_BLOCK).toContain('`definitionOfDone`');
    expect(CLAUDE_MD_BLOCK).toContain('Never confirm an item you did not check');
  });

  it('block mentions project notes, decisions and set_project_notes', () => {
    expect(CLAUDE_MD_BLOCK).toContain(
      'Read `projectNotes` and `decisions` (`get_project_notes` / `list_decisions` when `truncated`)',
    );
    expect(CLAUDE_MD_BLOCK).toContain('`propose_decision` / `set_project_notes`');
  });

  it('block mentions ask_human and wait_for_answer', () => {
    expect(CLAUDE_MD_BLOCK).toContain('`ask_human`');
    expect(CLAUDE_MD_BLOCK).toContain('`wait_for_answer`');
    expect(CLAUDE_MD_BLOCK).toContain('Do not use `blocked` for questions');
  });

  it('writes the versioned start marker', () => {
    expect(CLAUDE_MD_START).toBe(`<!-- awm:start protocol=${V} -->`);
    expect(CLAUDE_MD_BLOCK.startsWith(`${CLAUDE_MD_START}\n`)).toBe(true);
    expect(CLAUDE_MD_BLOCK).toContain(`\`protocolVersion\` = \`${V}\``);
    expect(CLAUDE_MD_BLOCK).toContain(`AWM protocol v${V}`);
  });

  it('start regex recognises legacy and versioned markers', () => {
    expect(LEGACY_START.match(CLAUDE_MD_START_RE)?.[1]).toBeUndefined();
    expect(LEGACY_START.match(CLAUDE_MD_START_RE)).not.toBeNull();
    expect('<!-- awm:start protocol=7 -->'.match(CLAUDE_MD_START_RE)?.[1]).toBe('7');
  });
});

describe('inspectBlock / runCheck', () => {
  it('reports missing/current/outdated(legacy v0)/outdated/modified/newer/corrupt', () => {
    expect(inspectBlock(null).state).toBe('missing');
    expect(inspectBlock('# Project\n').state).toBe('missing');
    expect(inspectBlock(`x\n\n${CLAUDE_MD_BLOCK}\n`)).toMatchObject({ state: 'current', version: V });
    expect(inspectBlock(blockWithVersion(null))).toMatchObject({ state: 'outdated', version: 0 });
    expect(inspectBlock(blockWithVersion(V - 1))).toMatchObject({ state: 'outdated', version: V - 1 });
    expect(inspectBlock(CLAUDE_MD_BLOCK.replace('## AWM task board', '## My board'))).toMatchObject({
      state: 'modified',
      version: V,
    });
    expect(inspectBlock(blockWithVersion(V + 1))).toMatchObject({ state: 'newer', version: V + 1 });
    expect(inspectBlock(`${CLAUDE_MD_START}\nno end`).state).toBe('corrupt');
    expect(inspectBlock(`${CLAUDE_MD_BLOCK}\n${CLAUDE_MD_BLOCK}\n`).state).toBe('corrupt');
  });

  it('check maps states to exit codes and writes nothing', async () => {
    expect(await runCheck({ targetDir: dir })).toMatchObject({ state: 'missing', exitCode: 1 });
    expect(existsSync(path.join(dir, 'CLAUDE.md'))).toBe(false);

    await writeMd(`${CLAUDE_MD_BLOCK}\n`);
    expect(await runCheck({ targetDir: dir })).toMatchObject({ state: 'current', exitCode: 0 });

    const legacy = `before\n\n${blockWithVersion(null)}\n`;
    await writeMd(legacy);
    const outdated = await runCheck({ targetDir: dir });
    expect(outdated).toMatchObject({ state: 'outdated', exitCode: 1 });
    expect(outdated.message).toContain(`v0 → v${V}`);
    expect(await md()).toBe(legacy);

    await writeMd(CLAUDE_MD_BLOCK.replace('## AWM task board', '## Mine'));
    expect(await runCheck({ targetDir: dir })).toMatchObject({ state: 'modified', exitCode: 1 });
    await writeMd(blockWithVersion(V + 1));
    expect(await runCheck({ targetDir: dir })).toMatchObject({ state: 'newer', exitCode: 2 });
    await writeMd(`${CLAUDE_MD_START}\n`);
    expect(await runCheck({ targetDir: dir })).toMatchObject({ state: 'corrupt', exitCode: 2 });
    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(false);
  });
});

describe('runInit', () => {
  it('merges .mcp.json and upserts a single CLAUDE.md block, idempotently', async () => {
    await writeFile(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } }, extra: 1 }));
    await writeFile(path.join(dir, 'CLAUDE.md'), '# My project\n\nExisting text.\n');

    await runInit({ targetDir: dir });
    const mcp1 = await readFile(path.join(dir, '.mcp.json'), 'utf8');
    const md1 = await readFile(path.join(dir, 'CLAUDE.md'), 'utf8');
    await runInit({ targetDir: dir });
    const mcp2 = await readFile(path.join(dir, '.mcp.json'), 'utf8');
    const md2 = await readFile(path.join(dir, 'CLAUDE.md'), 'utf8');

    expect(mcp2).toBe(mcp1);
    expect(md2).toBe(md1);
    expect(mcp1.endsWith('\n')).toBe(true);

    const cfg = JSON.parse(mcp1);
    expect(cfg.extra).toBe(1);
    expect(cfg.mcpServers.other).toEqual({ command: 'x' });
    expect(cfg.mcpServers.awm).toEqual({ type: 'http', url: 'http://127.0.0.1:4000/mcp' });

    expect(md1.startsWith('# My project\n\nExisting text.\n\n')).toBe(true);
    expect(count(md1, CLAUDE_MD_START)).toBe(1);
    expect(count(md1, CLAUDE_MD_END)).toBe(1);
    expect(md1).toContain(CLAUDE_MD_BLOCK);
  });

  it('creates files from scratch and honours a custom url', async () => {
    const result = await runInit({ targetDir: dir, url: 'http://localhost:4999/mcp' });
    expect(result.claudeMdAction).toBe('created');
    const cfg = JSON.parse(await readFile(path.join(dir, '.mcp.json'), 'utf8'));
    expect(cfg.mcpServers.awm.url).toBe('http://localhost:4999/mcp');
    const md = await readFile(path.join(dir, 'CLAUDE.md'), 'utf8');
    expect(md).toBe(`${CLAUDE_MD_BLOCK}\n`);
  });

  it('replaces an outdated block between the markers and keeps surrounding text', async () => {
    await writeFile(
      path.join(dir, 'CLAUDE.md'),
      `before\n\n${CLAUDE_MD_START}\nold stuff\n${CLAUDE_MD_END}\n\nafter\n`,
    );
    const result = await runInit({ targetDir: dir });
    expect(result.claudeMdAction).toBe('updated');
    const md = await readFile(path.join(dir, 'CLAUDE.md'), 'utf8');
    expect(md).not.toContain('old stuff');
    expect(md.startsWith('before\n\n')).toBe(true);
    expect(md.endsWith('\n\nafter\n')).toBe(true);
    expect(count(md, CLAUDE_MD_START)).toBe(1);
  });

  it('upgrades a legacy unversioned block in place keeping surrounding text', async () => {
    await writeMd(`# Title\n\n${blockWithVersion(null).replace('Follow this protocol', 'Old text')}\n\n## After\n`);
    const result = await runInit({ targetDir: dir });
    expect(result).toMatchObject({ claudeMdAction: 'updated', previous: { state: 'outdated', version: 0 } });
    expect(await md()).toBe(`# Title\n\n${CLAUDE_MD_BLOCK}\n\n## After\n`);
    expect((await runCheck({ targetDir: dir })).exitCode).toBe(0);
  });

  it('replaces a locally modified current block and reports it', async () => {
    await writeMd(CLAUDE_MD_BLOCK.replace('## AWM task board', '## Mine'));
    const result = await runInit({ targetDir: dir });
    expect(result).toMatchObject({ claudeMdAction: 'updated', previous: { state: 'modified' } });
    expect(await md()).toBe(CLAUDE_MD_BLOCK);
  });

  it('refuses a newer block unless force', async () => {
    const newer = `a\n\n${blockWithVersion(V + 1)}\n`;
    await writeMd(newer);
    await expect(runInit({ targetDir: dir })).rejects.toBeInstanceOf(InitRefusedError);
    expect(await md()).toBe(newer);
    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(false);
    const forced = await runInit({ targetDir: dir, force: true });
    expect(forced.claudeMdAction).toBe('updated');
    expect(await md()).toBe(`a\n\n${CLAUDE_MD_BLOCK}\n`);
  });

  it('refuses a corrupt block (start without end, duplicate start)', async () => {
    for (const text of [`x\n${CLAUDE_MD_START}\nhalf a block\n`, `${CLAUDE_MD_BLOCK}\n\n${blockWithVersion(null)}\n`]) {
      await writeMd(text);
      const err = await runInit({ targetDir: dir }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InitRefusedError);
      expect((err as InitRefusedError).message).toContain('corrupt');
      // --force does not repair a corrupt block either: it must be fixed by hand.
      await expect(runInit({ targetDir: dir, force: true })).rejects.toBeInstanceOf(InitRefusedError);
      expect(await md()).toBe(text);
    }
  });

  it('CRLF file is current and keeps CRLF on rewrite', async () => {
    const crlf = (t: string) => t.replace(/\n/g, '\r\n');
    await writeMd(crlf(`# T\n\n${CLAUDE_MD_BLOCK}\n`));
    expect(await runCheck({ targetDir: dir })).toMatchObject({ state: 'current', exitCode: 0 });
    expect((await runInit({ targetDir: dir })).claudeMdAction).toBe('unchanged');

    await writeMd(crlf(`# T\n\n${blockWithVersion(null)}\n\nend\n`));
    expect((await runInit({ targetDir: dir })).claudeMdAction).toBe('updated');
    expect(await md()).toBe(crlf(`# T\n\n${CLAUDE_MD_BLOCK}\n\nend\n`));

    await writeMd('# Only CRLF\r\n');
    expect((await runInit({ targetDir: dir })).claudeMdAction).toBe('appended');
    expect(await md()).toBe(crlf(`# Only CRLF\n\n${CLAUDE_MD_BLOCK}\n`));
  });
});

describe('runInit token header', () => {
  const TOKEN = 'init-token-0123456789';
  const mcpJson = async () =>
    // biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary server entries
    JSON.parse(await readFile(path.join(dir, '.mcp.json'), 'utf8')) as { mcpServers: Record<string, any> };

  it('init --token writes literal Authorization header (and warns)', async () => {
    const res = await runInit({ targetDir: dir, token: { mode: 'literal', token: TOKEN } });
    expect((await mcpJson()).mcpServers.awm).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:4000/mcp',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.tokenHeader.state).toBe('literal');
    expect(res.warnings.join('\n')).toContain('plain text');
    await expect(runInit({ targetDir: dir, token: { mode: 'literal', token: 'short' } })).rejects.toBeInstanceOf(
      InitRefusedError,
    );
  });

  it('init --token without value reads $AWM_HOME/token', async () => {
    const home = path.join(dir, 'home');
    await expect(runInit({ targetDir: dir, token: { mode: 'literal' }, awmHome: home })).rejects.toThrow(
      /no token file/,
    );
    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(false); // nothing written on refusal
    const { mkdir } = await import('node:fs/promises');
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, 'token'), `${TOKEN}\n`);
    await runInit({ targetDir: dir, token: { mode: 'literal' }, awmHome: home });
    expect((await mcpJson()).mcpServers.awm.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
  });

  it('init --token-env writes Bearer ${AWM_TOKEN} (or the given variable)', async () => {
    const res = await runInit({ targetDir: dir, token: { mode: 'env' } });
    expect((await mcpJson()).mcpServers.awm.headers).toEqual({ Authorization: 'Bearer ${AWM_TOKEN}' });
    expect(res.tokenHeader).toMatchObject({ state: 'env', variable: 'AWM_TOKEN' });
    await runInit({ targetDir: dir, token: { mode: 'env', variable: 'MY_AWM' } });
    expect((await mcpJson()).mcpServers.awm.headers).toEqual({ Authorization: 'Bearer ${MY_AWM}' });
    await expect(runInit({ targetDir: dir, token: { mode: 'env', variable: 'bad-name' } })).rejects.toBeInstanceOf(
      InitRefusedError,
    );
  });

  it('re-running init without flags preserves headers; --no-token removes them', async () => {
    await writeFile(
      path.join(dir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          awm: {
            type: 'http',
            url: 'http://old/mcp',
            headers: { Authorization: 'Bearer ${AWM_TOKEN}', 'X-Extra': '1' },
          },
          other: { type: 'stdio' },
        },
      }),
    );
    await runInit({ targetDir: dir, url: 'http://box:4000/mcp' });
    let cfg = await mcpJson();
    expect(cfg.mcpServers.awm).toEqual({
      type: 'http',
      url: 'http://box:4000/mcp',
      headers: { Authorization: 'Bearer ${AWM_TOKEN}', 'X-Extra': '1' },
    });
    expect(cfg.mcpServers.other).toEqual({ type: 'stdio' });
    await runInit({ targetDir: dir, url: 'http://box:4000/mcp', token: { mode: 'none' } });
    cfg = await mcpJson();
    expect(cfg.mcpServers.awm.headers).toEqual({ 'X-Extra': '1' });
    await writeFile(
      path.join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { awm: { type: 'http', url: 'u', headers: { authorization: 'Bearer x' } } } }),
    );
    await runInit({ targetDir: dir, token: { mode: 'none' } });
    expect((await mcpJson()).mcpServers.awm).toEqual({ type: 'http', url: 'http://127.0.0.1:4000/mcp' });
  });

  it('init --check reports the token header state (informational)', async () => {
    expect((await runCheck({ targetDir: dir })).tokenHeader.state).toBe('no-server');
    await runInit({ targetDir: dir });
    let check = await runCheck({ targetDir: dir });
    expect(check).toMatchObject({ exitCode: 0, tokenHeader: { state: 'none' } });
    await runInit({ targetDir: dir, token: { mode: 'env' } });
    check = await runCheck({ targetDir: dir, env: {} });
    expect(check.exitCode).toBe(0);
    expect(check.tokenHeader.message).toContain('${AWM_TOKEN} (not set in this shell)');
    expect((await runCheck({ targetDir: dir, env: { AWM_TOKEN: 'x' } })).tokenHeader.message).toContain(
      '(set in this shell)',
    );
    await writeFile(
      path.join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { awm: { url: 'u', headers: { Authorization: 'Bearer ${AWM_TOKEN:-}' } } } }),
    );
    expect((await runCheck({ targetDir: dir })).tokenHeader).toMatchObject({ state: 'env', variable: 'AWM_TOKEN' });
    await runInit({ targetDir: dir, token: { mode: 'literal', token: TOKEN } });
    expect((await runCheck({ targetDir: dir })).tokenHeader.state).toBe('literal');
  });
});

describe('repo settings (.claude/awm.json)', () => {
  const file = () => path.join(dir, '.claude', 'awm.json');

  it('init creates the defaults once and keeps a modified file on re-run', async () => {
    const first = await runInit({ targetDir: dir });
    expect(first).toMatchObject({ repoSettingsAction: 'created', repoSettingsPath: file() });
    expect(await readFile(file(), 'utf8')).toBe(defaultRepoSettingsText());

    await writeFile(file(), '{"autoClaim":true}\n');
    const again = await runInit({ targetDir: dir });
    expect(again.repoSettingsAction).toBe('kept');
    expect(await readFile(file(), 'utf8')).toBe('{"autoClaim":true}\n');
  });

  it('never overwrites or validates an invalid existing file', async () => {
    await mkdir(path.dirname(file()), { recursive: true });
    await writeFile(file(), '{broken');
    expect((await runInit({ targetDir: dir })).repoSettingsAction).toBe('kept');
    expect(await readFile(file(), 'utf8')).toBe('{broken');
  });

  it('repoSettings: false skips the file', async () => {
    const result = await runInit({ targetDir: dir, repoSettings: false, permissions: false });
    expect(result.repoSettingsAction).toBe('skipped');
    expect(existsSync(path.join(dir, '.claude'))).toBe(false);
  });

  it('--remove deletes an unmodified default (and the empty .claude/) but keeps a modified one', async () => {
    await runInit({ targetDir: dir });
    expect(await runRemove({ targetDir: dir })).toMatchObject({ repoSettings: 'deleted', repoSettingsPath: file() });
    expect(existsSync(path.join(dir, '.claude'))).toBe(false);
    expect((await runRemove({ targetDir: dir })).repoSettings).toBe('absent');

    await runInit({ targetDir: dir });
    await writeFile(file(), '{"autoClaim":true}\n');
    expect((await runRemove({ targetDir: dir })).repoSettings).toBe('kept');
    expect(await readFile(file(), 'utf8')).toBe('{"autoClaim":true}\n');
  });

  it('--remove keeps a directory named awm.json instead of throwing; --check reports it', async () => {
    await runInit({ targetDir: dir, repoSettings: false });
    await mkdir(file(), { recursive: true });
    const removed = await runRemove({ targetDir: dir });
    expect(removed.repoSettings).toBe('kept');
    expect(existsSync(file())).toBe(true);
    expect((await runCheck({ targetDir: dir })).repoSettings.state).toBe('invalid');
  });

  it('runCheck reports absent / valid / invalid without changing the exit code', async () => {
    await runInit({ targetDir: dir, repoSettings: false });
    const absent = await runCheck({ targetDir: dir });
    expect(absent.repoSettings).toMatchObject({ path: file(), state: 'absent' });
    const code = absent.exitCode;

    await mkdir(path.dirname(file()), { recursive: true });
    await writeFile(file(), defaultRepoSettingsText());
    const valid = await runCheck({ targetDir: dir });
    expect(valid.repoSettings).toMatchObject({ state: 'valid', message: 'repo settings present' });
    expect(valid.exitCode).toBe(code);

    await writeFile(file(), '{broken');
    const invalid = await runCheck({ targetDir: dir });
    expect(invalid.repoSettings.state).toBe('invalid');
    expect(invalid.repoSettings.message).toMatch(/^invalid JSON: /);
    expect(invalid.exitCode).toBe(code);
  });
});

// Several runInit calls per test, each with a dozen file operations: under a parallel `pnpm test` on Windows one test
// took over the 5 s default, so this block gets more room.
describe('awm init --statusline', { timeout: 20_000 }, () => {
  const REPO_PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../plugin');
  let fix: string; // holds the fixture plugin dirs (paths with a space), outside the target project
  let plugin: string; // fixture plugin dir: hooks.json + the statusline script
  const settingsFile = () => path.join(dir, '.claude', 'settings.local.json');
  const readSettings = async () => JSON.parse(await readFile(settingsFile(), 'utf8'));
  const writeSettings = async (value: unknown) => {
    await mkdir(path.dirname(settingsFile()), { recursive: true });
    await writeFile(settingsFile(), JSON.stringify(value, null, 2));
  };
  const posix = (p: string) => p.replace(/\\/g, '/');
  const command = (pluginDir = plugin, suffix = '') =>
    `node "${posix(path.resolve(pluginDir))}/statusline/awm-status.mjs" --awm-source=init${suffix}`;
  const entry = (pluginDir = plugin, suffix = '') => ({
    type: 'command',
    command: command(pluginDir, suffix),
    padding: 0,
  });

  async function makePlugin(at: string): Promise<string> {
    await mkdir(path.join(at, 'hooks'), { recursive: true });
    await mkdir(path.join(at, 'statusline'), { recursive: true });
    await cp(path.join(REPO_PLUGIN, 'hooks', 'hooks.json'), path.join(at, 'hooks', 'hooks.json'));
    await writeFile(path.join(at, 'statusline', 'awm-status.mjs'), '');
    return at;
  }

  beforeEach(async () => {
    fix = await mkdtemp(path.join(tmpdir(), 'awm-init-sl-'));
    plugin = await makePlugin(path.join(fix, 'awm checkout', 'plugin'));
  });
  afterEach(async () => {
    await rm(fix, { recursive: true, force: true });
  });

  it('--statusline writes the entry (alone, and next to existing hooks) in one settings.local.json', async () => {
    const alone = await runInit({ targetDir: dir, statusline: 'on', pluginDir: plugin });
    expect(alone).toMatchObject({ statuslineAction: 'created', hooksAction: 'skipped', settingsPath: settingsFile() });
    expect(await readSettings()).toEqual({ statusLine: entry() });

    await rm(path.join(dir, '.claude', 'settings.local.json'));
    await runInit({ targetDir: dir, hooks: ['stop'], pluginDir: plugin });
    const both = await runInit({ targetDir: dir, hooks: ['stop'], statusline: 'on', pluginDir: plugin });
    expect(both).toMatchObject({ statuslineAction: 'created', hooksAction: 'unchanged' });
    const s = await readSettings();
    expect(s.statusLine).toEqual(entry());
    expect(Object.keys(s.hooks)).toEqual(['PostToolUse', 'Stop']);
    expect(s.statusLine.command).toContain('/awm checkout/plugin/statusline/awm-status.mjs"');
  });

  it('a second run is byte-identical; a plain re-run refreshes an installed statusline and adds none otherwise', async () => {
    const plain = await runInit({ targetDir: dir, pluginDir: plugin });
    expect(plain.statuslineAction).toBe('skipped');
    expect(existsSync(settingsFile())).toBe(false);

    await runInit({ targetDir: dir, statusline: 'on', pluginDir: plugin });
    const before = await readFile(settingsFile(), 'utf8');
    expect((await runInit({ targetDir: dir, statusline: 'on', pluginDir: plugin })).statuslineAction).toBe('unchanged');
    expect(await readFile(settingsFile(), 'utf8')).toBe(before);

    // The checkout moved: a plain re-run rewrites the path.
    const moved = await makePlugin(path.join(fix, 'moved', 'plugin'));
    const refreshed = await runInit({ targetDir: dir, pluginDir: moved });
    expect(refreshed.statuslineAction).toBe('updated');
    expect((await readSettings()).statusLine).toEqual(entry(moved));

    // Non-default --url is passed on; back to the default drops it.
    await runInit({ targetDir: dir, url: 'http://localhost:4555/mcp', pluginDir: moved });
    expect((await readSettings()).statusLine.command).toBe(command(moved, ' --awm-url=http://localhost:4555'));
    await runInit({ targetDir: dir, pluginDir: moved });
    expect((await readSettings()).statusLine).toEqual(entry(moved));

    // Plugin dir not found on a plain re-run: left alone with a warning.
    const lost = await runInit({ targetDir: dir, pluginDir: path.join(fix, 'gone') });
    expect(lost.statuslineAction).toBe('skipped');
    expect(lost.warnings.join('\n')).toMatch(/AWM statusline left unchanged/);
    expect((await readSettings()).statusLine).toEqual(entry(moved));
  });

  it('--statusline needs the script in the plugin dir and writes nothing otherwise', async () => {
    const bare = path.join(fix, 'bare', 'plugin');
    await mkdir(path.join(bare, 'hooks'), { recursive: true });
    await cp(path.join(REPO_PLUGIN, 'hooks', 'hooks.json'), path.join(bare, 'hooks', 'hooks.json'));
    await expect(runInit({ targetDir: dir, statusline: 'on', pluginDir: bare })).rejects.toThrow(
      `statusline script not found in ${bare} (use --plugin-dir)`,
    );
    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(false);
    expect(existsSync(settingsFile())).toBe(false);
  });

  it('none removes only the AWM statusline, keeps the rest and deletes an emptied file', async () => {
    await writeSettings({ permissions: { allow: ['Bash(ls)'] } });
    await runInit({ targetDir: dir, hooks: ['stop'], statusline: 'on', pluginDir: plugin });
    const removed = await runInit({ targetDir: dir, statusline: 'none', pluginDir: plugin });
    expect(removed).toMatchObject({ statuslineAction: 'removed', hooksAction: 'unchanged' });
    const s = await readSettings();
    expect(s.statusLine).toBeUndefined();
    expect(s.permissions).toEqual({ allow: ['Bash(ls)'] });
    expect(s.hooks).toBeDefined();
    expect((await runInit({ targetDir: dir, statusline: 'none', pluginDir: plugin })).statuslineAction).toBe('skipped');

    await rm(path.join(dir, '.claude'), { recursive: true });
    await runInit({ targetDir: dir, statusline: 'on', pluginDir: plugin });
    await runInit({ targetDir: dir, statusline: 'none', pluginDir: plugin });
    expect(existsSync(settingsFile())).toBe(false);
  });

  it('--hooks none and --statusline none in one run empty the file and delete it', async () => {
    await runInit({ targetDir: dir, hooks: ['stop'], statusline: 'on', pluginDir: plugin });
    const r = await runInit({ targetDir: dir, hooks: 'none', statusline: 'none', pluginDir: plugin });
    expect(r).toMatchObject({ hooksAction: 'removed', statuslineAction: 'removed' });
    expect(existsSync(settingsFile())).toBe(false);
  });

  it('--remove removes the AWM statusline too (and deletes the emptied file)', async () => {
    await writeSettings({ env: { A: '1' } });
    await runInit({ targetDir: dir, statusline: 'on', pluginDir: plugin });
    expect(await runRemove({ targetDir: dir })).toMatchObject({ settings: 'removed' });
    expect(await readSettings()).toEqual({ env: { A: '1' } });

    await rm(settingsFile());
    await runInit({ targetDir: dir, statusline: 'on', pluginDir: plugin });
    expect(await runRemove({ targetDir: dir })).toMatchObject({ settings: 'deleted' });
    expect(existsSync(settingsFile())).toBe(false);
  });

  it('keeps a custom statusLine with a warning, for on, a plain re-run, none and --remove', async () => {
    const custom = { statusLine: { type: 'command', command: '~/.claude/mine.sh', padding: 1 } };
    await writeSettings(custom);
    const on = await runInit({ targetDir: dir, statusline: 'on', pluginDir: plugin });
    expect(on.statuslineAction).toBe('custom');
    expect(on.warnings).toContain(
      'statusLine already set to a custom command; left unchanged (call awm-status.mjs from your own statusline script, see the plugin README)',
    );
    expect(await readSettings()).toEqual(custom);

    const plain = await runInit({ targetDir: dir, pluginDir: plugin });
    expect(plain.statuslineAction).toBe('skipped');
    expect(plain.warnings).toEqual([]);
    expect((await runInit({ targetDir: dir, statusline: 'none', pluginDir: plugin })).statuslineAction).toBe('skipped');
    expect(await runRemove({ targetDir: dir })).toMatchObject({ settings: 'absent' });
    expect(await readSettings()).toEqual(custom);
  });

  it('aborts without writing when settings.local.json is invalid JSON', async () => {
    await mkdir(path.dirname(settingsFile()), { recursive: true });
    await writeFile(settingsFile(), '{ nope');
    await expect(runInit({ targetDir: dir, statusline: 'on', pluginDir: plugin })).rejects.toThrow(
      /Cannot parse existing/,
    );
    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(false);
  });

  it('warns when settings.local.json is not git-ignored (not about disableAllHooks)', async () => {
    await writeFile(path.join(dir, '.gitignore'), 'node_modules\n');
    const result = await runInit({ targetDir: dir, statusline: 'on', pluginDir: plugin });
    expect(result.warnings.join('\n')).toMatch(/\.gitignore does not mention settings\.local\.json/);
    expect(result.warnings.join('\n')).not.toMatch(/disableAllHooks/);
  });

  it('--check reports none / current / outdated / custom / unknown without changing the exit code', async () => {
    await runInit({ targetDir: dir });
    let check = await runCheck({ targetDir: dir, pluginDir: plugin });
    expect(check.statusline.state).toBe('none');
    expect(check.exitCode).toBe(0);

    await runInit({ targetDir: dir, statusline: 'on', pluginDir: plugin });
    check = await runCheck({ targetDir: dir, pluginDir: plugin });
    expect(check.statusline).toMatchObject({ state: 'current' });
    expect(check.exitCode).toBe(0);

    const moved = await makePlugin(path.join(fix, 'moved', 'plugin'));
    check = await runCheck({ targetDir: dir, pluginDir: moved });
    expect(check.statusline.state).toBe('outdated');
    expect(check.statusline.message).toMatch(/run awm init/);
    expect(check.exitCode).toBe(0);
    expect(
      (await runCheck({ targetDir: dir, pluginDir: plugin, url: 'http://localhost:4555/mcp' })).statusline.state,
    ).toBe('outdated');

    check = await runCheck({ targetDir: dir, pluginDir: path.join(fix, 'gone') });
    expect(check.statusline.state).toBe('unknown');
    expect(check.exitCode).toBe(0);

    await writeSettings({ statusLine: { type: 'command', command: 'mine.sh' } });
    expect((await runCheck({ targetDir: dir, pluginDir: plugin })).statusline.state).toBe('custom');

    await writeFile(settingsFile(), '{ broken');
    expect((await runCheck({ targetDir: dir, pluginDir: plugin })).statusline.state).toBe('unknown');
  });
});

describe('console output lines (init-output)', () => {
  it('init lines: first run, re-run, repo settings, warnings', async () => {
    const url = 'http://localhost:4000/mcp';
    const first = initLines(await runInit({ targetDir: dir, url }), url);
    expect(first[0]).toBe(
      `Wrote ${path.join(dir, '.mcp.json')} (mcpServers.awm -> ${url}; ${(await runInit({ targetDir: dir, url })).tokenHeader.message.replace(/^mcpServers\.awm /, '')})`,
    );
    expect(first).toContain(`Wrote (created) ${path.join(dir, 'CLAUDE.md')}`);
    expect(first).toContain(
      `Wrote (created) ${path.join(dir, '.claude', 'awm.json')} (AWM plugin repo settings; commit it to share them)`,
    );
    const again = initLines(await runInit({ targetDir: dir, url }), url);
    expect(again).toContain(`Unchanged ${path.join(dir, 'CLAUDE.md')}`);
    expect(again).toContain(`Kept ${path.join(dir, '.claude', 'awm.json')}`);
  });

  it('init lines: block upgrade from an older protocol', async () => {
    await writeMd(blockWithVersion(V - 1));
    const lines = initLines(await runInit({ targetDir: dir }), 'http://x/mcp');
    expect(lines).toContain(`Upgraded AWM block: protocol v${V - 1} -> v${V}`);
  });

  it('remove lines: removed, then nothing to remove, kept when modified', async () => {
    await runInit({ targetDir: dir });
    const removed = removeLines(await runRemove({ targetDir: dir }));
    expect(removed).toEqual([
      `${path.join(dir, '.mcp.json')}: removed mcpServers.awm; file deleted (nothing else left)`,
      `${path.join(dir, 'CLAUDE.md')}: removed AWM block; file deleted (nothing else left)`,
      `${path.join(dir, '.claude', 'settings.local.json')}: no AWM hooks/statusline (nothing to remove)`,
      `${path.join(dir, '.claude', 'awm.json')}: removed default repo settings`,
      `${path.join(dir, '.claude', 'settings.json')}: removed AWM permissions; file deleted (nothing else left)`,
    ]);
    const none = removeLines(await runRemove({ targetDir: dir }));
    expect(none[3]).toBe(`${path.join(dir, '.claude', 'awm.json')}: nothing to remove`);
    await mkdir(path.join(dir, '.claude'), { recursive: true });
    await writeFile(path.join(dir, '.claude', 'awm.json'), '{"autoClaim":true}\n');
    expect(removeLines(await runRemove({ targetDir: dir }))[3]).toBe(
      `${path.join(dir, '.claude', 'awm.json')}: kept (modified)`,
    );
  });

  it('check lines: one line per file, repo settings last', async () => {
    await runInit({ targetDir: dir });
    const lines = checkLines(await runCheck({ targetDir: dir }));
    expect(lines).toHaveLength(5);
    expect(lines[0].startsWith(`${path.join(dir, 'CLAUDE.md')}: `)).toBe(true);
    expect(lines[4]).toBe(`${path.join(dir, '.claude', 'awm.json')}: repo settings present`);
  });
});
