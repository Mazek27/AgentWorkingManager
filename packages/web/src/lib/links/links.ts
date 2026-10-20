import { type Links, PrUrlSchema } from '@awm/shared';
import { countLabel, splitLines } from '@/lib/format';
import type { EditorPrefs } from './editor';
import { DEFAULT_EDITOR_PREFS, fileLink } from './editor';
import type { LinkProject } from './repo';
import { commitHref } from './repo';

/** Same rule as the server's CommitShaSchema (checked client-side before submit). */
export const SHA_RE = /^[0-9a-fA-F]{7,40}$/;

export const shortSha = (sha: string) => sha.slice(0, 7);

export type { LinkProject } from './repo';
/** Repository helpers (host-aware commit / blob URLs, see `repo.ts`). */
export { blobHref, commitHref, repoBase, repoHost } from './repo';

/**
 * Link target of a linked file for the chosen editor (see `editor.ts`): an editor URL, the repository's blob view,
 * a custom template result, or null (plain text) with `fileLink` giving the reason.
 */
export function fileHref(
  path: string,
  project: LinkProject | undefined,
  prefs: EditorPrefs = DEFAULT_EDITOR_PREFS,
): string | null {
  return fileLink(path, project, prefs).href;
}

/** A linked file or commit with its display text and link target (null = plain text, `reason` says why). */
export interface LinkRow {
  kind: keyof Links;
  value: string;
  text: string;
  href: string | null;
  /** Why there is no link (null with a link). */
  reason: string | null;
}

export const NO_COMMIT_LINK_REASON = 'Set the Repository URL in Settings → General to link commits.';

/** Link target of a commit and the reason it has none. */
export function commitLink(
  sha: string,
  project: LinkProject | undefined,
): { href: string | null; reason: string | null } {
  const href = commitHref(sha, project);
  return { href, reason: href ? null : NO_COMMIT_LINK_REASON };
}

/** Files first, then commits, each with its link target (null = plain text). */
export function linkRows(
  { files, commits }: Links,
  project: LinkProject | undefined,
  prefs: EditorPrefs = DEFAULT_EDITOR_PREFS,
): LinkRow[] {
  return [
    ...files.map((f): LinkRow => ({ kind: 'files', value: f, text: f, ...fileLink(f, project, prefs) })),
    ...commits.map((c): LinkRow => ({ kind: 'commits', value: c, text: shortSha(c), ...commitLink(c, project) })),
  ];
}

/** `2 files · 1 commit` (empty parts left out; `''` without links). */
export function linkCountText({ files, commits }: Links): string {
  const parts = [
    files.length > 0 ? countLabel(files.length, 'file') : '',
    commits.length > 0 ? countLabel(commits.length, 'commit') : '',
  ].filter(Boolean);
  return parts.join(' · ');
}

/** PATCH body that unlinks `value` from the `kind` list of a task / subtask (`{ files }` or `{ commits }`). */
export function removeLinkPatch(links: Links, kind: keyof Links, value: string): Partial<Links> {
  const rest = links[kind].filter((x) => x !== value);
  return kind === 'files' ? { files: rest } : { commits: rest };
}

/** Links of one "Add links" submit: files and commits, plus pull request URLs (task only). */
export interface LinkInput extends Links {
  prs: string[];
}

/** PATCH body that unlinks the pull request `url` from a task (`{ prs }`). */
export function removePrPatch(prs: string[], url: string): { prs: string[] } {
  return { prs: prs.filter((x) => x !== url) };
}

/**
 * The "Add links" form input (one path / SHA / PR URL per line) as `LinkInput`, or the error to show for SHAs that
 * are not 7-40 hex chars or PR URLs the server's `PrUrlSchema` rejects (http/https, at most 500 chars). The lists are
 * empty when the fields are blank.
 */
export function parseLinkInput(
  files: string,
  commits: string,
  prs = '',
): { links: LinkInput; error: null } | { links: null; error: string } {
  const f = splitLines(files);
  const c = splitLines(commits);
  const p = splitLines(prs);
  const bad = c.filter((s) => !SHA_RE.test(s));
  if (bad.length > 0) return { links: null, error: `Not a commit SHA (7-40 hex chars): ${bad.join(', ')}` };
  const badPrs = p.filter((u) => !PrUrlSchema.safeParse(u).success);
  if (badPrs.length > 0) return { links: null, error: `Not a pull request URL (http/https): ${badPrs.join(', ')}` };
  return { links: { files: f, commits: c, prs: p }, error: null };
}
