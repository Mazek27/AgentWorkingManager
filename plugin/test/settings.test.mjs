// Per-repo settings (.claude/awm.json): the raw reader in lib.mjs and the validation in settings.mjs (pure).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findProject, projectIdentity, readRepoSettings, validProjectName } from '../hooks/scripts/lib.mjs';
import {
  autoClaimLine,
  clearSettingsCache,
  DEFAULT_SETTINGS,
  HOOK_DEFAULTS,
  HOOK_SWITCHES,
  hookEnabled,
  inboxDigestMin,
  loadSettings,
  pickAutoClaimTask,
  settingsWarnings,
  validateSettings,
} from '../hooks/scripts/settings.mjs';

/** What validateSettings gives for an empty file: DEFAULT_SETTINGS, every hook switch (subagents too), project null. */
const VALIDATED_DEFAULTS = { ...DEFAULT_SETTINGS, hooks: { ...HOOK_DEFAULTS }, project: null };

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'awm-settings-test-'));
  clearSettingsCache();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Writes `<dir>/.claude/awm.json` (an object is JSON-encoded, a string written as-is). */
function writeSettings(value, root = dir) {
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'awm.json'), typeof value === 'string' ? value : JSON.stringify(value));
}

describe('readRepoSettings', () => {
  it('returns {} for a missing cwd, directory or file and never throws', () => {
    expect(readRepoSettings(undefined)).toEqual({});
    expect(readRepoSettings('')).toEqual({});
    expect(readRepoSettings(join(dir, 'nope'))).toEqual({});
    expect(readRepoSettings(dir)).toEqual({});
  });

  it('returns {} for invalid JSON, an array, null or a scalar', () => {
    for (const raw of ['{ nope', '[1,2]', 'null', '42', '"x"', '']) {
      writeSettings(raw);
      expect(readRepoSettings(dir)).toEqual({});
    }
  });

  it('returns the raw object (BOM stripped) with unknown keys kept', () => {
    writeSettings('\uFEFF{"project":"X","gate":"block","dodAutoConfirm":["d1"],"hooks":{"todoSync":"no"}}');
    expect(readRepoSettings(dir)).toEqual({
      project: 'X',
      gate: 'block',
      dodAutoConfirm: ['d1'],
      hooks: { todoSync: 'no' },
    });
  });

  it('does not cache', () => {
    writeSettings({ project: 'A' });
    expect(readRepoSettings(dir).project).toBe('A');
    writeSettings({ project: 'B' });
    expect(readRepoSettings(dir).project).toBe('B');
  });
});

describe('validProjectName', () => {
  it('is a trimmed 1..100 char string, else ""', () => {
    expect(validProjectName('  Other ')).toBe('Other');
    expect(validProjectName('x'.repeat(100))).toBe('x'.repeat(100));
    expect(validProjectName('x'.repeat(101))).toBe('');
    expect(validProjectName('   ')).toBe('');
    expect(validProjectName(5)).toBe('');
    expect(validProjectName(null)).toBe('');
  });
});

