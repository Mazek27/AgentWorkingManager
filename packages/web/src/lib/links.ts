import type { Links, Project } from '@awm/shared';
import { countLabel } from '@/lib/format';

/** Same rule as the server's CommitShaSchema (checked client-side before submit). */
export const SHA_RE = /^[0-9a-fA-F]{7,40}$/;

export const shortSha = (sha: string) => sha.slice(0, 7);

const isAbsolute = (p: string) => p.startsWith('/') || /^[A-Za-z]:\//.test(p);

/** `<repoUrl>/commit/<sha>`, or null without a repo URL. */
export function commitHref(sha: string, repoUrl: string | null | undefined): string | null {
  return repoUrl ? `${repoUrl}/commit/${encodeURIComponent(sha)}` : null;
}

/**
 * Link target of a linked file: the repo's blob view (`<repoUrl>/blob/HEAD/<path>`) for a relative path when
 * the repo URL is known, else an editor link (`vscode://file/<abs path>`) when the path is absolute or the
 * project's rootPath is known, else null (plain text).
 */
export function fileHref(path: string, project: Pick<Project, 'rootPath' | 'repoUrl'> | undefined): string | null {
  if (project?.repoUrl && !isAbsolute(path)) {
    return `${project.repoUrl}/blob/HEAD/${path.split('/').map(encodeURIComponent).join('/')}`;
  }
  let abs: string | null = null;
  if (isAbsolute(path)) abs = path;
  else if (project?.rootPath) abs = `${project.rootPath.replace(/\\/g, '/').replace(/\/+$/, '')}/${path}`;
  if (!abs) return null;
  return `vscode://file${abs.startsWith('/') ? '' : '/'}${encodeURI(abs)}`;
}

/** A linked file or commit with its display text and link target (null = plain text). */
export interface LinkRow {
  kind: keyof Links;
  value: string;
  text: string;
  href: string | null;
}

/** Files first, then commits, each with its link target (null = plain text). */
export function linkRows({ files, commits }: Links, project: Pick<Project, 'rootPath' | 'repoUrl'> | undefined): LinkRow[] {
  return [
    ...files.map((f): LinkRow => ({ kind: 'files', value: f, text: f, href: fileHref(f, project) })),
    ...commits.map((c): LinkRow => ({ kind: 'commits', value: c, text: shortSha(c), href: commitHref(c, project?.repoUrl) })),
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
