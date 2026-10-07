import type { Project } from '@awm/shared';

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
