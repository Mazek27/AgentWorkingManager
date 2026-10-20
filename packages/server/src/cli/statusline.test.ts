import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertStatusLineScript,
  buildStatusLineCommand,
  inspectStatusLine,
  parseStatusLineMode,
  removeAwmStatusLine,
  STATUSLINE_SCRIPT,
  upsertAwmStatusLine,
} from './statusline.js';

const REPO_PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../plugin');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'awm statusline-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const awmCommand = 'node "/awm/plugin/statusline/awm-status.mjs" --awm-source=init';
const awmEntry = { type: 'command', command: awmCommand, padding: 0 };

describe('buildStatusLineCommand', () => {
  it('quotes the script path (spaces) with forward slashes and the init marker', () => {
    const plugin = path.join(dir, 'plugin');
    const cmd = buildStatusLineCommand(plugin, {});
    expect(cmd).toBe(`node "${plugin.replace(/\\/g, '/')}/${STATUSLINE_SCRIPT}" --awm-source=init`);
    expect(cmd).toContain('/awm statusline-');
    expect(STATUSLINE_SCRIPT).toBe('statusline/awm-status.mjs');
  });

  it('converts Windows backslashes to forward slashes', () => {
    const cmd = buildStatusLineCommand(String.raw`C:\Users\me\My Projects\awm\plugin`, {});
    expect(cmd).toContain('/Users/me/My Projects/awm/plugin/statusline/awm-status.mjs" --awm-source=init');
    expect(cmd).not.toContain('\\');
  });

  it('adds --awm-url with the origin for a non-default MCP URL (quoted when it has special characters)', () => {
    expect(buildStatusLineCommand('/p', { url: 'http://localhost:4100/mcp' })).toMatch(
      /--awm-source=init --awm-url=http:\/\/localhost:4100$/,
    );
    expect(buildStatusLineCommand('/p', { url: 'http://h:4000/a b/mcp/' })).toMatch(
      / "--awm-url=http:\/\/h:4000\/a b"$/,
    );
    expect(buildStatusLineCommand('/p', {})).not.toContain('--awm-url');
  });
});

describe('assertStatusLineScript', () => {
  it('accepts a plugin dir with the script and names the dir otherwise', () => {
    expect(() => assertStatusLineScript(REPO_PLUGIN)).not.toThrow();
    expect(() => assertStatusLineScript(dir)).toThrow(`statusline script not found in ${dir} (use --plugin-dir)`);
    mkdirSync(path.join(dir, 'statusline'));
    writeFileSync(path.join(dir, 'statusline', 'awm-status.mjs'), '');
    expect(() => assertStatusLineScript(dir)).not.toThrow();
  });
});

describe('inspectStatusLine', () => {
  it('classifies none / awm / custom', () => {
    expect(inspectStatusLine({})).toBe('none');
    expect(inspectStatusLine({ statusLine: awmEntry })).toBe('awm');
    expect(
      inspectStatusLine({
        statusLine: {
          type: 'command',
          command: String.raw`node "C:\x\plugin\statusline\awm-status.mjs" --awm-source=init`,
        },
      }),
    ).toBe('awm');
    expect(inspectStatusLine({ statusLine: { type: 'command', command: '~/.claude/my-statusline.sh' } })).toBe(
      'custom',
    );
    expect(
      inspectStatusLine({ statusLine: { type: 'command', command: 'node "/awm/plugin/statusline/awm-status.mjs"' } }),
    ).toBe('custom'); // no init marker
    // the init marker on another script is not ours
    expect(
      inspectStatusLine({
        statusLine: { type: 'command', command: 'node "/x/plugin/statusline/other.mjs" --awm-source=init' },
      }),
    ).toBe('custom');
    expect(
      inspectStatusLine({ statusLine: { type: 'command', command: 'node "/x/my-awm-status.mjs" --awm-source=init' } }),
    ).toBe('custom');
    // near-miss markers
    for (const near of [
      '--awm-source=initial',
      '--awm-source=init2',
      '--awm-source',
      '-awm-source=init',
      'x--awm-source=init',
      '--awm-source=INIT',
    ]) {
      expect(
        inspectStatusLine({
          statusLine: { type: 'command', command: `node "/x/plugin/statusline/awm-status.mjs" ${near}` },
        }),
        near,
      ).toBe('custom');
    }
    expect(inspectStatusLine({ statusLine: 'weird' })).toBe('custom');
    expect(inspectStatusLine({ statusLine: { type: 'command' } })).toBe('custom');
  });
});

describe('upsertAwmStatusLine', () => {
  it('creates, updates and leaves unchanged', () => {
    const settings = { permissions: { allow: ['Bash(ls)'] } };
    const created = upsertAwmStatusLine(settings, awmCommand);
    expect(created.action).toBe('created');
    expect(created.next).toEqual({ ...settings, statusLine: awmEntry });
    expect(settings).toEqual({ permissions: { allow: ['Bash(ls)'] } }); // pure

    expect(upsertAwmStatusLine(created.next, awmCommand)).toEqual({ next: created.next, action: 'unchanged' });
    const moved = upsertAwmStatusLine(created.next, 'node "/other/plugin/statusline/awm-status.mjs" --awm-source=init');
    expect(moved.action).toBe('updated');
    expect(moved.next.statusLine).toEqual({
      type: 'command',
      command: 'node "/other/plugin/statusline/awm-status.mjs" --awm-source=init',
      padding: 0,
    });
  });

  it('normalises an AWM entry with a foreign padding', () => {
    const r = upsertAwmStatusLine({ statusLine: { ...awmEntry, padding: 2 } }, awmCommand);
    expect(r.action).toBe('updated');
    expect(r.next.statusLine).toEqual(awmEntry);
  });

  it('never replaces a custom statusLine', () => {
    const settings = { statusLine: { type: 'command', command: 'my-script.sh', padding: 1 }, env: { A: '1' } };
    const r = upsertAwmStatusLine(settings, awmCommand);
    expect(r.action).toBe('custom');
    expect(r.next).toBe(settings);
    expect(r.next).toEqual({ statusLine: { type: 'command', command: 'my-script.sh', padding: 1 }, env: { A: '1' } });
  });
});

describe('removeAwmStatusLine', () => {
  it('removes only an AWM statusLine', () => {
    expect(removeAwmStatusLine({ statusLine: awmEntry, env: { A: '1' } })).toEqual({ env: { A: '1' } });
    expect(removeAwmStatusLine({ statusLine: awmEntry })).toEqual({});
    const custom = { statusLine: { type: 'command', command: 'mine.sh' } };
    expect(removeAwmStatusLine(custom)).toEqual(custom);
    expect(removeAwmStatusLine({ hooks: {} })).toEqual({ hooks: {} });
  });
});

describe('parseStatusLineMode', () => {
  it('maps a bare flag and "on" to on, "none" to none, and rejects anything else', () => {
    expect(parseStatusLineMode(true)).toBe('on');
    expect(parseStatusLineMode('on')).toBe('on');
    expect(parseStatusLineMode(' NONE ')).toBe('none');
    expect(() => parseStatusLineMode('./repo')).toThrow(/Unknown --statusline value "\.\/repo".*none/);
  });
});
