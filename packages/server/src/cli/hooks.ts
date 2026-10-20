// `awm init --hooks`: project-local Claude Code hook entries that run the AWM plugin's hook scripts from the
// AWM checkout. plugin/hooks/hooks.json is the single template; entries written here are recognised by the
// `--awm-source=init` marker at the end of their command (no extra JSON keys, so Claude Code's settings
// validation is unaffected). All settings transforms are pure.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Hook sets of `awm init --hooks` (`none` = remove AWM hooks, handled by the caller). */
export const HOOK_SET_NAMES = ['stop', 'pretool', 'all'] as const;
export type HookSet = (typeof HOOK_SET_NAMES)[number];

/** Scripts per set; `all` = every entry of hooks.json. */
export const HOOK_SETS: Record<Exclude<HookSet, 'all'>, readonly string[]> = {
  stop: ['capture-state.mjs', 'stop-reminder.mjs'],
  pretool: ['capture-state.mjs', 'pretool-reminder.mjs', 'push-gate.mjs', 'posttool-links.mjs', 'test-result.mjs'],
};

/**
 * Value of `--hooks [sets]`: `true` (bare flag) = `['stop']`; otherwise a comma list of stop / pretool / all,
 * or `none` alone. Throws a usage error naming the valid sets.
 */
export function parseHookSets(value: string | true): HookSet[] | 'none' {
  if (value === true) return ['stop'];
  const raw = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const parts = raw.map((s) => s.toLowerCase());
  if (parts.length === 1 && parts[0] === 'none') return 'none';
  const bad = raw.filter((_, i) => !(HOOK_SET_NAMES as readonly string[]).includes(parts[i]!));
  if (parts.length === 0 || bad.length > 0) {
    throw new Error(
      `Unknown hook set "${bad.length > 0 ? bad.join(',') : value}": use stop, pretool, all (comma-separated) or none. ` +
        'Put the target directory before --hooks (awm init <dir> --hooks).',
    );
  }
  return [...new Set(parts)] as HookSet[];
}

/** Marker appended to every command `awm init` writes; how its entries are found again. */
export const AWM_HOOK_MARKER = '--awm-source=init';

/** One handler of plugin/hooks/hooks.json. */
export interface HookTemplate {
  event: string;
  matcher?: string;
  script: string;
  timeout?: number;
}

/** A hook entry to write: one matcher group with one command handler. */
export interface HookEntry {
  event: string;
  matcher?: string;
  command: string;
  timeout?: number;
}

export type Settings = Record<string, unknown>;

const TEMPLATE_COMMAND_RE = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/scripts\/([\w-]+\.mjs)"$/;
const INSTALLED_SCRIPT_RE = /\/hooks\/scripts\/([\w-]+\.mjs)"/;
const MARKER_RE = /(?:^|\s)--awm-source=init(?:\s|$)/;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const toPosix = (p: string) => p.replace(/\\/g, '/');

function isPluginDir(dir: string): boolean {
  return existsSync(path.join(dir, 'hooks', 'hooks.json'));
}

/**
 * The AWM plugin directory (`<awm>/plugin`): `override` (--plugin-dir) > env AWM_PLUGIN_DIR > the nearest
 * ancestor of this module containing `plugin/.claude-plugin/plugin.json` (the AWM checkout).
 */
export function resolvePluginDir(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = override ?? env.AWM_PLUGIN_DIR;
  if (explicit) {
    const dir = path.resolve(explicit);
    if (!isPluginDir(dir)) throw new Error(`Not an AWM plugin directory (no hooks/hooks.json): ${dir}`);
    return dir;
  }
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = path.join(dir, 'plugin');
    if (existsSync(path.join(candidate, '.claude-plugin', 'plugin.json')) && isPluginDir(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('Hooks need the AWM checkout: plugin/ not found (use --plugin-dir)');
}

/**
 * Parses `<pluginDir>/hooks/hooks.json` into one HookTemplate per handler (template order). Every command must
 * have the form `node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/<name>.mjs"`, so it can be rewritten for a project.
 */
export function loadHookTemplate(pluginDir: string): HookTemplate[] {
  const file = path.join(pluginDir, 'hooks', 'hooks.json');
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Cannot read ${file}: ${(err as Error).message}`);
  }
  if (!isObject(json) || !isObject(json.hooks)) throw new Error(`${file}: missing "hooks" object`);
  const out: HookTemplate[] = [];
  for (const [event, groups] of Object.entries(json.hooks)) {
    if (!Array.isArray(groups)) throw new Error(`${file}: hooks.${event} must be an array`);
    for (const group of groups) {
      if (!isObject(group) || !Array.isArray(group.hooks))
        throw new Error(`${file}: hooks.${event} has a group without "hooks"`);
      const matcher = typeof group.matcher === 'string' ? group.matcher : undefined;
      for (const h of group.hooks) {
        const command = isObject(h) && h.type === 'command' && typeof h.command === 'string' ? h.command : '';
        const m = TEMPLATE_COMMAND_RE.exec(command);
        if (!m) {
          throw new Error(
            `${file}: hooks.${event} command not in the template form node "\${CLAUDE_PLUGIN_ROOT}/hooks/scripts/<name>.mjs": ${command || JSON.stringify(h)}`,
          );
        }
        const timeout = isObject(h) && typeof h.timeout === 'number' ? h.timeout : undefined;
        out.push({
          event,
          ...(matcher === undefined ? {} : { matcher }),
          script: m[1]!,
          ...(timeout === undefined ? {} : { timeout }),
        });
      }
    }
  }
  return out;
}

/** Template entries of the given sets (union, template order). */
export function selectHooks(template: HookTemplate[], sets: readonly HookSet[]): HookTemplate[] {
  if (sets.includes('all')) return [...template];
  const scripts = new Set(sets.flatMap((s) => (s === 'all' ? [] : HOOK_SETS[s])));
  return template.filter((t) => scripts.has(t.script));
}

/** REST origin for `--awm-url`: the MCP URL without a trailing slash or /mcp. */
export function hooksOrigin(mcpUrl: string): string {
  return mcpUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/mcp$/, '');
}

/**
 * `node "<pluginDir>/hooks/scripts/<script>" --awm-source=init[ --awm-url=<origin>]` (forward slashes, path
 * double-quoted; `--awm-url` only when `url` is given, quoted when it has shell-special characters).
 */
export function buildHookCommand(pluginDir: string, script: string, opts: { url?: string } = {}): string {
  return `node "${toPosix(path.resolve(pluginDir))}/hooks/scripts/${script}" ${AWM_HOOK_MARKER}${awmUrlArg(opts.url)}`;
}

/** ` --awm-url=<origin>` (quoted when it has shell-special characters) for a non-default MCP URL, else ''. */
export function awmUrlArg(url?: string): string {
  if (!url) return '';
  const origin = hooksOrigin(url);
  return /^[\w:/.\-[\]%@~+]+$/.test(origin) ? ` --awm-url=${origin}` : ` "--awm-url=${origin.replace(/"/g, '%22')}"`;
}

