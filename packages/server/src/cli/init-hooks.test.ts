// `awm init --hooks` / `--remove` / `--check` against temp project and plugin directories.
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLAUDE_MD_BLOCK } from './claude-md-block.js';
import { loadHookTemplate } from './hooks.js';
import { InitRefusedError, removeBlock, runCheck, runInit, runRemove } from './init.js';

const REPO_PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../plugin');

let root: string;
let dir: string; // target project
let plugin: string; // fixture plugin dir (copy of the repo's hooks.json, path with a space)

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'awm-init-hooks-'));
  dir = path.join(root, 'repo');
  plugin = path.join(root, 'awm checkout', 'plugin');
  await mkdir(dir, { recursive: true });
  await mkdir(path.join(plugin, 'hooks'), { recursive: true });
  await cp(path.join(REPO_PLUGIN, 'hooks', 'hooks.json'), path.join(plugin, 'hooks', 'hooks.json'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const settingsFile = () => path.join(dir, '.claude', 'settings.local.json');
const readSettings = async () => JSON.parse(await readFile(settingsFile(), 'utf8'));
const writeSettings = async (value: unknown) => {
  await mkdir(path.dirname(settingsFile()), { recursive: true });
  await writeFile(settingsFile(), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
};
const posix = (p: string) => p.replace(/\\/g, '/');
const scriptCommand = (script: string, pluginDir = plugin) =>
  `node "${posix(path.resolve(pluginDir))}/hooks/scripts/${script}" --awm-source=init`;

/** All commands in a settings object, per event. */
function commands(settings: {
  hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
}): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [event, groups] of Object.entries(settings.hooks ?? {}))
    out[event] = groups.flatMap((g) => g.hooks.map((h) => h.command));
  return out;
}

describe('awm init --hooks', () => {
  it('--hooks installs capture-state + stop-reminder into .claude/settings.local.json with absolute quoted paths', async () => {
    const result = await runInit({ targetDir: dir, hooks: ['stop'], pluginDir: plugin });
    expect(result.hooksAction).toBe('created');
    expect(result.settingsPath).toBe(settingsFile());
    expect(result.hookScripts).toEqual(['capture-state.mjs', 'stop-reminder.mjs']);
    const s = await readSettings();
    expect(s).toEqual({
      hooks: {
        PostToolUse: [
          {
            matcher: '^mcp__(plugin_awm_)?awm__',
            hooks: [{ type: 'command', command: scriptCommand('capture-state.mjs'), timeout: 10 }],
          },
        ],
        Stop: [{ hooks: [{ type: 'command', command: scriptCommand('stop-reminder.mjs'), timeout: 10 }] }],
      },
    });
    expect(s.hooks.Stop[0].hooks[0].command).toContain('/awm checkout/plugin/hooks/scripts/stop-reminder.mjs"');
    // mcp + CLAUDE.md are written as before
    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(true);
    expect(await readFile(path.join(dir, 'CLAUDE.md'), 'utf8')).toContain(CLAUDE_MD_BLOCK);
  });

  it('second run with --hooks is byte-identical (idempotent)', async () => {
    await runInit({ targetDir: dir, hooks: ['all'], pluginDir: plugin });
    const first = await readFile(settingsFile(), 'utf8');
    const again = await runInit({ targetDir: dir, hooks: ['all'], pluginDir: plugin });
    expect(again.hooksAction).toBe('unchanged');
    expect(await readFile(settingsFile(), 'utf8')).toBe(first);
  });

  it('preserves foreign hooks, permissions, env and unknown keys', async () => {
    const foreign = {
      permissions: { allow: ['Bash(pnpm test)'] },
      env: { FOO: '1' },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo bye' }] }] },
      somethingNew: { x: [1, 2] },
    };
    await writeSettings(foreign);
    const result = await runInit({ targetDir: dir, hooks: ['stop'], pluginDir: plugin });
    expect(result.hooksAction).toBe('updated');
    const s = await readSettings();
    expect(s.permissions).toEqual(foreign.permissions);
    expect(s.env).toEqual(foreign.env);
    expect(s.somethingNew).toEqual(foreign.somethingNew);
    expect(commands(s).Stop).toEqual(['echo bye', scriptCommand('stop-reminder.mjs')]);
  });

  it('--hooks pretool adds PreToolUse(Bash) + the commit link hook; --hooks all mirrors every hooks.json entry; sets are de-duplicated', async () => {
    await runInit({ targetDir: dir, hooks: ['pretool'], pluginDir: plugin });
    let s = await readSettings();
    expect(s.hooks.PreToolUse).toEqual([
      {
        matcher: 'Bash|PowerShell',
        hooks: [{ type: 'command', command: scriptCommand('pretool-reminder.mjs'), timeout: 5 }],
      },
      {
        matcher: 'Bash|PowerShell',
        hooks: [{ type: 'command', command: scriptCommand('push-gate.mjs'), timeout: 10 }],
      },
      {
        matcher: 'Edit|Write|MultiEdit|NotebookEdit',
        hooks: [{ type: 'command', command: scriptCommand('pretool-reminder.mjs'), timeout: 5 }],
      },
    ]);
    expect(commands(s).PostToolUse).toEqual([
      scriptCommand('capture-state.mjs'),
      scriptCommand('posttool-links.mjs'),
      scriptCommand('test-result.mjs'),
    ]);
    expect(s.hooks.PostToolUseFailure).toEqual([
      {
        matcher: 'Bash|PowerShell',
        hooks: [{ type: 'command', command: scriptCommand('posttool-links.mjs'), timeout: 15 }],
      },
      {
        matcher: 'Bash|PowerShell',
        hooks: [{ type: 'command', command: scriptCommand('test-result.mjs'), timeout: 10 }],
      },
    ]);
    expect(s.hooks.Stop).toBeUndefined();

    await runInit({ targetDir: dir, hooks: ['stop', 'pretool', 'stop'], pluginDir: plugin });
    s = await readSettings();
    expect(Object.values(commands(s)).flat()).toHaveLength(9);

    const result = await runInit({ targetDir: dir, hooks: ['all'], pluginDir: plugin });
    s = await readSettings();
    const template = loadHookTemplate(plugin);
    expect(Object.values(commands(s)).flat()).toHaveLength(template.length);
    // Unique script names: one script may handle several events (subagent-lifecycle.mjs).
    expect(result.hookScripts.sort()).toEqual([...new Set(template.map((t) => t.script))].sort());
    for (const t of template) {
      const group = s.hooks[t.event].find(
        (g: { matcher?: string; hooks: Array<{ command: string }> }) =>
          g.hooks[0]!.command === scriptCommand(t.script) && g.matcher === t.matcher,
      );
      expect(group, t.script).toBeDefined();
      expect(group.matcher).toBe(t.matcher);
      expect(group.hooks[0].timeout).toBe(t.timeout);
    }
  });

  it('re-run without --hooks refreshes installed AWM hooks and adds none to a project without them', async () => {
    // No hooks installed: nothing written, plugin dir not even needed.
    const plain = await runInit({ targetDir: dir, pluginDir: path.join(root, 'missing') });
    expect(plain.hooksAction).toBe('skipped');
    expect(existsSync(settingsFile())).toBe(false);

    await runInit({ targetDir: dir, hooks: ['pretool'], pluginDir: plugin });
    // The checkout moved: a plain re-run rewrites the paths, keeping the same scripts.
    const moved = path.join(root, 'moved', 'plugin');
    await cp(plugin, moved, { recursive: true });
    const refreshed = await runInit({ targetDir: dir, pluginDir: moved });
    expect(refreshed.hooksAction).toBe('updated');
    const s = await readSettings();
    expect(commands(s).PreToolUse).toEqual([
      scriptCommand('pretool-reminder.mjs', moved),
      scriptCommand('push-gate.mjs', moved),
      scriptCommand('pretool-reminder.mjs', moved),
    ]);
    expect(commands(s).PostToolUse).toEqual([
      scriptCommand('capture-state.mjs', moved),
      scriptCommand('posttool-links.mjs', moved),
      scriptCommand('test-result.mjs', moved),
    ]);
    expect(commands(s).PostToolUseFailure).toEqual([
      scriptCommand('posttool-links.mjs', moved),
      scriptCommand('test-result.mjs', moved),
    ]);
    expect(JSON.stringify(s)).not.toContain('awm checkout');

    // Plugin dir not found on a plain re-run: hooks left alone with a warning, the rest still written.
    const lost = await runInit({ targetDir: dir, pluginDir: path.join(root, 'gone') });
    expect(lost.hooksAction).toBe('skipped');
    expect(lost.warnings.join('\n')).toMatch(/AWM hooks left unchanged/);
    expect(await readSettings()).toEqual(s);
  });

  it('a plain re-run raises an old push-gate timeout to the hooks.json one; --check reports it outdated first', async () => {
    const expected = loadHookTemplate(plugin).find((t) => t.script === 'push-gate.mjs')?.timeout;
    expect(expected).toBe(10);
    await runInit({ targetDir: dir, hooks: ['pretool'], pluginDir: plugin });
    // Entry written before the gates raised the timeout (5 s).
    const old = await readSettings();
    for (const g of old.hooks.PreToolUse)
      for (const h of g.hooks) if (h.command.includes('push-gate.mjs')) h.timeout = 5;
    await writeSettings(old);
    expect((await runCheck({ targetDir: dir, pluginDir: plugin })).hooks.state).toBe('outdated');

    const refreshed = await runInit({ targetDir: dir, pluginDir: plugin });
    expect(refreshed.hooksAction).toBe('updated');
    const pushGate = (await readSettings()).hooks.PreToolUse.flatMap(
      (g: { hooks: Array<{ command: string; timeout?: number }> }) => g.hooks,
    ).filter((h: { command: string }) => h.command.includes('push-gate.mjs'));
    expect(pushGate).toEqual([{ type: 'command', command: scriptCommand('push-gate.mjs'), timeout: 10 }]);
    expect((await runCheck({ targetDir: dir, pluginDir: plugin })).hooks.state).toBe('current');
  });

  it('--hooks none removes only AWM handlers and prunes groups/events it emptied', async () => {
    await writeSettings({
      permissions: { deny: [] },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo bye' }] }] },
    });
    await runInit({ targetDir: dir, hooks: ['all'], pluginDir: plugin });
    const result = await runInit({ targetDir: dir, hooks: 'none' });
    expect(result.hooksAction).toBe('removed');
    expect(await readSettings()).toEqual({
      permissions: { deny: [] },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo bye' }] }] },
    });

    // A file that held only AWM hooks is deleted.
    await rm(settingsFile());
    await runInit({ targetDir: dir, hooks: ['stop'], pluginDir: plugin });
    await runInit({ targetDir: dir, hooks: 'none' });
    expect(existsSync(settingsFile())).toBe(false);
    expect((await runInit({ targetDir: dir, hooks: 'none' })).hooksAction).toBe('skipped');
  });

  it('non-default --url appends --awm-url=<origin> to hook commands', async () => {
    await runInit({ targetDir: dir, url: 'http://localhost:4555/mcp', hooks: ['stop'], pluginDir: plugin });
    const all = Object.values(commands(await readSettings())).flat();
    expect(all.every((c) => c.endsWith(' --awm-source=init --awm-url=http://localhost:4555'))).toBe(true);
    // Back to the default URL: a plain re-run drops it.
    await runInit({ targetDir: dir, pluginDir: plugin });
    expect(
      Object.values(commands(await readSettings()))
        .flat()
        .some((c) => c.includes('--awm-url')),
    ).toBe(false);
  });

  it('aborts without writing when settings.local.json is invalid JSON or the plugin dir is missing', async () => {
    await writeSettings('{ not json');
    await expect(runInit({ targetDir: dir, hooks: ['stop'], pluginDir: plugin })).rejects.toThrow(
      /Cannot parse existing/,
    );
    await expect(runInit({ targetDir: dir })).rejects.toThrow(/Cannot parse existing/);
    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(false);
    expect(existsSync(path.join(dir, 'CLAUDE.md'))).toBe(false);

    await rm(settingsFile());
    await expect(runInit({ targetDir: dir, hooks: ['stop'], pluginDir: path.join(root, 'nope') })).rejects.toThrow(
      /Not an AWM plugin directory/,
    );
    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(false);
    expect(existsSync(settingsFile())).toBe(false);
  });

  it('warns on disableAllHooks and on .gitignore without settings.local.json', async () => {
    await writeSettings({ disableAllHooks: true });
    await writeFile(path.join(dir, '.gitignore'), 'node_modules\n');
    const result = await runInit({ targetDir: dir, hooks: ['stop'], pluginDir: plugin });
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toMatch(/disableAllHooks/);
    expect(result.warnings[1]).toMatch(/\.gitignore does not mention settings\.local\.json/);

    await writeSettings({});
    await writeFile(path.join(dir, '.gitignore'), '.claude/settings.local.json\n');
    expect((await runInit({ targetDir: dir, hooks: ['stop'], pluginDir: plugin })).warnings).toEqual([]);
  });
});

describe('awm init --remove', () => {
  it('deletes mcpServers.awm, the CLAUDE.md block and AWM hooks; deletes files left empty; keeps foreign content', async () => {
    await writeFile(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
    await writeFile(path.join(dir, 'CLAUDE.md'), '# Project\n\nNotes.\n');
    await writeSettings({ permissions: { allow: [] } });
    await runInit({ targetDir: dir, hooks: ['all'], pluginDir: plugin });

    const result = await runRemove({ targetDir: dir });
    expect(result).toMatchObject({ mcpJson: 'removed', claudeMd: 'removed', settings: 'removed' });
    expect(JSON.parse(await readFile(path.join(dir, '.mcp.json'), 'utf8'))).toEqual({
      mcpServers: { other: { command: 'x' } },
    });
    expect(await readFile(path.join(dir, 'CLAUDE.md'), 'utf8')).toBe('# Project\n\nNotes.\n');
    expect(await readSettings()).toEqual({ permissions: { allow: [] } });

    // A project that held only AWM content: every file is deleted.
    await rm(dir, { recursive: true });
    await runInit({ targetDir: dir, hooks: ['stop'], pluginDir: plugin });
    expect(await runRemove({ targetDir: dir })).toMatchObject({
      mcpJson: 'deleted',
      claudeMd: 'deleted',
      settings: 'deleted',
    });
    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(false);
    expect(existsSync(path.join(dir, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(settingsFile())).toBe(false);
    expect(existsSync(path.join(dir, '.claude'))).toBe(false);
  });

  it('on an uninitialised directory is a no-op (all absent)', async () => {
    await writeFile(path.join(dir, 'CLAUDE.md'), '# Project\n');
    await writeFile(path.join(dir, '.mcp.json'), '{"mcpServers":{}}');
    expect(await runRemove({ targetDir: dir })).toMatchObject({
      mcpJson: 'absent',
      claudeMd: 'absent',
      settings: 'absent',
    });
    expect(await runRemove({ targetDir: path.join(root, 'does-not-exist') })).toMatchObject({
      mcpJson: 'absent',
      claudeMd: 'absent',
      settings: 'absent',
    });
    expect(await readFile(path.join(dir, 'CLAUDE.md'), 'utf8')).toBe('# Project\n');
  });

  it('refuses a corrupt block and writes nothing', async () => {
    await runInit({ targetDir: dir });
    const mcp = await readFile(path.join(dir, '.mcp.json'), 'utf8');
    await writeFile(path.join(dir, 'CLAUDE.md'), `${CLAUDE_MD_BLOCK.split('\n')[0]}\nno end marker\n`);
    await expect(runRemove({ targetDir: dir })).rejects.toBeInstanceOf(InitRefusedError);
    expect(await readFile(path.join(dir, '.mcp.json'), 'utf8')).toBe(mcp);
  });

  it('removeBlock is the inverse of the upsert (middle, end, only, CRLF)', () => {
    expect(removeBlock(`A\n\n${CLAUDE_MD_BLOCK}\n\nB\n`)).toBe('A\n\nB\n');
    expect(removeBlock(`A\n\n${CLAUDE_MD_BLOCK}\n`)).toBe('A\n');
    expect(removeBlock(`${CLAUDE_MD_BLOCK}\n`)).toBe('');
    expect(removeBlock(`${CLAUDE_MD_BLOCK}\n\nB\n`)).toBe('B\n');
    expect(removeBlock(`A\r\n\r\n${CLAUDE_MD_BLOCK.replace(/\n/g, '\r\n')}\r\n`)).toBe('A\r\n');
    expect(removeBlock('no block\n')).toBe('no block\n');
    expect(removeBlock(null)).toBeNull();
  });
});

describe('awm init --check (hooks)', () => {
  it('reports none / current / outdated (exit 1) / unknown', async () => {
    await runInit({ targetDir: dir });
    let check = await runCheck({ targetDir: dir, pluginDir: plugin });
    expect(check.hooks.state).toBe('none');
    expect(check.exitCode).toBe(0);
    expect(check.settingsPath).toBe(settingsFile());

    await runInit({ targetDir: dir, hooks: ['stop'], pluginDir: plugin });
    check = await runCheck({ targetDir: dir, pluginDir: plugin });
    expect(check.hooks).toMatchObject({ state: 'current', scripts: ['capture-state.mjs', 'stop-reminder.mjs'] });
    expect(check.exitCode).toBe(0);

    const moved = path.join(root, 'moved', 'plugin');
    await cp(plugin, moved, { recursive: true });
    check = await runCheck({ targetDir: dir, pluginDir: moved });
    expect(check.hooks.state).toBe('outdated');
    expect(check.hooks.message).toMatch(/run awm init/);
    expect(check.exitCode).toBe(1);
    // A different --url makes them outdated too.
    expect((await runCheck({ targetDir: dir, pluginDir: plugin, url: 'http://localhost:4555/mcp' })).hooks.state).toBe(
      'outdated',
    );

    check = await runCheck({ targetDir: dir, pluginDir: path.join(root, 'gone') });
    expect(check.hooks.state).toBe('unknown');
    expect(check.exitCode).toBe(0);

    await writeSettings('{ broken');
    expect((await runCheck({ targetDir: dir, pluginDir: plugin })).hooks.state).toBe('unknown');
  });
});
