import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AWM_HOOK_MARKER,
  buildHookCommand,
  hookEntries,
  installedAwmScripts,
  loadHookTemplate,
  parseHookSets,
  removeAwmHooks,
  resolvePluginDir,
  selectHooks,
  upsertAwmHooks,
} from './hooks.js';

const REPO_PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../plugin');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'awm hooks-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fixturePlugin(hooks: unknown): string {
  const plugin = path.join(dir, 'plugin');
  mkdirSync(path.join(plugin, 'hooks'), { recursive: true });
  writeFileSync(path.join(plugin, 'hooks', 'hooks.json'), JSON.stringify({ hooks }));
  return plugin;
}

const cmd = (script: string) => ({
  type: 'command',
  command: `node "\${CLAUDE_PLUGIN_ROOT}/hooks/scripts/${script}"`,
  timeout: 5,
});

describe('loadHookTemplate', () => {
  it('parses the real plugin/hooks/hooks.json (sync guard against the repo file)', () => {
    const tpl = loadHookTemplate(REPO_PLUGIN);
    const scripts = tpl.map((t) => t.script);
    expect(scripts).toEqual(
      expect.arrayContaining([
        'session-start.mjs',
        'capture-state.mjs',
        'stop-reminder.mjs',
        'pretool-reminder.mjs',
        'posttool-links.mjs',
        'subagent-lifecycle.mjs',
      ]),
    );
    expect(tpl.find((t) => t.script === 'capture-state.mjs')).toMatchObject({
      event: 'PostToolUse',
      matcher: '^mcp__(plugin_awm_)?awm__',
    });
    expect(tpl.find((t) => t.script === 'pretool-reminder.mjs')).toMatchObject({
      event: 'PreToolUse',
      matcher: 'Bash|PowerShell',
    });
    expect(tpl.find((t) => t.script === 'stop-reminder.mjs')).toMatchObject({ event: 'Stop', timeout: 10 });
  });

  it('rejects a command not in the template form', () => {
    const plugin = fixturePlugin({ Stop: [{ hooks: [{ type: 'command', command: 'node /abs/stop.mjs' }] }] });
    expect(() => loadHookTemplate(plugin)).toThrow(/template form/);
    const bad = fixturePlugin({ Stop: [{ hooks: [{ type: 'prompt', prompt: 'x' }] }] });
    expect(() => loadHookTemplate(bad)).toThrow(/template form/);
  });
});

describe('resolvePluginDir', () => {
  it('finds the checkout from this module, honours an override and AWM_PLUGIN_DIR', () => {
    expect(path.resolve(resolvePluginDir(undefined, {}))).toBe(REPO_PLUGIN);
    const plugin = fixturePlugin({});
    expect(resolvePluginDir(plugin, {})).toBe(plugin);
    expect(resolvePluginDir(undefined, { AWM_PLUGIN_DIR: plugin })).toBe(plugin);
    expect(() => resolvePluginDir(path.join(dir, 'nope'), {})).toThrow(/Not an AWM plugin directory/);
  });
});

describe('parseHookSets', () => {
  it('bare flag = stop; comma lists de-duplicated; none alone; unknown names fail', () => {
    expect(parseHookSets(true)).toEqual(['stop']);
    expect(parseHookSets('stop,pretool,stop')).toEqual(['stop', 'pretool']);
    expect(parseHookSets('ALL')).toEqual(['all']);
    expect(parseHookSets('none')).toBe('none');
    expect(() => parseHookSets('C:/Repo')).toThrow(/Unknown hook set "C:\/Repo".*target directory before --hooks/);
    expect(() => parseHookSets('stop,none')).toThrow(/Unknown hook set "none"/);
  });
});

