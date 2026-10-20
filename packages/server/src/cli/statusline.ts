// `awm init --statusline`: a project-local `statusLine` entry in .claude/settings.local.json that runs the AWM
// plugin's statusline/awm-status.mjs from the AWM checkout. Recognised by the `--awm-source=init` marker in its
// command (same convention as the init hooks). A user's own statusLine is never replaced. All transforms are pure.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { AWM_HOOK_MARKER, awmUrlArg, type Settings } from './hooks.js';

/** The segment script, relative to the AWM plugin directory. */
export const STATUSLINE_SCRIPT = 'statusline/awm-status.mjs';

export type StatusLineKind = 'none' | 'awm' | 'custom';
export type StatusLineUpsertAction = 'created' | 'updated' | 'unchanged' | 'custom';

const toPosix = (p: string) => p.replace(/\\/g, '/');
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const MARKER_RE = new RegExp(`(?:^|\\s)${AWM_HOOK_MARKER}(?:\\s|$)`);

/** Value of `--statusline [mode]`: a bare flag or `on` installs, `none` removes; anything else is a usage error. */
export function parseStatusLineMode(value: string | true): 'on' | 'none' {
  if (value === true) return 'on';
  const mode = value.trim().toLowerCase();
  if (mode === 'on' || mode === 'none') return mode;
  throw new Error(
    `Unknown --statusline value "${value}": use none to remove the AWM statusline, or no value to install it. ` +
      'Put the target directory before --statusline (awm init <dir> --statusline).',
  );
}

/** Throws when `<pluginDir>/statusline/awm-status.mjs` does not exist. */
export function assertStatusLineScript(pluginDir: string): void {
  if (!existsSync(path.join(pluginDir, STATUSLINE_SCRIPT))) {
    throw new Error(`statusline script not found in ${pluginDir} (use --plugin-dir)`);
  }
}

/**
 * `node "<pluginDir>/statusline/awm-status.mjs" --awm-source=init[ --awm-url=<origin>]` (forward slashes, path
 * double-quoted; `--awm-url` only for a non-default MCP `url`), like buildHookCommand.
 */
export function buildStatusLineCommand(pluginDir: string, opts: { url?: string } = {}): string {
  return `node "${toPosix(path.resolve(pluginDir))}/${STATUSLINE_SCRIPT}" ${AWM_HOOK_MARKER}${awmUrlArg(opts.url)}`;
}

/** `none` = no statusLine, `awm` = one written by awm init (script + marker in the command), `custom` = anything else. */
export function inspectStatusLine(settings: Settings): StatusLineKind {
  const sl = settings.statusLine;
  if (sl === undefined) return 'none';
  const command = isObject(sl) && typeof sl.command === 'string' ? toPosix(sl.command) : '';
  return command.includes(`/${STATUSLINE_SCRIPT}`) && MARKER_RE.test(command) ? 'awm' : 'custom';
}

/**
 * Writes `statusLine: { type: 'command', command, padding: 0 }`. A custom statusLine is never replaced
 * (`action: 'custom'`, `next` is `settings` itself). Pure and idempotent.
 */
export function upsertAwmStatusLine(
  settings: Settings,
  command: string,
): { next: Settings; action: StatusLineUpsertAction } {
  const kind = inspectStatusLine(settings);
  if (kind === 'custom') return { next: settings, action: 'custom' };
  const next = structuredClone(settings);
  next.statusLine = { type: 'command', command, padding: 0 };
  if (kind === 'none') return { next, action: 'created' };
  return JSON.stringify(next) === JSON.stringify(settings)
    ? { next: settings, action: 'unchanged' }
    : { next, action: 'updated' };
}

/** Removes the statusLine when it is an AWM one; everything else (including a custom statusLine) is kept. Pure. */
export function removeAwmStatusLine(settings: Settings): Settings {
  if (inspectStatusLine(settings) !== 'awm') return settings;
  const next = structuredClone(settings);
  delete next.statusLine;
  return next;
}
