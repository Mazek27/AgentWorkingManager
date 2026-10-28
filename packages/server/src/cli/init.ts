import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AWM_PROTOCOL_VERSION } from '@awm/shared';
import { awmHome, readTokenFile, tokenFilePath, validateToken } from '../auth/config.js';
import { CLAUDE_MD_BLOCK, CLAUDE_MD_END, CLAUDE_MD_START_RE } from './claude-md-block.js';
import {
  type HookSet,
  hookEntries,
  installedAwmScripts,
  loadHookTemplate,
  removeAwmHooks,
  resolvePluginDir,
  type Settings,
  selectHooks,
  upsertAwmHooks,
} from './hooks.js';
import {
  type PermissionsAction,
  PROJECT_SETTINGS_FILE,
  removeAwmPermissions,
  upsertAwmPermissions,
} from './project-permissions.js';
import {
  defaultRepoSettingsText,
  inspectRepoSettings,
  isDefaultRepoSettings,
  REPO_SETTINGS_FILE,
  type RepoSettingsInspection,
} from './repo-settings.js';
import {
  assertStatusLineScript,
  buildStatusLineCommand,
  inspectStatusLine,
  removeAwmStatusLine,
  upsertAwmStatusLine,
} from './statusline.js';

export const DEFAULT_MCP_URL = 'http://127.0.0.1:4000/mcp';

/** Project-local Claude Code settings file that `awm init --hooks` writes (never the shared settings.json). */
export const SETTINGS_FILE = path.join('.claude', 'settings.local.json');

/** State of the AWM block in a CLAUDE.md (see CONTRACT "Protocol versioning"). */
export type BlockState = 'missing' | 'current' | 'outdated' | 'modified' | 'newer' | 'corrupt';

export interface BlockInspection {
  state: BlockState;
  /** Protocol version declared by the start marker (0 = legacy unversioned marker). */
  version?: number;
  /** Why the block is corrupt. */
  reason?: string;
  /** Offsets of the block (start marker to end of end marker) in the LF-normalized text. */
  start?: number;
  end?: number;
}

export interface InitOptions {
  targetDir: string;
  url?: string;
  /** Replace a block written by a newer awm (never repairs a corrupt one). */
  force?: boolean;
  /**
   * Hook sets to install into `.claude/settings.local.json`; `'none'` removes AWM hooks. Undefined refreshes
   * already installed AWM hooks (and adds none).
   */
  hooks?: HookSet[] | 'none';
  /**
   * `'on'` installs the AWM statusline segment (`statusLine`) into `.claude/settings.local.json` (a custom
   * statusLine is never replaced), `'none'` removes an AWM one. Undefined refreshes an installed AWM statusLine.
   */
  statusline?: 'on' | 'none';
  /** AWM plugin directory (default: env AWM_PLUGIN_DIR, else found from this module's location). */
  pluginDir?: string;
  /**
   * `mcpServers.awm.headers.Authorization`: undefined keeps the existing headers. `literal` writes
   * `Bearer <token>` (default token: the `$AWM_HOME/token` file), `env` writes `Bearer ${VAR}` (default
   * `AWM_TOKEN`), `none` removes the header.
   */
  token?: TokenHeaderOption;
  /** `$AWM_HOME` for `--token` without a value (default env `AWM_HOME`, else `~/.awm`). */
  awmHome?: string;
  /** Create `.claude/awm.json` with the AWM plugin defaults when it does not exist (default true; never overwrites). */
  repoSettings?: boolean;
  /**
   * Add the AWM tool rules (`mcp__plugin_awm_awm__*`, `mcp__awm__*`) to `permissions.allow` in `.claude/settings.json`
   * (default true; idempotent, other entries untouched).
   */
  permissions?: boolean;
}

export type TokenHeaderOption =
  | { mode: 'literal'; token?: string }
  | { mode: 'env'; variable?: string }
  | { mode: 'none' };

/** Default env variable of `awm init --token-env`. */
export const DEFAULT_TOKEN_ENV = 'AWM_TOKEN';

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** State of `mcpServers.awm.headers.Authorization` in .mcp.json. */
export type TokenHeaderState = 'no-server' | 'none' | 'env' | 'literal' | 'other';

export interface TokenHeaderInspection {
  state: TokenHeaderState;
  /** The env variable of an `env` header. */
  variable?: string;
  message: string;
}

