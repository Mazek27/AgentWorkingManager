import path from 'node:path';

/** Per-repository AWM plugin settings written by `awm init` (the plugin reads them; see plugin/hooks/scripts/settings.mjs). */
export const REPO_SETTINGS_FILE = path.join('.claude', 'awm.json');

/**
 * Mirrors the plugin's DEFAULT_SETTINGS (same keys, same order; guarded by repo-settings.test.ts). No `project`,
 * `gate` or `dodAutoConfirm`: those stay opt-in. `hooks.stopReminder: false` silences all Stop-hook nudges.
 */
export const DEFAULT_REPO_SETTINGS = {
  autoClaim: false,
  staleReminderMin: 10,
  hooks: { todoSync: true, stopReminder: true, commitReminder: true, commitLinks: true, notify: true },
  defaults: { template: null, milestone: null },
};

export function defaultRepoSettingsText(): string {
  return `${JSON.stringify(DEFAULT_REPO_SETTINGS, null, 2)}\n`;
}

/** The text without a leading BOM (an editor may save one; the plugin strips it too). */
const stripBom = (raw: string): string => raw.replace(/^﻿+/, '');

export type RepoSettingsState = 'absent' | 'valid' | 'invalid';

export interface RepoSettingsInspection {
  state: RepoSettingsState;
  message: string;
}

/** Classifies the content of .claude/awm.json (null = no file). Informational: the plugin validates the values. */
export function inspectRepoSettings(raw: string | null): RepoSettingsInspection {
  if (raw === null) return { state: 'absent', message: 'no repo settings (awm init creates .claude/awm.json)' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch (err) {
    return { state: 'invalid', message: `invalid JSON: ${(err as Error).message}` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { state: 'invalid', message: 'invalid JSON: not an object' };
  }
  return { state: 'valid', message: 'repo settings present' };
}

/** True when the file still holds exactly the defaults (values and key order), i.e. nobody customised it. */
export function isDefaultRepoSettings(raw: string): boolean {
  try {
    return JSON.stringify(JSON.parse(stripBom(raw))) === JSON.stringify(DEFAULT_REPO_SETTINGS);
  } catch {
    return false;
  }
}