describe('validateSettings', () => {
  it('DEFAULT_SETTINGS keeps the order awm init writes and has no project', () => {
    expect(JSON.stringify(DEFAULT_SETTINGS)).toBe(
      '{"autoClaim":false,"staleReminderMin":10,"hooks":{"todoSync":true,"stopReminder":true,"commitReminder":true,"commitLinks":true,"notify":true},"defaults":{"template":null,"milestone":null}}',
    );
    expect(HOOK_SWITCHES).toEqual([
      'todoSync',
      'stopReminder',
      'commitReminder',
      'commitLinks',
      'notify',
      'subagents',
      'pauseGate',
      'keyLinks',
      'wake',
    ]);
    expect(Object.isFrozen(DEFAULT_SETTINGS) && Object.isFrozen(DEFAULT_SETTINGS.hooks)).toBe(true);
    // subagents / pauseGate / keyLinks default to true, wake to false (opt-in), but are not written by awm init (old default files stay "default" for --remove).
    expect(HOOK_DEFAULTS).toEqual({
      ...DEFAULT_SETTINGS.hooks,
      subagents: true,
      pauseGate: true,
      keyLinks: true,
      wake: false,
    });
    expect(Object.keys(HOOK_DEFAULTS)).toEqual(HOOK_SWITCHES);
  });

  it('gives the defaults (project null) and no warnings for {}', () => {
    const { settings, warnings } = validateSettings({});
    expect(settings).toEqual(VALIDATED_DEFAULTS);
    expect(warnings).toEqual([]);
    expect(validateSettings(undefined).settings).toEqual(settings);
  });

  it('accepts valid values (trimmed names, staleReminderMin 0)', () => {
    const { settings, warnings } = validateSettings({
      project: ' Other ',
      autoClaim: true,
      staleReminderMin: 0,
      hooks: { todoSync: false, notify: false },
      defaults: { template: ' feature ', milestone: 'M1' },
    });
    expect(warnings).toEqual([]);
    expect(settings).toEqual({
      project: 'Other',
      autoClaim: true,
      staleReminderMin: 0,
      hooks: {
        todoSync: false,
        stopReminder: true,
        commitReminder: true,
        commitLinks: true,
        notify: false,
        subagents: true,
        pauseGate: true,
        keyLinks: true,
        wake: false,
      },
      defaults: { template: 'feature', milestone: 'M1' },
    });
    expect(validateSettings({ staleReminderMin: 1440, project: null }).warnings).toEqual([]);
  });

  it('falls back to the default with one warning per invalid value', () => {
    const { settings, warnings } = validateSettings({
      project: '   ',
      autoClaim: 'yes',
      staleReminderMin: 'x',
      hooks: { todoSync: 'no', stopReminder: 0 },
      defaults: { template: '', milestone: 'm'.repeat(81) },
    });
    expect(settings).toEqual(VALIDATED_DEFAULTS);
    expect(warnings).toEqual([
      'project must be a string of 1..100 chars (got "   ")',
      'autoClaim must be a boolean (got "yes")',
      'staleReminderMin must be an integer 0..1440 (got "x")',
      'hooks.todoSync must be a boolean (got "no")',
      'hooks.stopReminder must be a boolean (got 0)',
      'defaults.template must be a string of 1..80 chars or null (got "")',
      expect.stringMatching(/^defaults\.milestone must be a string of 1\.\.80 chars or null \(got "m+…\)$/),
    ]);
    for (const bad of [-1, 1441, 2.5, null]) {
      expect(validateSettings({ staleReminderMin: bad }).settings.staleReminderMin).toBe(10);
    }
  });

  it('non-object hooks / defaults fall back with a warning', () => {
    const { settings, warnings } = validateSettings({ hooks: [false], defaults: 'feature' });
    expect(settings.hooks).toEqual(HOOK_DEFAULTS);
    expect(settings.defaults).toEqual(DEFAULT_SETTINGS.defaults);
    expect(warnings).toEqual(['hooks must be an object (got [false])', 'defaults must be an object (got "feature")']);
  });

  it('keeps unknown top-level, hooks and defaults keys as they are', () => {
    const { settings, warnings } = validateSettings({
      gate: 'block',
      dodAutoConfirm: ['d1'],
      hooks: { custom: 1, todoSync: false },
      defaults: { priority: 'high' },
    });
    expect(warnings).toEqual([]);
    expect(settings.gate).toBe('block');
    expect(settings.dodAutoConfirm).toEqual(['d1']);
    expect(settings.hooks).toMatchObject({ custom: 1, todoSync: false, stopReminder: true });
    expect(settings.defaults).toEqual({ priority: 'high', template: null, milestone: null });
  });
});

describe('gateCommands', () => {
  it('is an optional boolean: kept when valid, one warning when not, none when absent', () => {
    expect(validateSettings({ gateCommands: false })).toMatchObject({
      settings: { gateCommands: false },
      warnings: [],
    });
    expect(validateSettings({}).warnings).toEqual([]);
    expect(validateSettings({ gateCommands: 'no' }).warnings).toEqual(['gateCommands must be a boolean (got "no")']);
  });
});

describe('inboxDigestMin', () => {
  it('defaults to 10, reads 0..10000 from the file and ignores invalid values', () => {
    expect(inboxDigestMin(join(dir, 'nope'))).toBe(10);
    for (const [raw, want] of [
      [3, 3],
      [0, 0],
      [10000, 10000],
      [-1, 10],
      [1.5, 10],
      ['5', 10],
      [10001, 10],
    ]) {
      clearSettingsCache();
      writeSettings({ inboxDigestMin: raw });
      expect(inboxDigestMin(dir)).toBe(want);
    }
  });
});

describe('loadSettings', () => {
  it('validates the repo file, caches per cwd until clearSettingsCache', () => {
    writeSettings({ autoClaim: true, staleReminderMin: 'x' });
    expect(loadSettings(dir).autoClaim).toBe(true);
    expect(settingsWarnings(dir)).toEqual(['staleReminderMin must be an integer 0..1440 (got "x")']);

    writeSettings({ autoClaim: false });
    expect(loadSettings(dir).autoClaim).toBe(true); // cached
    clearSettingsCache();
    expect(loadSettings(dir).autoClaim).toBe(false);
    expect(settingsWarnings(dir)).toEqual([]);
  });

  it('gives the defaults for a cwd without the file', () => {
    expect(loadSettings(join(dir, 'nope'))).toEqual(VALIDATED_DEFAULTS);
    expect(settingsWarnings(undefined)).toEqual([]);
  });
});

describe('hookEnabled', () => {
  it('is true unless the switch is false', () => {
    writeSettings({ hooks: { todoSync: false, commitLinks: 'off' } });
    expect(hookEnabled(dir, 'todoSync')).toBe(false);
    expect(hookEnabled(dir, 'commitLinks')).toBe(true); // invalid -> default
    expect(hookEnabled(dir, 'notify')).toBe(true);
    expect(hookEnabled(dir, 'subagents')).toBe(true);
    expect(hookEnabled(join(dir, 'nope'), 'todoSync')).toBe(true);
    clearSettingsCache();
    writeSettings({ hooks: { subagents: false } });
    expect(hookEnabled(dir, 'subagents')).toBe(false);
  });
});

describe('pickAutoClaimTask', () => {
  const t = (id, over = {}) => ({ id, title: id, status: 'todo', assignedAgentId: null, isReady: true, ...over });

  it('prefers a task assigned to me, else the first eligible in order', () => {
    const tasks = [t('a'), t('mine', { status: 'in_progress', assignedAgentId: 'me' }), t('b')];
    expect(pickAutoClaimTask(tasks, 'me').id).toBe('mine');
    expect(pickAutoClaimTask([t('a'), t('b')], 'me').id).toBe('a');
  });

  it('skips tasks held by others, not ready, blocked or done; takes orphaned ones', () => {
    const skipped = [
      t('held', { assignedAgentId: 'other' }),
      t('waiting', { isReady: false }),
      t('blocked', { status: 'blocked' }),
      t('done', { status: 'done' }),
    ];
    expect(pickAutoClaimTask(skipped, 'me')).toBeNull();
    expect(pickAutoClaimTask([...skipped, t('orph', { assignedAgentId: 'other', orphaned: true })], 'me').id).toBe(
      'orph',
    );
    expect(pickAutoClaimTask([t('noReadyFlag', { isReady: undefined })], 'me').id).toBe('noReadyFlag');
    expect(pickAutoClaimTask(null, 'me')).toBeNull();
  });

  it('autoClaimLine names the task and what to do', () => {
    expect(autoClaimLine({ id: 't2', title: 'Write docs' })).toBe(
      "AWM auto-claimed task #t2 'Write docs' for you (autoClaim in .claude/awm.json): read its handoff and notes with get_task, set its first open subtask in_progress and continue; release_task if the user wants other work.",
    );
  });
});

describe('projectIdentity with .claude/awm.json', () => {
  it('a "project" value overrides the name; rootPath stays', () => {
    writeSettings({ project: 'Other' });
    expect(projectIdentity(dir, () => '')).toEqual({ name: 'Other', rootPath: dir, fromSettings: true });
    writeSettings({ project: '' });
    expect(projectIdentity(dir, () => '')).toEqual({ name: basename(dir), rootPath: dir });
  });

  it('findProject falls back to any of the project roots (rootPaths from another OS)', () => {
    const list = [{ id: 'd', name: 'dual', rootPath: 'C:\\src\\MyRepo', rootPaths: ['/home/me/MyRepo'] }];
    expect(findProject(list, { name: 'x', rootPath: '/home/me/MyRepo' }, '/home/me/MyRepo/pkg').id).toBe('d');
    expect(
      findProject([{ id: 'o', name: 'old', rootPath: '/a' }], { name: 'x', rootPath: '/b' }, '/b'),
    ).toBeUndefined();
  });

  it('findProject matches an override by name only (no rootPath fallback to the repo project)', () => {
    const list = [{ id: 'p1', name: 'MyRepo', rootPath: 'C:/src/MyRepo' }];
    const override = { name: 'Other', rootPath: 'C:/src/MyRepo', fromSettings: true };
    expect(findProject(list, override, 'C:/src/MyRepo')).toBeUndefined();
    expect(findProject([...list, { id: 'p2', name: 'other', rootPath: null }], override, 'C:/src/MyRepo').id).toBe(
      'p2',
    );
    expect(findProject(list, { name: 'x', rootPath: 'C:/src/MyRepo' }, 'C:/src/MyRepo').id).toBe('p1');
  });
});
