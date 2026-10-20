/**
 * `awm init --git-hook`: a git `post-commit` hook that runs `awm task link-commit`, so commits made outside
 * Claude Code get linked to their task. Pure helpers (marker parsing, hook block merge / remove) plus the file
 * install / remove. The hook never fails or slows a commit: output is discarded and the exit status is 0.
 */
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findTaskKeys } from '@awm/shared';

export const HOOK_START = '# >>> awm post-commit >>>';
export const HOOK_END = '# <<< awm post-commit <<<';
const SHEBANG = '#!/bin/sh';

/**
 * Task references of a commit: every `[awm:<taskId>]` and `[KEY-12]` marker of the message (deduplicated, in order
 * of appearance; keys upper-cased), else the first task key found in the branch name. Malformed markers are ignored.
 */
export function parseCommitRefs(message: string, branch = ''): string[] {
  const refs: string[] = [];
  const re = /\[awm:([A-Za-z0-9_-]{4,32})\]|\[([A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]{0,8})\]/g;
  for (const m of String(message ?? '').matchAll(re)) {
    const ref = m[1] ?? m[2]!.toUpperCase();
    if (!refs.includes(ref)) refs.push(ref);
  }
  if (refs.length > 0) return refs;
  const key = findTaskKeys(String(branch ?? ''))[0];
  return key ? [key] : [];
}

/**
 * The block between the markers; `url` is the REST base URL baked in, overridable at run time with env `AWM_URL`,
 * then `AWM_MCP_URL` (the CLI strips `/mcp`).
 */
export function hookBlock(cliPath: string, url: string): string {
  const q = (s: string) => s.replace(/(["\\$`])/g, '\\$1');
  return [
    HOOK_START,
    '# Links this commit to its AWM task ([awm:<id>] / [KEY-12] in the message, or the key in the branch name).',
    `node "${q(cliPath)}" task link-commit --url "\${AWM_URL:-\${AWM_MCP_URL:-${q(url)}}}" >/dev/null 2>&1 || true`,
    HOOK_END,
  ].join('\n');
}

/** Inserts or replaces the AWM block in a hook file's text, keeping everything else. Idempotent. */
export function mergeHookBlock(existing: string | null, block: string): string {
  if (existing === null || existing.trim() === '') return `${SHEBANG}\n\n${block}\n`;
  const start = existing.indexOf(HOOK_START);
  const end = existing.indexOf(HOOK_END);
  if (start !== -1 && end > start) {
    return existing.slice(0, start) + block + existing.slice(end + HOOK_END.length);
  }
  return `${existing.replace(/\n*$/, '')}\n\n${block}\n`;
}

/** Removes the AWM block; `text` is null when only a shebang / blank lines would be left (delete the file). */
export function removeHookBlock(existing: string): { text: string | null; found: boolean } {
  const start = existing.indexOf(HOOK_START);
  const end = existing.indexOf(HOOK_END);
  if (start === -1 || end < start) return { text: existing, found: false };
  const rest = (
    existing.slice(0, start).replace(/\n*$/, '\n') + existing.slice(end + HOOK_END.length).replace(/^\n+/, '')
  ).replace(/^\n+/, '');
  const meaningful = rest.split('\n').some((l) => l.trim() !== '' && !l.startsWith('#!'));
  if (!meaningful) return { text: null, found: true };
  return { text: rest.replace(/\n*$/, '\n'), found: true };
}

/** `git rev-parse --git-path hooks` in `dir` as an absolute path (honours core.hooksPath and worktrees). */
export function gitHooksDir(dir: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', dir, 'rev-parse', '--git-path', 'hooks'],
      { timeout: 5000, windowsHide: true },
      (err, stdout) => {
        if (err) return reject(new Error(`Not a git repository: ${dir}`));
        resolve(path.resolve(dir, String(stdout).trim()));
      },
    );
  });
}

/** Built `cli.js` next to this module's directory (`dist/cli/git-hook.js` -> `dist/cli.js`). */
export function defaultCliPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.js');
}

/** MCP endpoint or REST URL -> REST base URL (no trailing `/` or `/mcp`). */
export function restBaseUrl(url: string): string {
  return url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/mcp$/, '');
}

export type GitHookAction = 'created' | 'updated' | 'unchanged' | 'removed' | 'deleted' | 'absent';

export interface GitHookResult {
  path: string;
  action: GitHookAction;
}

export async function installGitHook(opts: {
  targetDir: string;
  url: string;
  cliPath?: string;
}): Promise<GitHookResult> {
  const dir = await gitHooksDir(opts.targetDir);
  const file = path.join(dir, 'post-commit');
  const existed = existsSync(file);
  const before = existed ? readFileSync(file, 'utf8') : null;
  const after = mergeHookBlock(before, hookBlock(opts.cliPath ?? defaultCliPath(), restBaseUrl(opts.url)));
  if (after !== before) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, after);
  }
  chmodSync(file, 0o755);
  return { path: file, action: !existed ? 'created' : after === before ? 'unchanged' : 'updated' };
}

export async function removeGitHook(opts: { targetDir: string }): Promise<GitHookResult> {
  const file = path.join(await gitHooksDir(opts.targetDir), 'post-commit');
  if (!existsSync(file)) return { path: file, action: 'absent' };
  const { text, found } = removeHookBlock(readFileSync(file, 'utf8'));
  if (!found) return { path: file, action: 'absent' };
  if (text === null) {
    rmSync(file);
    return { path: file, action: 'deleted' };
  }
  writeFileSync(file, text);
  return { path: file, action: 'removed' };
}

export function gitHookLines(result: GitHookResult): string[] {
  switch (result.action) {
    case 'created':
    case 'updated':
      return [
        `Wrote (${result.action}) ${result.path} (AWM post-commit hook: links commits by [awm:<id>] / [KEY-12] / branch key)`,
      ];
    case 'unchanged':
      return [`Unchanged ${result.path} (AWM post-commit hook)`];
    case 'removed':
      return [`Removed the AWM block from ${result.path}`];
    case 'deleted':
      return [`Removed the AWM block from ${result.path}; file deleted (nothing else left)`];
    case 'absent':
      return [`${result.path}: no AWM post-commit hook (nothing to remove)`];
  }
}
