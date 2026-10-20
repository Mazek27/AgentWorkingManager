import type { Project } from '@awm/shared';

/** What link building needs of a project (all optional so tests and partial projects fit). */
export type LinkProject = Partial<Pick<Project, 'rootPath' | 'rootPaths' | 'repoUrl' | 'githubRepo'>>;

export type RepoHost = 'github' | 'gitlab' | 'bitbucket' | 'gitea';

/**
 * The web base of the project's repository: `repoUrl` (already normalised: http(s), no trailing slash / .git),
 * else `https://github.com/<githubRepo>` when only the GitHub repo is set, else null.
 */
export function repoBase(project: LinkProject | null | undefined): string | null {
  if (project?.repoUrl) return project.repoUrl.replace(/\/+$/, '');
  if (project?.githubRepo) return `https://github.com/${project.githubRepo}`;
  return null;
}

/**
 * URL layout of the repository host, recognised by hostname: GitLab (contains `gitlab`), Bitbucket Cloud, Gitea / Forgejo
 * (`codeberg.org`, or a hostname containing `gitea` / `forgejo`), else GitHub-style. A self-hosted Gitea under an
 * unrelated hostname is not detected and gets GitHub-style links.
 */
export function repoHost(base: string): RepoHost {
  let host = '';
  try {
    host = new URL(base).hostname.toLowerCase();
  } catch {
    return 'github';
  }
  if (host.includes('gitlab')) return 'gitlab';
  if (host === 'bitbucket.org' || host.endsWith('.bitbucket.org')) return 'bitbucket';
  if (host === 'codeberg.org' || host.endsWith('.codeberg.org') || host.includes('gitea') || host.includes('forgejo'))
    return 'gitea';
  return 'github';
}

const encodeSegments = (path: string) => path.split('/').map(encodeURIComponent).join('/');

/** Commit page: `/commit/<sha>` (GitHub, Gitea, Forgejo, unknown hosts), `/-/commit/<sha>` (GitLab), `/commits/<sha>` (Bitbucket). */
export function commitHref(sha: string, project: LinkProject | null | undefined): string | null {
  const base = repoBase(project);
  if (!base) return null;
  const s = encodeURIComponent(sha);
  switch (repoHost(base)) {
    case 'gitlab':
      return `${base}/-/commit/${s}`;
    case 'bitbucket':
      return `${base}/commits/${s}`;
    default:
      return `${base}/commit/${s}`;
  }
}

/** File view of a repo-relative path at HEAD: `/blob/HEAD/<rel>`, GitLab `/-/blob/HEAD/<rel>`, Bitbucket `/src/HEAD/<rel>`, Gitea / Forgejo `/src/branch/HEAD/<rel>`. */
export function blobHref(rel: string, project: LinkProject | null | undefined): string | null {
  const base = repoBase(project);
  if (!base) return null;
  const p = encodeSegments(rel);
  switch (repoHost(base)) {
    case 'gitlab':
      return `${base}/-/blob/HEAD/${p}`;
    case 'bitbucket':
      return `${base}/src/HEAD/${p}`;
    case 'gitea':
      return `${base}/src/branch/HEAD/${p}`;
    default:
      return `${base}/blob/HEAD/${p}`;
  }
}