export type HooksAction = 'created' | 'updated' | 'unchanged' | 'removed' | 'skipped';
export type StatusLineAction = 'created' | 'updated' | 'unchanged' | 'removed' | 'custom' | 'skipped';

export interface InitResult {
  mcpJsonPath: string;
  claudeMdPath: string;
  /** What happened to CLAUDE.md. */
  claudeMdAction: 'created' | 'updated' | 'appended' | 'unchanged';
  /** The block's state before this run. */
  previous: BlockInspection;
  settingsPath: string;
  /** What happened to the AWM hooks in settings.local.json (`skipped` = none requested or installed). */
  hooksAction: HooksAction;
  /** Scripts of the AWM hooks present after this run. */
  hookScripts: string[];
  /** What happened to the AWM `statusLine` in settings.local.json (`custom` = a user's own statusLine was left alone). */
  statuslineAction: StatusLineAction;
  /** The Authorization header of mcpServers.awm after this run. */
  tokenHeader: TokenHeaderInspection;
  repoSettingsPath: string;
  /** `created` = written now, `kept` = the file already existed (left as is), `skipped` = disabled (repoSettings: false). */
  repoSettingsAction: 'created' | 'kept' | 'skipped';
  projectSettingsPath: string;
  /** What happened to the AWM `permissions.allow` rules in .claude/settings.json (`skipped` = permissions: false). */
  permissionsAction: PermissionsAction;
  /** Non-fatal hints (printed by the CLI). */
  warnings: string[];
}

/** Per file: `removed` = AWM content cut out, `deleted` = the file held only AWM content, `absent` = nothing to do. */
export type RemoveAction = 'removed' | 'deleted' | 'absent';

export interface RemoveResult {
  mcpJsonPath: string;
  claudeMdPath: string;
  settingsPath: string;
  mcpJson: RemoveAction;
  claudeMd: RemoveAction;
  settings: RemoveAction;
  repoSettingsPath: string;
  /** `deleted` = an unmodified default awm.json was removed, `kept` = it was customised (or unreadable), `absent` = none. */
  repoSettings: 'deleted' | 'kept' | 'absent';
  projectSettingsPath: string;
  /** The AWM rules in `permissions.allow` of .claude/settings.json. */
  projectSettings: RemoveAction;
}

export type HooksState = 'none' | 'current' | 'outdated' | 'unknown';
export type StatusLineState = 'none' | 'current' | 'outdated' | 'custom' | 'unknown';

export interface CheckResult {
  claudeMdPath: string;
  state: BlockState;
  version?: number;
  /** 0 = current, 1 = missing/outdated/modified block or outdated hooks (`awm init` fixes it), 2 = newer/corrupt. */
  exitCode: 0 | 1 | 2;
  message: string;
  settingsPath: string;
  hooks: { state: HooksState; scripts: string[]; message: string };
  /** Informational only (never changes the exit code). */
  statusline: { state: StatusLineState; message: string };
  mcpJsonPath: string;
  /** Informational only (never changes the exit code). */
  tokenHeader: TokenHeaderInspection;
  /** Informational only (never changes the exit code). */
  repoSettings: RepoSettingsInspection & { path: string };
}

/** `awm init` refused to touch CLAUDE.md (corrupt block, or newer block without --force). */
export class InitRefusedError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = 'InitRefusedError';
  }
}

async function readIfExists(file: string): Promise<string | null> {
  return existsSync(file) ? readFile(file, 'utf8') : null;
}

/** Content of .claude/awm.json; a directory (or anything else unreadable) of that name reads as unusable text, never throws. */
async function readRepoSettingsRaw(file: string): Promise<string | null> {
  try {
    return await readIfExists(file);
  } catch {
    return '<not a readable file>';
  }
}

const toLf = (s: string) => s.replace(/\r\n/g, '\n');

/** Locates and classifies the AWM block in a CLAUDE.md (null = no file). CRLF is compared as LF. */
export function inspectBlock(content: string | null): BlockInspection {
  if (content === null) return { state: 'missing' };
  const text = toLf(content);
  const starts = [...text.matchAll(new RegExp(CLAUDE_MD_START_RE.source, 'g'))];
  if (starts.length === 0) return { state: 'missing' };
  const first = starts[0]!;
  const version = first[1] === undefined ? 0 : Number(first[1]);
  if (starts.length > 1) return { state: 'corrupt', version, reason: `${starts.length} start markers` };
  const start = first.index;
  const endIdx = text.indexOf(CLAUDE_MD_END, start + first[0].length);
  if (endIdx === -1) return { state: 'corrupt', version, reason: 'start marker without end marker' };
  const end = endIdx + CLAUDE_MD_END.length;
  const range = { version, start, end };
  if (version < AWM_PROTOCOL_VERSION) return { state: 'outdated', ...range };
  if (version > AWM_PROTOCOL_VERSION) return { state: 'newer', ...range };
  return { state: text.slice(start, end) === CLAUDE_MD_BLOCK ? 'current' : 'modified', ...range };
}

