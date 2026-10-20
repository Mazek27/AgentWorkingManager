/**
 * `awm worker` options: CLI flags > `.claude/awm.json` key `worker` (same names, camelCase) > defaults
 * (`WORKER_DEFAULTS` and the constants in `types.ts`). Invalid values are usage errors (`CliError(..., 2)`).
 */
import path from 'node:path';
import { WORKER_DEFAULTS, WORKER_MAX_CONCURRENCY } from '@awm/shared';
import { CliError } from '../cli/client.js';
import {
  DEFAULT_BASE_BRANCH,
  DEFAULT_DISALLOWED_TOOLS,
  DEFAULT_MAX_TURNS,
  DEFAULT_SANDBOX_IMAGE,
  PERMISSION_MODES,
  type PermissionMode,
  PR_MODES,
  type PrMode,
  SANDBOX_MODES,
  type SandboxMode,
  type WorkerOptions,
} from './types.js';

/** Flags as commander hands them over (strings; booleans for the switches). */
export interface WorkerFlags {
  project?: string;
  label?: string;
  root?: string;
  base?: string;
  concurrency?: string | number;
  model?: string;
  permissionMode?: string;
  allowedTools?: string | string[];
  disallowedTools?: string | string[];
  maxTurns?: string | number;
  maxBudgetUsd?: string | number;
  maxAttempts?: string | number;
  stepTimeout?: string | number;
  runTimeout?: string | number;
  poll?: string | number;
  pr?: string;
  setup?: string;
  pluginDir?: string;
  claudeBin?: string;
  ghBin?: string;
  sandbox?: string;
  sandboxImage?: string;
  sandboxNetwork?: string;
  sandboxProxy?: string;
  dockerBin?: string;
  once?: boolean;
  dryRun?: boolean;
  setReviewGate?: boolean;
}

/** Keys read from `.claude/awm.json` `worker` (the switches `once` / `dryRun` / `setReviewGate` are flags only). */
const SETTING_KEYS = [
  'project',
  'label',
  'root',
  'base',
  'concurrency',
  'model',
  'permissionMode',
  'allowedTools',
  'disallowedTools',
  'maxTurns',
  'maxBudgetUsd',
  'maxAttempts',
  'stepTimeout',
  'runTimeout',
  'poll',
  'pr',
  'setup',
  'pluginDir',
  'claudeBin',
  'ghBin',
  'sandbox',
  'sandboxImage',
  'sandboxNetwork',
  'sandboxProxy',
  'dockerBin',
] as const;
type SettingKey = (typeof SETTING_KEYS)[number];

/** Where a value came from, for error messages. */
type Source = { value: unknown; from: string };

