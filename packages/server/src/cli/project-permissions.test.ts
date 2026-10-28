import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runInit, runRemove } from './init.js';
import { initLines, removeLines } from './init-output.js';
import { AWM_PERMISSION_RULES, removeAwmPermissions, upsertAwmPermissions } from './project-permissions.js';

const RULES = [...AWM_PERMISSION_RULES];

describe('upsertAwmPermissions', () => {
  it('creates permissions.allow with the AWM rules when there is no file', () => {
    expect(upsertAwmPermissions(null)).toEqual({
      next: { permissions: { allow: ['mcp__plugin_awm_awm__*', 'mcp__awm__*'] } },
      action: 'created',
    });
  });

  it('appends only the missing rules and keeps every other key, entry and order', () => {
    const settings = {
      model: 'opus',
      permissions: { allow: ['Bash(pnpm lint)', 'mcp__awm__*'], deny: ['Bash(rm -rf *)'], ask: ['WebFetch'] },
      env: { A: '1' },
    };
    const before = structuredClone(settings);
    const { next, action } = upsertAwmPermissions(settings);
    expect(action).toBe('updated');
    expect(next).toEqual({
      model: 'opus',
      permissions: {
        allow: ['Bash(pnpm lint)', 'mcp__awm__*', 'mcp__plugin_awm_awm__*'],
        deny: ['Bash(rm -rf *)'],
        ask: ['WebFetch'],
      },
      env: { A: '1' },
    });
    expect(settings).toEqual(before); // input not mutated
  });

  it('is idempotent', () => {
    const once = upsertAwmPermissions({ permissions: { deny: ['X'] } }).next;
    const twice = upsertAwmPermissions(once);
    expect(twice).toEqual({ next: once, action: 'unchanged' });
    expect((twice.next.permissions as { allow: string[] }).allow).toEqual(RULES);
  });

  it('refuses shapes it cannot merge into', () => {
    expect(() => upsertAwmPermissions({ permissions: [] })).toThrow('"permissions" must be an object');
    expect(() => upsertAwmPermissions({ permissions: { allow: 'mcp__awm__*' } })).toThrow(
      '"permissions.allow" must be an array',
    );
  });
});

describe('removeAwmPermissions', () => {
  it('removes only the AWM rules and drops what is left empty', () => {
    expect(removeAwmPermissions({ permissions: { allow: [...RULES, 'Bash(ls)'] } })).toEqual({
      next: { permissions: { allow: ['Bash(ls)'] } },
      changed: true,
    });
    expect(removeAwmPermissions({ a: 1, permissions: { allow: RULES } })).toEqual({ next: { a: 1 }, changed: true });
    expect(removeAwmPermissions({ permissions: { allow: RULES, deny: ['X'] } }).next).toEqual({
      permissions: { deny: ['X'] },
    });
  });

  it('leaves settings without AWM rules (or with another shape) unchanged', () => {
    for (const s of [{}, { permissions: { allow: ['Bash(ls)'] } }, { permissions: 'x' }]) {
      expect(removeAwmPermissions(s)).toEqual({ next: s, changed: false });
    }
  });
});

describe('awm init and .claude/settings.json', () => {
  let dir: string;
  const file = () => path.join(dir, '.claude', 'settings.json');
  const read = async () => JSON.parse(await readFile(file(), 'utf8'));

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'awm-perms-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('creates the file, then leaves it unchanged on re-run', async () => {
    const first = await runInit({ targetDir: dir });
    expect(first).toMatchObject({ permissionsAction: 'created', projectSettingsPath: file() });
    expect(await read()).toEqual({ permissions: { allow: RULES } });
    expect(initLines(first, 'u').some((l) => l.startsWith(`Wrote (created) ${file()}`))).toBe(true);

    const text = await readFile(file(), 'utf8');
    const again = await runInit({ targetDir: dir });
    expect(again.permissionsAction).toBe('unchanged');
    expect(await readFile(file(), 'utf8')).toBe(text);
  });

  it('merges into an existing file without touching other entries', async () => {
    await mkdir(path.dirname(file()), { recursive: true });
    await writeFile(file(), JSON.stringify({ permissions: { allow: ['Bash(ls)'], deny: ['Read(.env)'] }, x: true }));
    expect((await runInit({ targetDir: dir })).permissionsAction).toBe('updated');
    expect(await read()).toEqual({ permissions: { allow: ['Bash(ls)', ...RULES], deny: ['Read(.env)'] }, x: true });
  });

  it('permissions: false skips the file', async () => {
    const result = await runInit({ targetDir: dir, permissions: false });
    expect(result.permissionsAction).toBe('skipped');
    expect(existsSync(file())).toBe(false);
  });

  it('an invalid file is left alone with a warning and init still runs', async () => {
    await mkdir(path.dirname(file()), { recursive: true });
    await writeFile(file(), '{broken');
    const result = await runInit({ targetDir: dir });
    expect(result.permissionsAction).toBe('skipped');
    expect(result.warnings.some((w) => w.includes('the AWM permissions were not added'))).toBe(true);
    expect(await readFile(file(), 'utf8')).toBe('{broken');
    expect(existsSync(path.join(dir, 'CLAUDE.md'))).toBe(true);
  });

  it('--remove takes the rules out: deletes a file left empty, keeps foreign entries', async () => {
    await runInit({ targetDir: dir });
    const removed = await runRemove({ targetDir: dir });
    expect(removed).toMatchObject({ projectSettings: 'deleted', projectSettingsPath: file() });
    expect(existsSync(path.join(dir, '.claude'))).toBe(false);
    expect(removeLines(removed)).toContain(`${file()}: removed AWM permissions; file deleted (nothing else left)`);

    await mkdir(path.dirname(file()), { recursive: true });
    await writeFile(file(), JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
    await runInit({ targetDir: dir });
    expect((await runRemove({ targetDir: dir })).projectSettings).toBe('removed');
    expect(await read()).toEqual({ permissions: { allow: ['Bash(ls)'] } });
    expect((await runRemove({ targetDir: dir })).projectSettings).toBe('absent');
  });
});