/**
 * Computes the new CLAUDE.md content (null = no file yet). Replaces the block in place, or appends it
 * when missing. Throws InitRefusedError for a corrupt block, or a newer one unless `force`.
 * Keeps the file's line endings (CRLF if the file uses CRLF).
 */
export function upsertBlock(existing: string | null, opts: { force?: boolean } = {}): string {
  if (existing === null || existing.trim() === '') return `${CLAUDE_MD_BLOCK}\n`;
  const info = inspectBlock(existing);
  if (info.state === 'corrupt') {
    throw new InitRefusedError(
      `AWM block in CLAUDE.md is corrupt (${info.reason}); fix it by hand, then rerun awm init.`,
    );
  }
  if (info.state === 'newer' && !opts.force) {
    throw new InitRefusedError(
      `AWM block in CLAUDE.md was written by a newer awm (protocol ${info.version} > ${AWM_PROTOCOL_VERSION}); ` +
        'update awm, or pass --force to downgrade it.',
    );
  }
  const crlf = existing.includes('\r\n');
  const text = toLf(existing);
  const next =
    info.state === 'missing'
      ? `${text.replace(/\s+$/, '')}\n\n${CLAUDE_MD_BLOCK}\n`
      : text.slice(0, info.start) + CLAUDE_MD_BLOCK + text.slice(info.end);
  if (next === text) return existing; // unchanged: keep the bytes as they are
  return crlf ? next.replace(/\n/g, '\r\n') : next;
}

const CHECK_EXIT: Record<BlockState, 0 | 1 | 2> = {
  current: 0,
  missing: 1,
  outdated: 1,
  modified: 1,
  newer: 2,
  corrupt: 2,
};

function checkMessage(info: BlockInspection): string {
  const v = AWM_PROTOCOL_VERSION;
  switch (info.state) {
    case 'current':
      return `current (protocol ${v})`;
    case 'missing':
      return 'missing (no AWM block; run awm init)';
    case 'outdated':
      return `outdated (v${info.version} → v${v}; run awm init to upgrade)`;
    case 'modified':
      return `modified (protocol ${v}, differs from the canonical block; awm init replaces it)`;
    case 'newer':
      return `newer (written by a newer awm: protocol ${info.version} > ${v}; update awm, or awm init --force)`;
    case 'corrupt':
      return `corrupt (${info.reason}; fix by hand)`;
  }
}

/**
 * Inverse of `upsertBlock`: cuts the AWM block and one adjacent blank line (null = no file; unchanged when
 * there is no block). Throws InitRefusedError for a corrupt block. Keeps CRLF line endings.
 */
export function removeBlock(existing: string | null): string | null {
  if (existing === null) return null;
  const info = inspectBlock(existing);
  if (info.state === 'missing') return existing;
  if (info.state === 'corrupt') {
    throw new InitRefusedError(
      `AWM block in CLAUDE.md is corrupt (${info.reason}); fix it by hand, then rerun awm init --remove.`,
    );
  }
  const crlf = existing.includes('\r\n');
  const text = toLf(existing);
  let before = text.slice(0, info.start);
  let after = text.slice(info.end);
  if (after.startsWith('\n')) after = after.slice(1);
  if (before === '') after = after.replace(/^\n+/, '');
  else if (before.endsWith('\n\n') || (before.endsWith('\n') && after === '')) before = before.slice(0, -1);
  const next = before + after;
  return crlf ? next.replace(/\n/g, '\r\n') : next;
}

