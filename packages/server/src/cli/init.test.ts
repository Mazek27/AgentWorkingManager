import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AWM_PROTOCOL_VERSION } from '@awm/shared';
import { CLAUDE_MD_BLOCK, CLAUDE_MD_END, CLAUDE_MD_START, CLAUDE_MD_START_RE } from './claude-md-block.js';
import { InitRefusedError, inspectBlock, runCheck, runInit, runRemove } from './init.js';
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
    expect(CLAUDE_MD_BLOCK).toContain('(see step 11)');
    expect(CLAUDE_MD_BLOCK).toContain('\n11. Use an agent `name` unique');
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

  it('block mentions task templates (create_task template, list_templates)', () => {
    expect(CLAUDE_MD_BLOCK).toContain('If `register_agent` lists `templates`, add `template: "<name>"` to `create_task`');
    expect(CLAUDE_MD_BLOCK).toContain('template:');
    expect(CLAUDE_MD_BLOCK).toContain('`list_templates`');
  });

  it('block asks for dodConfirmed (Definition of Done) when finishing', () => {
    expect(CLAUDE_MD_BLOCK).toContain('`dodConfirmed`');
    expect(CLAUDE_MD_BLOCK).toContain('`definitionOfDone`');
    expect(CLAUDE_MD_BLOCK).toContain('Never confirm an item you did not check');
  });

  it('block mentions get_project_notes and set_project_notes', () => {
    expect(CLAUDE_MD_BLOCK).toContain('Read `projectNotes` in the result (call `get_project_notes` if `truncated` is true)');
    expect(CLAUDE_MD_BLOCK).toContain('\n12. When you make a project-wide decision');
    expect(CLAUDE_MD_BLOCK).toContain('`set_project_notes` and `mode: "append"`');
  });

  it('block mentions ask_human, wait_for_answer and cancel_question', () => {
    expect(CLAUDE_MD_BLOCK).toContain('`ask_human`');
    expect(CLAUDE_MD_BLOCK).toContain('`wait_for_answer`');
    expect(CLAUDE_MD_BLOCK).toContain('`cancel_question`');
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
    await writeFile(
      path.join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { other: { command: 'x' } }, extra: 1 }),
    );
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
    expect(cfg.mcpServers.awm).toEqual({ type: 'http', url: 'http://localhost:4000/mcp' });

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
  const mcpJson = async () => JSON.parse(await readFile(path.join(dir, '.mcp.json'), 'utf8')) as { mcpServers: Record<string, any> };

  it('init --token writes literal Authorization header (and warns)', async () => {
    const res = await runInit({ targetDir: dir, token: { mode: 'literal', token: TOKEN } });
    expect((await mcpJson()).mcpServers.awm).toEqual({
      type: 'http',
      url: 'http://localhost:4000/mcp',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.tokenHeader.state).toBe('literal');
    expect(res.warnings.join('\n')).toContain('plain text');
    await expect(runInit({ targetDir: dir, token: { mode: 'literal', token: 'short' } })).rejects.toBeInstanceOf(InitRefusedError);
  });

  it('init --token without value reads $AWM_HOME/token', async () => {
    const home = path.join(dir, 'home');
    await expect(runInit({ targetDir: dir, token: { mode: 'literal' }, awmHome: home })).rejects.toThrow(/no token file/);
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
    await expect(runInit({ targetDir: dir, token: { mode: 'env', variable: 'bad-name' } })).rejects.toBeInstanceOf(InitRefusedError);
  });

  it('re-running init without flags preserves headers; --no-token removes them', async () => {
    await writeFile(
      path.join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { awm: { type: 'http', url: 'http://old/mcp', headers: { Authorization: 'Bearer ${AWM_TOKEN}', 'X-Extra': '1' } }, other: { type: 'stdio' } } }),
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
    await writeFile(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { awm: { type: 'http', url: 'u', headers: { authorization: 'Bearer x' } } } }));
    await runInit({ targetDir: dir, token: { mode: 'none' } });
    expect((await mcpJson()).mcpServers.awm).toEqual({ type: 'http', url: 'http://localhost:4000/mcp' });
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
    expect((await runCheck({ targetDir: dir, env: { AWM_TOKEN: 'x' } })).tokenHeader.message).toContain('(set in this shell)');
    await writeFile(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { awm: { url: 'u', headers: { Authorization: 'Bearer ${AWM_TOKEN:-}' } } } }));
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
    const result = await runInit({ targetDir: dir, repoSettings: false });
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