/** Entries to write for `template` (`url` = a non-default MCP URL, else undefined). */
export function hookEntries(pluginDir: string, template: HookTemplate[], opts: { url?: string } = {}): HookEntry[] {
  return template.map((t) => ({
    event: t.event,
    ...(t.matcher === undefined ? {} : { matcher: t.matcher }),
    command: buildHookCommand(pluginDir, t.script, opts),
    ...(t.timeout === undefined ? {} : { timeout: t.timeout }),
  }));
}

function isAwmHandler(h: unknown): boolean {
  return isObject(h) && typeof h.command === 'string' && MARKER_RE.test(h.command);
}

/** Script names of the AWM (marker-carrying) handlers in `settings.hooks`, in order, unique. */
export function installedAwmScripts(settings: Settings): string[] {
  const out: string[] = [];
  if (!isObject(settings.hooks)) return out;
  for (const groups of Object.values(settings.hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!isObject(g) || !Array.isArray(g.hooks)) continue;
      for (const h of g.hooks) {
        if (!isAwmHandler(h)) continue;
        const m = INSTALLED_SCRIPT_RE.exec(toPosix((h as { command: string }).command));
        if (m && !out.includes(m[1]!)) out.push(m[1]!);
      }
    }
  }
  return out;
}

/**
 * Removes AWM handlers; returns the copy and the event names whose array this emptied. Groups emptied by the
 * removal are dropped; groups without AWM handlers are kept as they are.
 */
function stripAwm(settings: Settings): { next: Settings; emptied: string[] } {
  const next = structuredClone(settings);
  const emptied: string[] = [];
  if (!isObject(next.hooks)) return { next, emptied };
  const hooks = next.hooks;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept: unknown[] = [];
    for (const g of groups) {
      if (isObject(g) && Array.isArray(g.hooks) && g.hooks.some(isAwmHandler)) {
        const rest = g.hooks.filter((h) => !isAwmHandler(h));
        if (rest.length > 0) kept.push({ ...g, hooks: rest });
      } else {
        kept.push(g);
      }
    }
    hooks[event] = kept;
    if (kept.length === 0 && groups.length > 0) emptied.push(event);
  }
  return { next, emptied };
}

function pruneEmptied(settings: Settings, emptied: string[], hadHooks: boolean): Settings {
  if (!isObject(settings.hooks)) return settings;
  const hooks = settings.hooks;
  for (const event of emptied) {
    if (Array.isArray(hooks[event]) && (hooks[event] as unknown[]).length === 0) delete hooks[event];
  }
  if (hadHooks && Object.keys(hooks).length === 0) delete settings.hooks;
  return settings;
}

/**
 * Drops AWM handlers, then the groups and event arrays emptied by that, then an emptied `hooks` object.
 * Everything else (foreign hooks, permissions, env, unknown keys) is kept. Pure.
 */
export function removeAwmHooks(settings: Settings): Settings {
  const { next, emptied } = stripAwm(settings);
  return pruneEmptied(next, emptied, emptied.length > 0);
}

/**
 * `removeAwmHooks`, then one matcher group per entry appended to its event (never merged into user groups).
 * Pure and idempotent: applying it to its own output with the same entries yields the same JSON.
 */
export function upsertAwmHooks(settings: Settings, entries: HookEntry[]): Settings {
  if (settings.hooks !== undefined && !isObject(settings.hooks))
    throw new Error('"hooks" in the settings file must be an object');
  const { next, emptied } = stripAwm(settings);
  if (entries.length > 0) {
    if (!isObject(next.hooks)) next.hooks = {};
    const hooks = next.hooks as Record<string, unknown>;
    for (const e of entries) {
      const groups = Array.isArray(hooks[e.event]) ? (hooks[e.event] as unknown[]) : (hooks[e.event] = []);
      groups.push({
        ...(e.matcher === undefined ? {} : { matcher: e.matcher }),
        hooks: [{ type: 'command', command: e.command, ...(e.timeout === undefined ? {} : { timeout: e.timeout }) }],
      });
    }
  }
  return pruneEmptied(next, emptied, emptied.length > 0);
}
