// Per-repo AWM settings: `.claude/awm.json` in the working directory, validated against DEFAULT_SETTINGS.
// Opt-in and fail-open: a missing file means the defaults; an invalid value falls back to its default with a
// warning (debug log + one session-start line). Unknown keys are kept (other features read them raw).
import { INBOX_DIGEST_DEFAULT_MIN } from './agent-types.mjs';
import { debug, readRepoSettings, validProjectName } from './lib.mjs';

/** Hook switches under `hooks` (false turns that hook off for the repository; `wake` is off unless true). */
export const HOOK_SWITCHES = [
  'todoSync',
  'stopReminder',
  'commitReminder',
  'commitLinks',
  'notify',
  'subagents',
  'pauseGate',
  'keyLinks',
  'wake',
];

/** Defaults; `awm init` writes this exact object (keep the key order). `project` is not part of it. */
export const DEFAULT_SETTINGS = Object.freeze({
  autoClaim: false,
  staleReminderMin: 10,
  hooks: Object.freeze({ todoSync: true, stopReminder: true, commitReminder: true, commitLinks: true, notify: true }),
  defaults: Object.freeze({ template: null, milestone: null }),
});

/**
 * Defaults of every switch in HOOK_SWITCHES. `subagents`, `pauseGate`, `keyLinks` and `wake` are not in DEFAULT_SETTINGS: `awm init` keeps writing the
 * same file, so `awm init --remove` still recognises the default files written before the switch existed.
 */
export const HOOK_DEFAULTS = Object.freeze({
  ...DEFAULT_SETTINGS.hooks,
  subagents: true,
  pauseGate: true,
  keyLinks: true,
  // opt-in: the monitor mod resumes agents (hooks/monitor/lib/wake.ts reads the key itself, it has no Node)
  wake: false,
});

const GOT_MAX = 40;
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.hasOwn(o, k);

/** `(got <JSON value>)`, clipped. */
function got(v) {
  const s = JSON.stringify(v) ?? String(v);
  return `(got ${s.length > GOT_MAX ? `${s.slice(0, GOT_MAX - 1)}…` : s})`;
}

/** A trimmed string of 1..80 chars, else '' (for defaults.template / defaults.milestone). */
function validDefaultName(v) {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  return s.length >= 1 && s.length <= 80 ? s : '';
}

/**
 * Validates raw settings (readRepoSettings) into `{ settings, warnings }`: `settings` = the raw object with
 * `project` (string or null), `autoClaim`, `staleReminderMin`, `hooks` and `defaults` validated; an invalid value
 * falls back to its default and adds one warning, an absent key adds none. Unknown keys (top level, in `hooks`
 * and in `defaults`) are kept as they are.
 */
