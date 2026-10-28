import path from 'node:path';
import type { Settings } from './hooks.js';

/**
 * Shared (committed) Claude Code project settings that `awm init` adds the AWM permission entries to. Unlike the
 * machine-specific hooks in settings.local.json these entries are the same for every clone.
 */
export const PROJECT_SETTINGS_FILE = path.join('.claude', 'settings.json');

/**
 * `permissions.allow` entries for the AWM board tools: the plugin's server (`mcp__plugin_awm_awm__*`) and the
 * `.mcp.json` server `awm init` writes (`mcp__awm__*`). Allowed explicitly so the auto-mode classifier never
 * treats board writes (`update_subtask`, `add_note`, ...) as external system writes and denies them.
 */
export const AWM_PERMISSION_RULES = ['mcp__plugin_awm_awm__*', 'mcp__awm__*'] as const;

export type PermissionsAction = 'created' | 'updated' | 'unchanged' | 'skipped';

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Adds the missing AWM rules to `permissions.allow` of `settings` (null = no file). Idempotent; other keys, other
 * allow entries (and their order) and `deny` / `ask` stay as they are. Throws when `permissions` or
 * `permissions.allow` has a shape Claude Code would not accept, so nothing is written over it.
 */
export function upsertAwmPermissions(
  settings: Settings | null,
  file = PROJECT_SETTINGS_FILE,
): { next: Settings; action: PermissionsAction } {
  const base: Settings = settings ? structuredClone(settings) : {};
  if (base.permissions !== undefined && !isObject(base.permissions)) {
    throw new Error(`${file}: "permissions" must be an object`);
  }
  const permissions = (base.permissions ?? {}) as Record<string, unknown>;
  if (permissions.allow !== undefined && !Array.isArray(permissions.allow)) {
    throw new Error(`${file}: "permissions.allow" must be an array`);
  }
  const allow = (permissions.allow ?? []) as unknown[];
  const missing = AWM_PERMISSION_RULES.filter((rule) => !allow.includes(rule));
  if (missing.length === 0 && settings !== null) return { next: base, action: 'unchanged' };
  permissions.allow = [...allow, ...missing];
  base.permissions = permissions;
  return { next: base, action: settings === null ? 'created' : 'updated' };
}

/**
 * Removes the AWM rules from `permissions.allow` (for `awm init --remove`); an `allow` / `permissions` left empty
 * goes too. `changed: false` when there was nothing of ours (or a shape we do not touch).
 */
export function removeAwmPermissions(settings: Settings): { next: Settings; changed: boolean } {
  const permissions = settings.permissions;
  if (!isObject(permissions) || !Array.isArray(permissions.allow)) return { next: settings, changed: false };
  const rules: readonly unknown[] = AWM_PERMISSION_RULES;
  const allow = permissions.allow.filter((rule) => !rules.includes(rule));
  if (allow.length === permissions.allow.length) return { next: settings, changed: false };
  const next = structuredClone(settings);
  const nextPermissions = next.permissions as Record<string, unknown>;
  if (allow.length > 0) nextPermissions.allow = allow;
  else delete nextPermissions.allow;
  if (Object.keys(nextPermissions).length === 0) delete next.permissions;
  return { next, changed: true };
}