describe('selectHooks / buildHookCommand', () => {
  const tpl = loadHookTemplate(REPO_PLUGIN);

  it('stop = capture-state + stop-reminder; pretool adds the commit hooks; all = everything; union in template order', () => {
    expect(selectHooks(tpl, ['stop']).map((t) => t.script)).toEqual(['capture-state.mjs', 'stop-reminder.mjs']);
    expect(
      selectHooks(tpl, ['pretool'])
        .map((t) => t.script)
        .sort(),
    ).toEqual(
      [
        'capture-state.mjs',
        'posttool-links.mjs',
        'posttool-links.mjs',
        'pretool-reminder.mjs',
        'push-gate.mjs',
        'test-result.mjs',
        'test-result.mjs',
      ].sort(),
    );
    // posttool-links.mjs and test-result.mjs run on PostToolUse and PostToolUseFailure: two template entries each.
    expect(selectHooks(tpl, ['stop', 'pretool'])).toHaveLength(8);
    expect(selectHooks(tpl, ['all', 'stop'])).toEqual(tpl);
  });

  it('absolute forward-slash quoted path + marker; --awm-url only when given', () => {
    const plugin = 'C:\\Program Files\\awm\\plugin';
    const c = buildHookCommand(plugin, 'stop-reminder.mjs');
    expect(c).toBe(
      `node "${path.resolve(plugin).replace(/\\/g, '/')}/hooks/scripts/stop-reminder.mjs" ${AWM_HOOK_MARKER}`,
    );
    expect(buildHookCommand(plugin, 'x.mjs', { url: 'http://localhost:4555/mcp' })).toMatch(
      / --awm-source=init --awm-url=http:\/\/localhost:4555$/,
    );
    expect(buildHookCommand(plugin, 'x.mjs', { url: 'http://h:1/a&b/mcp' })).toMatch(/ "--awm-url=http:\/\/h:1\/a&b"$/);
  });
});

describe('upsertAwmHooks / removeAwmHooks / installedAwmScripts', () => {
  const tpl = loadHookTemplate(REPO_PLUGIN);
  const entries = hookEntries('/awm/plugin', selectHooks(tpl, ['stop']));
  const foreign = {
    permissions: { allow: ['Bash(ls)'] },
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: 'echo bye' }] }],
      PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'lint' }] }],
    },
    custom: 1,
  };

  it('appends one group per entry, keeps foreign content, and is idempotent', () => {
    const once = upsertAwmHooks(foreign, entries);
    expect(once.permissions).toEqual(foreign.permissions);
    expect(once.custom).toBe(1);
    const hooks = once.hooks as Record<string, unknown[]>;
    expect(hooks.Stop).toHaveLength(2);
    expect(hooks.Stop![0]).toEqual(foreign.hooks.Stop[0]);
    expect(hooks.Stop![1]).toEqual({ hooks: [{ type: 'command', command: entries[1]!.command, timeout: 10 }] });
    expect(hooks.PostToolUse).toEqual([
      { matcher: '^mcp__(plugin_awm_)?awm__', hooks: [{ type: 'command', command: entries[0]!.command, timeout: 10 }] },
    ]);
    expect(JSON.stringify(upsertAwmHooks(once, entries))).toBe(JSON.stringify(once));
    expect(installedAwmScripts(once).sort()).toEqual(['capture-state.mjs', 'stop-reminder.mjs']);
    expect(foreign.hooks.Stop).toHaveLength(1); // input not mutated
  });

  it('removes only AWM handlers and prunes the groups / events / hooks object it emptied', () => {
    const once = upsertAwmHooks(foreign, entries);
    expect(removeAwmHooks(once)).toEqual(foreign);
    expect(removeAwmHooks(upsertAwmHooks({}, entries))).toEqual({});
    // A user group that also holds an AWM handler keeps the user's handler.
    const mixed = {
      hooks: {
        Stop: [
          {
            hooks: [
              { type: 'command', command: 'echo x' },
              { type: 'command', command: entries[1]!.command },
            ],
          },
        ],
      },
    };
    expect(removeAwmHooks(mixed)).toEqual({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo x' }] }] } });
    // Empty structures that were not emptied by the removal stay.
    expect(removeAwmHooks({ hooks: { Stop: [] } })).toEqual({ hooks: { Stop: [] } });
  });

  it('refuses a non-object hooks value', () => {
    expect(() => upsertAwmHooks({ hooks: [] }, entries)).toThrow(/must be an object/);
  });
});