const flagName = (key: string): string => `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

function usage(message: string): never {
  throw new CliError(message, 2);
}

/** The `worker` object of the repo settings (anything else in the file is the plugin's business). */
export function workerSettings(repoSettings: unknown): Partial<Record<SettingKey, unknown>> {
  if (repoSettings === null || typeof repoSettings !== 'object' || Array.isArray(repoSettings)) return {};
  const worker = (repoSettings as Record<string, unknown>).worker;
  if (worker === undefined || worker === null) return {};
  if (typeof worker !== 'object' || Array.isArray(worker)) usage('.claude/awm.json: "worker" must be an object');
  const out: Partial<Record<SettingKey, unknown>> = {};
  for (const key of SETTING_KEYS) {
    const v = (worker as Record<string, unknown>)[key];
    if (v !== undefined && v !== null) out[key] = v;
  }
  return out;
}

/** Environment variable of the sandbox settings (lowest precedence before the default). */
const ENV_KEYS: Partial<Record<SettingKey, string>> = {
  sandbox: 'AWM_WORKER_SANDBOX',
  sandboxImage: 'AWM_WORKER_SANDBOX_IMAGE',
  sandboxNetwork: 'AWM_WORKER_SANDBOX_NETWORK',
  sandboxProxy: 'AWM_WORKER_SANDBOX_PROXY',
};

function pick(
  key: SettingKey,
  flags: WorkerFlags,
  settings: Partial<Record<SettingKey, unknown>>,
  env: Record<string, string | undefined> = {},
): Source | undefined {
  const flag = (flags as Record<string, unknown>)[key];
  if (flag !== undefined && flag !== null && flag !== '') return { value: flag, from: flagName(key) };
  if (settings[key] !== undefined) return { value: settings[key], from: `.claude/awm.json worker.${key}` };
  const envName = ENV_KEYS[key];
  const envValue = envName ? env[envName] : undefined;
  if (envName && envValue !== undefined && envValue.trim() !== '') return { value: envValue, from: envName };
  return undefined;
}

function str(src: Source | undefined): string | undefined {
  if (!src) return undefined;
  if (typeof src.value !== 'string') usage(`${src.from} must be a string`);
  const v = src.value.trim();
  return v === '' ? undefined : v;
}

function int(src: Source | undefined, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (!src) return fallback;
  const raw = src.value;
  const n =
    typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(n) || n < min || n > max) {
    usage(
      `${src.from} must be an integer ${max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `${min}..${max}`} (got ${JSON.stringify(raw)})`,
    );
  }
  return n;
}

function positiveNumber(src: Source | undefined): number | undefined {
  if (!src) return undefined;
  const raw = src.value;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) usage(`${src.from} must be a positive number (got ${JSON.stringify(raw)})`);
  return n;
}

function oneOf<T extends string>(src: Source | undefined, allowed: readonly T[], fallback: T): T {
  const v = str(src);
  if (v === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(v))
    usage(`${src!.from} must be one of ${allowed.join(', ')} (got "${v}")`);
  return v as T;
}

/** A comma list (flag) or a string array (settings); empty entries dropped, duplicates removed. */
function list(src: Source | undefined, fallback: readonly string[]): string[] {
  if (!src) return [...fallback];
  const raw = src.value;
  let items: string[];
  if (typeof raw === 'string') items = raw.split(',');
  else if (Array.isArray(raw) && raw.every((x) => typeof x === 'string'))
    items = raw.flatMap((x: string) => x.split(','));
  else usage(`${src.from} must be a comma list or an array of strings`);
  return [...new Set(items.map((x) => x.trim()).filter(Boolean))];
}

/**
 * Merges flags, the repo settings (the parsed `.claude/awm.json`, or null) and the defaults. `env.AWM_PROJECT` is
 * the last fallback for the project; `cwd` resolves a relative `--root` (default: `cwd` itself).
 */
export function parseWorkerOptions(
  flags: WorkerFlags,
  repoSettings: unknown,
  env: Record<string, string | undefined>,
  cwd: string,
): WorkerOptions {
  const settings = workerSettings(repoSettings);
  const p = (key: SettingKey) => pick(key, flags, settings, env);
  const topProject =
    repoSettings &&
    typeof repoSettings === 'object' &&
    typeof (repoSettings as Record<string, unknown>).project === 'string'
      ? ((repoSettings as Record<string, unknown>).project as string).trim() || undefined
      : undefined;
  const root = path.resolve(cwd, str(p('root')) ?? '.');
  const base = str(p('base')) ?? DEFAULT_BASE_BRANCH;
  if (base.startsWith('-') || /\s/.test(base)) usage(`${flagName('base')} is not a valid branch name: "${base}"`);
  const once = flags.once === true;
  return {
    project: str(p('project')) ?? topProject ?? (env.AWM_PROJECT?.trim() || undefined),
    label: str(p('label')) ?? WORKER_DEFAULTS.label,
    root,
    base,
    concurrency: int(p('concurrency'), 1, 1, WORKER_MAX_CONCURRENCY),
    model: str(p('model')),
    permissionMode: oneOf<PermissionMode>(p('permissionMode'), PERMISSION_MODES, WORKER_DEFAULTS.permissionMode),
    allowedTools: list(p('allowedTools'), []),
    disallowedTools: list(p('disallowedTools'), DEFAULT_DISALLOWED_TOOLS),
    maxTurns: int(p('maxTurns'), DEFAULT_MAX_TURNS, 1),
    maxBudgetUsd: positiveNumber(p('maxBudgetUsd')),
    maxAttempts: int(p('maxAttempts'), WORKER_DEFAULTS.maxAttempts, 1, 20),
    stepTimeoutMin: int(p('stepTimeout'), WORKER_DEFAULTS.stepTimeoutMin, 1),
    runTimeoutMin: int(p('runTimeout'), WORKER_DEFAULTS.runTimeoutMin, 1),
    pollSec: int(p('poll'), WORKER_DEFAULTS.pollSec, 1),
    pr: oneOf<PrMode>(p('pr'), PR_MODES, 'github'),
    setup: str(p('setup')),
    pluginDir: (() => {
      const dir = str(p('pluginDir'));
      return dir === undefined ? undefined : path.resolve(cwd, dir);
    })(),
    claudeBin: str(p('claudeBin')) ?? 'claude',
    ghBin: str(p('ghBin')) ?? 'gh',
    sandbox: oneOf<SandboxMode>(p('sandbox'), SANDBOX_MODES, 'none'),
    sandboxImage: str(p('sandboxImage')) ?? DEFAULT_SANDBOX_IMAGE,
    sandboxNetwork: str(p('sandboxNetwork')),
    sandboxProxy: str(p('sandboxProxy')),
    dockerBin: str(p('dockerBin')) ?? 'docker',
    once,
    dryRun: flags.dryRun === true,
    setReviewGate: flags.setReviewGate === true,
  };
}

/** The `config` the worker registers for display (Agents page): no paths or commands. */
export function displayConfig(opts: WorkerOptions): Record<string, unknown> {
  return {
    model: opts.model ?? null,
    permissionMode: opts.permissionMode,
    maxAttempts: opts.maxAttempts,
    maxTurns: opts.maxTurns,
    stepTimeoutMin: opts.stepTimeoutMin,
    runTimeoutMin: opts.runTimeoutMin,
    pollSec: opts.pollSec,
    pr: opts.pr,
    base: opts.base,
    concurrency: opts.concurrency,
    sandbox: opts.sandbox,
  };
}
