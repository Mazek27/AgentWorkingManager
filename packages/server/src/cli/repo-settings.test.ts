import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REPO_SETTINGS,
  defaultRepoSettingsText,
  inspectRepoSettings,
  isDefaultRepoSettings,
  REPO_SETTINGS_FILE,
} from './repo-settings.js';

describe('repo settings defaults', () => {
  it('has a stable text and file name', () => {
    expect(REPO_SETTINGS_FILE.replace(/\\/g, '/')).toBe('.claude/awm.json');
    expect(defaultRepoSettingsText()).toBe(`${JSON.stringify(DEFAULT_REPO_SETTINGS, null, 2)}\n`);
    expect(defaultRepoSettingsText()).toBe(`{
  "autoClaim": false,
  "staleReminderMin": 10,
  "hooks": {
    "todoSync": true,
    "stopReminder": true,
    "commitReminder": true,
    "commitLinks": true,
    "notify": true
  },
  "defaults": {
    "template": null,
    "milestone": null
  }
}
`);
  });

  it('mirrors the plugin DEFAULT_SETTINGS (sync guard)', async () => {
    const plugin = (await import(new URL('../../../../plugin/hooks/scripts/settings.mjs', import.meta.url).href)) as {
      DEFAULT_SETTINGS: unknown;
    };
    const pluginJson = JSON.stringify(plugin.DEFAULT_SETTINGS);
    expect(JSON.parse(pluginJson)).toEqual(DEFAULT_REPO_SETTINGS);
    expect(pluginJson).toBe(JSON.stringify(DEFAULT_REPO_SETTINGS)); // key order too
  });
});

describe('inspectRepoSettings', () => {
  it('reports absent / valid / invalid', () => {
    expect(inspectRepoSettings(null)).toEqual({
      state: 'absent',
      message: 'no repo settings (awm init creates .claude/awm.json)',
    });
    expect(inspectRepoSettings('{"autoClaim":true}')).toEqual({ state: 'valid', message: 'repo settings present' });
    const bad = inspectRepoSettings('{nope');
    expect(bad.state).toBe('invalid');
    expect(bad.message).toMatch(/^invalid JSON: .+/);
    expect(inspectRepoSettings('[]').state).toBe('invalid');
    expect(inspectRepoSettings('"x"').state).toBe('invalid');
    expect(inspectRepoSettings('null').state).toBe('invalid');
  });

  it('ignores a leading BOM (as the plugin does)', () => {
    expect(inspectRepoSettings('﻿{"autoClaim":true}')).toEqual({ state: 'valid', message: 'repo settings present' });
    expect(inspectRepoSettings(`﻿${defaultRepoSettingsText()}`).state).toBe('valid');
    expect(inspectRepoSettings('﻿{nope').state).toBe('invalid');
  });
});

describe('isDefaultRepoSettings', () => {
  it('is true for the default text and false after any edit', () => {
    expect(isDefaultRepoSettings(defaultRepoSettingsText())).toBe(true);
    expect(isDefaultRepoSettings(JSON.stringify(DEFAULT_REPO_SETTINGS))).toBe(true);
    expect(isDefaultRepoSettings(JSON.stringify({ ...DEFAULT_REPO_SETTINGS, autoClaim: true }, null, 2))).toBe(false);
    expect(isDefaultRepoSettings(JSON.stringify({ ...DEFAULT_REPO_SETTINGS, project: 'x' }))).toBe(false);
    expect(isDefaultRepoSettings('{}')).toBe(false);
    expect(isDefaultRepoSettings('garbage')).toBe(false);
  });

  it('ignores a leading BOM (an editor that saved the defaults with one did not customise them)', () => {
    expect(isDefaultRepoSettings(`﻿${defaultRepoSettingsText()}`)).toBe(true);
    expect(isDefaultRepoSettings(`﻿${JSON.stringify({ ...DEFAULT_REPO_SETTINGS, autoClaim: true }, null, 2)}`)).toBe(
      false,
    );
  });
});