/** Parses a JSON object file (null = missing or blank). Throws a readable error for invalid JSON / non-objects. */
async function readJsonObject(file: string): Promise<Settings | null> {
  const raw = await readIfExists(file);
  if (raw === null || raw.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Cannot parse existing ${file}: ${(err as Error).message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} must contain a JSON object`);
  }
  return parsed as Settings;
}

/** Deletes settings.local.json and then `.claude/` when that left it empty. */
async function deleteSettingsFile(settingsPath: string): Promise<void> {
  await rm(settingsPath, { force: true });
  await rmdir(path.dirname(settingsPath)).catch(() => undefined); // not empty / gone: keep
}

const jsonText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isEmptyObject = (v: Settings) => Object.keys(v).length === 0;

/** Non-default MCP URL (passed to the hooks as --awm-url), else undefined. */
const hookUrl = (url: string) => (url === DEFAULT_MCP_URL ? undefined : url);

/**
 * Hints for installed hooks / statusline: hooks disabled in the settings (`hooks` only), settings.local.json not
 * git-ignored (the entries hold machine-specific paths).
 */
async function hookWarnings(targetDir: string, settings: Settings, what: { hooks: boolean }): Promise<string[]> {
  const warnings: string[] = [];
  if (what.hooks && settings.disableAllHooks === true) {
    warnings.push(`${SETTINGS_FILE} has "disableAllHooks": true, so Claude Code will not run the AWM hooks.`);
  }
  const gitignore = await readIfExists(path.join(targetDir, '.gitignore'));
  if (gitignore !== null && !gitignore.includes('settings.local.json')) {
    warnings.push(
      `.gitignore does not mention settings.local.json; the AWM entries hold machine-specific paths (add .claude/settings.local.json).`,
    );
  }
  return warnings;
}

interface HooksPlan {
  next: Settings | null;
  action: HooksAction;
  scripts: string[];
  warnings: string[];
}

/** Computes the new settings.local.json content for `opts.hooks` (throws before anything is written). */
function planHooks(current: Settings | null, opts: InitOptions, url: string): HooksPlan {
  const base = current ?? {};
  const installed = installedAwmScripts(base);
  if (opts.hooks === 'none') {
    if (installed.length === 0) return { next: current, action: 'skipped', scripts: [], warnings: [] };
    return { next: removeAwmHooks(base), action: 'removed', scripts: [], warnings: [] };
  }
  let pluginDir: string;
  if (opts.hooks === undefined) {
    if (installed.length === 0) return { next: current, action: 'skipped', scripts: [], warnings: [] };
    try {
      pluginDir = resolvePluginDir(opts.pluginDir);
    } catch (err) {
      const why = (err as Error).message;
      return { next: current, action: 'skipped', scripts: installed, warnings: [`AWM hooks left unchanged: ${why}`] };
    }
  } else {
    pluginDir = resolvePluginDir(opts.pluginDir);
  }
  const template = loadHookTemplate(pluginDir);
  const selected =
    opts.hooks === undefined ? template.filter((t) => installed.includes(t.script)) : selectHooks(template, opts.hooks);
  const next = upsertAwmHooks(base, hookEntries(pluginDir, selected, { url: hookUrl(url) }));
  const scripts = [...new Set(selected.map((t) => t.script))];
  const action: HooksAction = current === null ? 'created' : sameJson(current, next) ? 'unchanged' : 'updated';
  return { next, action, scripts, warnings: [] };
}

interface StatusLinePlan {
  next: Settings | null;
  action: StatusLineAction;
  warnings: string[];
}

export const CUSTOM_STATUSLINE_WARNING =
  'statusLine already set to a custom command; left unchanged (call awm-status.mjs from your own statusline script, see the plugin README)';

/**
 * Applies `opts.statusline` to `base` (the settings after the hooks plan; null = no file and nothing to write).
 * Throws before anything is written (missing plugin dir / script for an explicit `on`).
 */
function planStatusLine(base: Settings | null, opts: InitOptions, url: string): StatusLinePlan {
  const settings = base ?? {};
  const kind = inspectStatusLine(settings);
  if (opts.statusline === 'none') {
    if (kind !== 'awm') return { next: base, action: 'skipped', warnings: [] };
    return { next: removeAwmStatusLine(settings), action: 'removed', warnings: [] };
  }
  let pluginDir: string;
  if (opts.statusline === undefined) {
    if (kind !== 'awm') return { next: base, action: 'skipped', warnings: [] };
    try {
      pluginDir = resolvePluginDir(opts.pluginDir);
      assertStatusLineScript(pluginDir);
    } catch (err) {
      return { next: base, action: 'skipped', warnings: [`AWM statusline left unchanged: ${(err as Error).message}`] };
    }
  } else {
    pluginDir = resolvePluginDir(opts.pluginDir);
    assertStatusLineScript(pluginDir);
  }
  const { next, action } = upsertAwmStatusLine(settings, buildStatusLineCommand(pluginDir, { url: hookUrl(url) }));
  if (action === 'custom') return { next: base, action, warnings: [CUSTOM_STATUSLINE_WARNING] };
  return { next, action, warnings: [] };
}

/** State of the AWM statusLine in `settings` compared with what `awm init` would write now. */
function checkStatusLine(
  settings: Settings | null,
  opts: { pluginDir?: string; url?: string },
): CheckResult['statusline'] {
  const kind = inspectStatusLine(settings ?? {});
  if (kind === 'none') return { state: 'none', message: 'no AWM statusline (awm init --statusline adds it)' };
  if (kind === 'custom')
    return { state: 'custom', message: 'statusLine is a custom command (awm init leaves it alone)' };
  let command: string;
  try {
    const pluginDir = resolvePluginDir(opts.pluginDir);
    assertStatusLineScript(pluginDir);
    command = buildStatusLineCommand(pluginDir, { url: hookUrl(opts.url ?? DEFAULT_MCP_URL) });
  } catch (err) {
    return { state: 'unknown', message: `AWM statusline installed; cannot verify: ${(err as Error).message}` };
  }
  return upsertAwmStatusLine(settings ?? {}, command).action === 'unchanged'
    ? { state: 'current', message: 'AWM statusline current' }
    : { state: 'outdated', message: 'AWM statusline outdated (run awm init to refresh)' };
}

/** State of the AWM hooks in `settings` compared with what `awm init` would write now. */
function checkHooks(settings: Settings | null, opts: { pluginDir?: string; url?: string }): CheckResult['hooks'] {
  const installed = installedAwmScripts(settings ?? {});
  if (installed.length === 0)
    return { state: 'none', scripts: [], message: 'no AWM hooks (awm init --hooks adds them)' };
  const list = installed.join(', ');
  let pluginDir: string;
  try {
    pluginDir = resolvePluginDir(opts.pluginDir);
  } catch (err) {
    return {
      state: 'unknown',
      scripts: installed,
      message: `AWM hooks ${list}; cannot verify: ${(err as Error).message}`,
    };
  }
  const template = loadHookTemplate(pluginDir).filter((t) => installed.includes(t.script));
  const expected = upsertAwmHooks(
    settings ?? {},
    hookEntries(pluginDir, template, { url: hookUrl(opts.url ?? DEFAULT_MCP_URL) }),
  );
  return sameJson(settings, expected)
    ? { state: 'current', scripts: installed, message: `AWM hooks current (${list})` }
    : { state: 'outdated', scripts: installed, message: `AWM hooks outdated (${list}; run awm init to refresh)` };
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Classifies the Authorization header of `mcpServers.awm` (`env` = only a `${VAR}` / `${VAR:-...}` reference). */
export function inspectTokenHeader(
  config: Settings | null,
  env: Record<string, string | undefined> = process.env,
): TokenHeaderInspection {
  const awm = isObject(config?.mcpServers) ? config.mcpServers.awm : undefined;
  if (!isObject(awm)) return { state: 'no-server', message: 'no mcpServers.awm (run awm init)' };
  const headers = isObject(awm.headers) ? awm.headers : {};
  const key = Object.keys(headers).find((k) => k.toLowerCase() === 'authorization');
  const value = key === undefined ? undefined : headers[key];
  if (value === undefined) {
    return {
      state: 'none',
      message: 'mcpServers.awm sends no token (fine for a loopback server; awm init --token-env adds one)',
    };
  }
  const ref = typeof value === 'string' ? value.match(/^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}$/) : null;
  if (ref) {
    const variable = ref[1]!;
    const set = env[variable] ? 'set' : 'not set';
    return {
      state: 'env',
      variable,
      message: `mcpServers.awm sends the token from \${${variable}} (${set} in this shell)`,
    };
  }
  if (typeof value === 'string' && /^Bearer \S+$/.test(value) && !value.includes('${')) {
    return {
      state: 'literal',
      message: 'mcpServers.awm sends a literal token (keep .mcp.json out of git; --token-env avoids it)',
    };
  }
  return { state: 'other', message: 'mcpServers.awm has a custom Authorization header (left as is)' };
}

/** New `headers` of mcpServers.awm for a token option (undefined = no headers). Throws InitRefusedError for bad input. */
function planTokenHeaders(
  existing: Record<string, unknown> | undefined,
  opt: TokenHeaderOption | undefined,
  home: string,
): { headers: Record<string, unknown> | undefined; warnings: string[] } {
  if (opt === undefined) return { headers: existing, warnings: [] };
  const rest = Object.fromEntries(Object.entries(existing ?? {}).filter(([k]) => k.toLowerCase() !== 'authorization'));
  const withAuth = (value: string) => ({ ...rest, Authorization: value });
  if (opt.mode === 'none') return { headers: Object.keys(rest).length ? rest : undefined, warnings: [] };
  if (opt.mode === 'env') {
    const variable = opt.variable ?? DEFAULT_TOKEN_ENV;
    if (!ENV_NAME_RE.test(variable))
      throw new InitRefusedError(`--token-env: not an environment variable name: ${variable}`);
    return { headers: withAuth(`Bearer \${${variable}}`), warnings: [] };
  }
  let token = opt.token?.trim();
  let where = '--token';
  if (!token) {
    const file = tokenFilePath(home);
    token = readTokenFile(file) ?? undefined;
    where = file;
    if (!token) {
      throw new InitRefusedError(
        `--token: no value given and no token file at ${file} (run awm serve with a non-loopback --host once, or pass the token)`,
      );
    }
  }
  try {
    validateToken(token, where);
  } catch (err) {
    throw new InitRefusedError((err as Error).message);
  }
  return {
    headers: withAuth(`Bearer ${token}`),
    warnings: [
      '.mcp.json now holds the token in plain text: do not commit it (awm init --token-env keeps it in an env variable instead).',
    ],
  };
}

/** `awm init --check`: reports the CLAUDE.md block state and the AWM hooks without writing anything. */
export async function runCheck(opts: {
  targetDir: string;
  pluginDir?: string;
  url?: string;
  env?: Record<string, string | undefined>;
}): Promise<CheckResult> {
  const targetDir = path.resolve(opts.targetDir);
  const claudeMdPath = path.join(targetDir, 'CLAUDE.md');
  const settingsPath = path.join(targetDir, SETTINGS_FILE);
  const info = inspectBlock(await readIfExists(claudeMdPath));
  let hooks: CheckResult['hooks'];
  try {
    hooks = checkHooks(await readJsonObject(settingsPath), opts);
  } catch (err) {
    hooks = { state: 'unknown', scripts: [], message: (err as Error).message };
  }
  let statusline: CheckResult['statusline'];
  try {
    statusline = checkStatusLine(await readJsonObject(settingsPath), opts);
  } catch (err) {
    statusline = { state: 'unknown', message: (err as Error).message };
  }
  const blockExit = CHECK_EXIT[info.state];
  const exitCode = blockExit === 0 && hooks.state === 'outdated' ? 1 : blockExit;
  const mcpJsonPath = path.join(targetDir, '.mcp.json');
  let tokenHeader: TokenHeaderInspection;
  try {
    tokenHeader = inspectTokenHeader(await readJsonObject(mcpJsonPath), opts.env);
  } catch (err) {
    tokenHeader = { state: 'other', message: (err as Error).message };
  }
  const repoSettingsPath = path.join(targetDir, REPO_SETTINGS_FILE);
  const repoSettings = { path: repoSettingsPath, ...inspectRepoSettings(await readRepoSettingsRaw(repoSettingsPath)) };
  return {
    claudeMdPath,
    state: info.state,
    ...(info.version === undefined ? {} : { version: info.version }),
    exitCode,
    message: checkMessage(info),
    settingsPath,
    hooks,
    statusline,
    mcpJsonPath,
    tokenHeader,
    repoSettings,
  };
}

export async function runInit(opts: InitOptions): Promise<InitResult> {
  const targetDir = path.resolve(opts.targetDir);
  const url = opts.url ?? DEFAULT_MCP_URL;

  // Read and compute everything first, so a refusal or a parse error leaves every file untouched.
  const claudeMdPath = path.join(targetDir, 'CLAUDE.md');
  const existing = await readIfExists(claudeMdPath);
  const previous = inspectBlock(existing);
  const next = upsertBlock(existing, { force: opts.force });

  const mcpJsonPath = path.join(targetDir, '.mcp.json');
  const config = (await readJsonObject(mcpJsonPath)) ?? {};

  const servers = isObject(config.mcpServers) ? config.mcpServers : {};
  const previousAwm = isObject(servers.awm) ? servers.awm : undefined;
  const token = planTokenHeaders(
    isObject(previousAwm?.headers) ? previousAwm.headers : undefined,
    opts.token,
    opts.awmHome ?? awmHome(),
  );

  const settingsPath = path.join(targetDir, SETTINGS_FILE);
  const settings = await readJsonObject(settingsPath);
  const hooks = planHooks(settings, opts, url);
  const statusline = planStatusLine(hooks.next, opts, url);

  const projectSettingsPath = path.join(targetDir, PROJECT_SETTINGS_FILE);
  // A settings.json awm cannot merge into is left alone with a warning (it is the user's shared file).
  let permissions: ReturnType<typeof upsertAwmPermissions> | null = null;
  let permissionsWarning: string | null = null;
  if (opts.permissions !== false) {
    try {
      permissions = upsertAwmPermissions(await readJsonObject(projectSettingsPath), projectSettingsPath);
    } catch (err) {
      permissionsWarning = `${(err as Error).message}; the AWM permissions were not added (fix the file and re-run awm init).`;
    }
  }

  await mkdir(targetDir, { recursive: true });

  // (a) .mcp.json — merge, preserving other servers and (without a token option) the existing headers.
  servers.awm = { type: 'http', url, ...(token.headers ? { headers: token.headers } : {}) };
  config.mcpServers = servers;
  await writeFile(mcpJsonPath, jsonText(config), 'utf8');

  // (b) CLAUDE.md — upsert the marked block.
  let claudeMdAction: InitResult['claudeMdAction'];
  if (existing === null) claudeMdAction = 'created';
  else if (next === existing) claudeMdAction = 'unchanged';
  else claudeMdAction = previous.state === 'missing' ? 'appended' : 'updated';
  if (next !== existing) await writeFile(claudeMdPath, next, 'utf8');

  // (c) .claude/settings.local.json — AWM hook entries and statusLine, written once (only when something changes).
  const warnings = [
    ...token.warnings,
    ...hooks.warnings,
    ...statusline.warnings,
    ...(permissionsWarning ? [permissionsWarning] : []),
  ];
  const finalSettings = statusline.next;
  if (finalSettings !== null && !sameJson(settings, finalSettings)) {
    if (settings !== null && isEmptyObject(finalSettings)) {
      await deleteSettingsFile(settingsPath);
    } else {
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, jsonText(finalSettings), 'utf8');
    }
  }
  const hooksInstalled = hooks.scripts.length > 0 && hooks.action !== 'skipped';
  const statuslineInstalled =
    statusline.action === 'created' || statusline.action === 'updated' || statusline.action === 'unchanged';
  if (finalSettings !== null && (hooksInstalled || statuslineInstalled)) {
    warnings.push(...(await hookWarnings(targetDir, finalSettings, { hooks: hooksInstalled })));
  }

  // (d) .claude/awm.json — plugin defaults, only when absent (an existing file is never read or changed).
  const repoSettingsPath = path.join(targetDir, REPO_SETTINGS_FILE);
  let repoSettingsAction: InitResult['repoSettingsAction'] = 'skipped';
  if (opts.repoSettings !== false) {
    if (existsSync(repoSettingsPath)) {
      repoSettingsAction = 'kept';
    } else {
      await mkdir(path.dirname(repoSettingsPath), { recursive: true });
      await writeFile(repoSettingsPath, defaultRepoSettingsText(), 'utf8');
      repoSettingsAction = 'created';
    }
  }

  // (e) .claude/settings.json — AWM tools in permissions.allow (shared file; only when a rule is missing).
  if (permissions && permissions.action !== 'unchanged') {
    await mkdir(path.dirname(projectSettingsPath), { recursive: true });
    await writeFile(projectSettingsPath, jsonText(permissions.next), 'utf8');
  }

  return {
    mcpJsonPath,
    claudeMdPath,
    claudeMdAction,
    previous,
    settingsPath,
    hooksAction: hooks.action,
    hookScripts: hooks.scripts,
    statuslineAction: statusline.action,
    tokenHeader: inspectTokenHeader(config),
    repoSettingsPath,
    repoSettingsAction,
    projectSettingsPath,
    permissionsAction: permissions?.action ?? 'skipped',
    warnings,
  };
}

/**
 * `awm init --remove`: undoes what `awm init` wrote — `mcpServers.awm` in .mcp.json, the CLAUDE.md block and the
 * AWM hooks and statusLine in .claude/settings.local.json. A file left empty (`{}` / blank) is deleted; foreign content stays.
 * Reads everything first, so a corrupt block or invalid JSON leaves every file untouched.
 */
export async function runRemove(opts: { targetDir: string }): Promise<RemoveResult> {
  const targetDir = path.resolve(opts.targetDir);
  const mcpJsonPath = path.join(targetDir, '.mcp.json');
  const claudeMdPath = path.join(targetDir, 'CLAUDE.md');
  const settingsPath = path.join(targetDir, SETTINGS_FILE);

  const md = await readIfExists(claudeMdPath);
  const nextMd = removeBlock(md);
  const config = await readJsonObject(mcpJsonPath);
  const settings = await readJsonObject(settingsPath);
  const repoSettingsRaw = await readRepoSettingsRaw(path.join(targetDir, REPO_SETTINGS_FILE));
  const projectSettingsPath = path.join(targetDir, PROJECT_SETTINGS_FILE);
  // An unreadable settings.json is not ours to repair: leave it (and the rest of --remove) going.
  const projectSettingsJson = await readJsonObject(projectSettingsPath).catch(() => null);

  // .mcp.json
  let mcpJson: RemoveAction = 'absent';
  const servers = config?.mcpServers;
  if (config && servers && typeof servers === 'object' && !Array.isArray(servers) && 'awm' in servers) {
    const next = structuredClone(config);
    const nextServers = next.mcpServers as Record<string, unknown>;
    delete nextServers.awm;
    if (Object.keys(nextServers).length === 0) delete next.mcpServers;
    if (isEmptyObject(next)) {
      await rm(mcpJsonPath, { force: true });
      mcpJson = 'deleted';
    } else {
      await writeFile(mcpJsonPath, jsonText(next), 'utf8');
      mcpJson = 'removed';
    }
  }

  // CLAUDE.md
  let claudeMd: RemoveAction = 'absent';
  if (md !== null && nextMd !== null && nextMd !== md) {
    if (nextMd.trim() === '') {
      await rm(claudeMdPath, { force: true });
      claudeMd = 'deleted';
    } else {
      await writeFile(claudeMdPath, nextMd, 'utf8');
      claudeMd = 'removed';
    }
  }

  // .claude/awm.json — only an unmodified default is ours to delete; before settings.local.json's `.claude/` rmdir.
  const repoSettingsPath = path.join(targetDir, REPO_SETTINGS_FILE);
  let repoSettings: RemoveResult['repoSettings'] = 'absent';
  if (repoSettingsRaw !== null) {
    if (isDefaultRepoSettings(repoSettingsRaw)) {
      await rm(repoSettingsPath, { force: true });
      repoSettings = 'deleted';
    } else {
      repoSettings = 'kept';
    }
  }

  // .claude/settings.local.json
  let settingsAction: RemoveAction = 'absent';
  if (settings && (installedAwmScripts(settings).length > 0 || inspectStatusLine(settings) === 'awm')) {
    const next = removeAwmStatusLine(removeAwmHooks(settings));
    if (isEmptyObject(next)) {
      await deleteSettingsFile(settingsPath);
      settingsAction = 'deleted';
    } else {
      await writeFile(settingsPath, jsonText(next), 'utf8');
      settingsAction = 'removed';
    }
  }

  // .claude/settings.json — only the AWM permission rules.
  let projectSettings: RemoveAction = 'absent';
  if (projectSettingsJson) {
    const { next, changed } = removeAwmPermissions(projectSettingsJson);
    if (changed && isEmptyObject(next)) {
      await rm(projectSettingsPath, { force: true });
      projectSettings = 'deleted';
    } else if (changed) {
      await writeFile(projectSettingsPath, jsonText(next), 'utf8');
      projectSettings = 'removed';
    }
  }

  if (repoSettings === 'deleted' || projectSettings === 'deleted') {
    await rmdir(path.dirname(repoSettingsPath)).catch(() => undefined); // not empty: keep
  }

  return {
    mcpJsonPath,
    claudeMdPath,
    settingsPath,
    mcpJson,
    claudeMd,
    settings: settingsAction,
    repoSettingsPath,
    repoSettings,
    projectSettingsPath,
    projectSettings,
  };
}
