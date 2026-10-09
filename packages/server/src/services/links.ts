import { eq } from 'drizzle-orm';
import type { Links } from '@awm/shared';
import type { Db } from '../db/index.js';
import { projects } from '../db/schema.js';

// Pure helpers for linked files and commits (CONTRACT "Links").

const slashes = (p: string) => p.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
const stripTrailing = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p);
const isWindowsRoot = (p: string) => /^[A-Za-z]:/.test(p);

/**
 * True for an absolute path: POSIX `/x`, a Windows drive path `C:\x` / `C:/x` or a UNC path `\\host\share`.
 * A drive path without a separator (`C:Users...`, e.g. after lost backslashes) or a relative path is not.
 */
export function isAbsolutePath(p: string | null | undefined): boolean {
  if (!p) return false;
  const s = p.trim();
  return /^[A-Za-z]:[\\/]/.test(s) || /^[\\/]/.test(s);
}

/** `.claude/worktrees/<name>/` directly under rootPath: a Claude Code git worktree of the same repository. */
const WORKTREE = /^\.claude\/worktrees\/[^/]+\/(?=.)/;
const WORKTREE_CI = /^\.claude\/worktrees\/[^/]+\/(?=.)/i;

/**
 * Normalises a linked path: trim, `\` -> `/`, collapse `//`, strip leading `./` and a trailing `/`.
 * A path under `rootPath` becomes relative to it (case-insensitive for drive-letter roots); a path inside a
 * worktree at `<rootPath>/.claude/worktrees/<name>/` becomes relative to that worktree. Any other path
 * (absolute, or with no rootPath) is kept as-is. Returns '' for a path that normalises to nothing.
 */
export function normalizeFile(p: string, rootPath: string | null): string {
  let s = slashes(p);
  while (s.startsWith('./')) s = s.slice(2);
  if (s === '.') s = '';
  if (rootPath) {
    const root = stripTrailing(slashes(rootPath));
    const ci = isWindowsRoot(root);
    const head = s.slice(0, root.length + 1);
    const prefix = `${root}/`;
    if (root.length > 1 && (ci ? head.toLowerCase() === prefix.toLowerCase() : head === prefix)) {
      s = s.slice(prefix.length).replace(ci ? WORKTREE_CI : WORKTREE, '');
    }
  }
  return stripTrailing(s);
}

/** Lowercases a commit SHA. */
export function normalizeCommit(sha: string): string {
  return sha.trim().toLowerCase();
}

export interface Merge {
  next: string[];
  added: string[];
}

/** Appends normalised, not yet present paths (exact, case-sensitive match) in order. */
export function mergeFiles(existing: string[], incoming: string[], rootPath: string | null): Merge {
  const next = [...existing];
  const added: string[] = [];
  for (const raw of incoming) {
    const f = normalizeFile(raw, rootPath);
    if (!f || next.includes(f)) continue;
    next.push(f);
    added.push(f);
  }
  return { next, added };
}

/**
 * Appends lowercased SHAs with the prefix rule: an incoming SHA that is a prefix of a linked one is
 * skipped; a linked SHA that is a prefix of the incoming one is replaced in place by the longer one
 * (reported in `added`).
 */
export function mergeCommits(existing: string[], incoming: string[]): Merge {
  const next = [...existing];
  const added: string[] = [];
  for (const raw of incoming) {
    const c = normalizeCommit(raw);
    if (!c || next.some((e) => e.startsWith(c))) continue;
    const shorter = next.findIndex((e) => c.startsWith(e));
    if (shorter >= 0) {
      const old = next[shorter]!;
      next[shorter] = c;
      const i = added.indexOf(old);
      if (i >= 0) added.splice(i, 1);
    } else {
      next.push(c);
    }
    added.push(c);
  }
  return { next, added };
}

/** Normalises a pull request URL: trim, drop the query and the hash, strip trailing `/`. */
export function normalizePrUrl(u: string): string {
  return u.trim().replace(/#.*$/, '').replace(/\?.*$/, '').replace(/\/+$/, '');
}

/** Appends normalised, not yet present PR URLs (exact match after normalising) in order. */
export function mergePrs(existing: string[], incoming: string[]): Merge {
  const next = [...existing];
  const added: string[] = [];
  for (const raw of incoming) {
    const u = normalizePrUrl(raw);
    if (!u || next.includes(u)) continue;
    next.push(u);
    added.push(u);
  }
  return { next, added };
}

/** Normalised, de-duplicated lists (the value a replace writes). */
export function normalizeLinks(input: Partial<Links>, rootPath: string | null): Partial<Links> {
  return {
    ...(input.files !== undefined ? { files: mergeFiles([], input.files, rootPath).next } : {}),
    ...(input.commits !== undefined ? { commits: mergeCommits([], input.commits).next } : {}),
  };
}

const minus = (a: string[], b: string[]) => a.filter((x) => !b.includes(x));

/** Set difference both ways, for replace semantics. */
export function diffLinks(prev: Links, next: Links): { added: Links; removed: Links } {
  return {
    added: { files: minus(next.files, prev.files), commits: minus(next.commits, prev.commits) },
    removed: { files: minus(prev.files, next.files), commits: minus(prev.commits, next.commits) },
  };
}

export const isEmptyLinks = (l: Links) => l.files.length === 0 && l.commits.length === 0;

/** The project's rootPath (null when unset or unknown), used to relativise linked paths. */
export function rootPathOf(db: Db, projectId: string): string | null {
  return db.select({ rootPath: projects.rootPath }).from(projects).where(eq(projects.id, projectId)).get()?.rootPath ?? null;
}

/** Strips a trailing `/` and `.git` from a repository URL. */
export function normalizeRepoUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
}