export function validateSettings(raw) {
  const src = isObject(raw) ? raw : {};
  const warnings = [];
  const warn = (key, rule, v) => warnings.push(`${key} must be ${rule} ${got(v)}`);

  let project = null;
  if (has(src, 'project') && src.project !== null) {
    project = validProjectName(src.project) || null;
    if (!project) warn('project', 'a string of 1..100 chars', src.project);
  }

  let autoClaim = DEFAULT_SETTINGS.autoClaim;
  if (has(src, 'autoClaim')) {
    if (typeof src.autoClaim === 'boolean') autoClaim = src.autoClaim;
    else warn('autoClaim', 'a boolean', src.autoClaim);
  }

  let staleReminderMin = DEFAULT_SETTINGS.staleReminderMin;
  if (has(src, 'staleReminderMin')) {
    const v = src.staleReminderMin;
    if (Number.isInteger(v) && v >= 0 && v <= 1440) staleReminderMin = v;
    else warn('staleReminderMin', 'an integer 0..1440', v);
  }

  // gateCommands: false stops awm-gate.mjs from running the project's build / test commands on this machine.
  if (has(src, 'gateCommands') && typeof src.gateCommands !== 'boolean')
    warn('gateCommands', 'a boolean', src.gateCommands);

  let rawHooks = {};
  if (has(src, 'hooks')) {
    if (isObject(src.hooks)) rawHooks = src.hooks;
    else warn('hooks', 'an object', src.hooks);
  }
  const switches = {};
  for (const name of HOOK_SWITCHES) {
    switches[name] = HOOK_DEFAULTS[name];
    if (!has(rawHooks, name)) continue;
    if (typeof rawHooks[name] === 'boolean') switches[name] = rawHooks[name];
    else warn(`hooks.${name}`, 'a boolean', rawHooks[name]);
  }

  let rawDefaults = {};
  if (has(src, 'defaults')) {
    if (isObject(src.defaults)) rawDefaults = src.defaults;
    else warn('defaults', 'an object', src.defaults);
  }
  const names = {};
  for (const key of ['template', 'milestone']) {
    names[key] = DEFAULT_SETTINGS.defaults[key];
    if (!has(rawDefaults, key) || rawDefaults[key] === null) continue;
    const v = validDefaultName(rawDefaults[key]);
    if (v) names[key] = v;
    else warn(`defaults.${key}`, 'a string of 1..80 chars or null', rawDefaults[key]);
  }

  return {
    settings: {
      ...src,
      project,
      autoClaim,
      staleReminderMin,
      hooks: { ...rawHooks, ...switches },
      defaults: { ...rawDefaults, ...names },
    },
    warnings,
  };
}

/**
 * Unread-message count above which the hooks suggest the awm:inbox-digest subagent instead of read_messages:
 * `inboxDigestMin` in .claude/awm.json (integer 0..10000, 0 = never), else the default 10. Not part of
 * DEFAULT_SETTINGS (awm init keeps writing the same file); an invalid value falls back to the default.
 */
export function inboxDigestMin(cwd) {
  const v = loadSettings(cwd).inboxDigestMin;
  return Number.isInteger(v) && v >= 0 && v <= 10000 ? v : INBOX_DIGEST_DEFAULT_MIN;
}

const cache = new Map();

function entry(cwd) {
  const key = String(cwd ?? '');
  let e = cache.get(key);
  if (!e) {
    e = validateSettings(readRepoSettings(cwd));
    for (const w of e.warnings) debug(`awm.json: ${w}`);
    cache.set(key, e);
  }
  return e;
}

/** The validated settings of the repository at `cwd`, cached per cwd for the process lifetime. */
export function loadSettings(cwd) {
  return entry(cwd).settings;
}

/** The validation warnings of loadSettings(cwd) ([] = none). */
export function settingsWarnings(cwd) {
  return entry(cwd).warnings;
}

/** Forgets the cached settings (tests). */
export function clearSettingsCache() {
  cache.clear();
}

/** False only when `.claude/awm.json` switches the hook `name` (one of HOOK_SWITCHES) off. */
export function hookEnabled(cwd, name) {
  return loadSettings(cwd).hooks[name] !== false;
}

/**
 * The task session-start auto-claims (autoClaim): among in_progress / todo tasks that are ready and unassigned,
 * assigned to `agentId` or orphaned, the first one assigned to `agentId`, else the first in the given order;
 * null when none.
 */
export function pickAutoClaimTask(tasks, agentId) {
  const eligible = (Array.isArray(tasks) ? tasks : []).filter(
    (t) =>
      t &&
      (t.status === 'in_progress' || t.status === 'todo') &&
      t.isReady !== false &&
      (!t.assignedAgentId || t.assignedAgentId === agentId || t.orphaned === true),
  );
  return (agentId && eligible.find((t) => t.assignedAgentId === agentId)) || eligible[0] || null;
}

/** The session-start line announcing an auto-claimed task. */
export function autoClaimLine(task) {
  return (
    `AWM auto-claimed task #${task.id} '${task.title}' for you (autoClaim in .claude/awm.json): read its handoff and ` +
    'notes with get_task, set its first open subtask in_progress and continue; release_task if the user wants other work.'
  );
}
