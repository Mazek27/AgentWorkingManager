/**
 * Canonical form of a git remote URL (CONTRACT "Projects"): pure and dependency-free, so the plugin can mirror it.
 * KEEP IN SYNC with the copy in plugin/hooks/scripts/lib.mjs (canonicalRepoUrl / sameRepoUrl): both run the case table
 * in repoUrl.cases.json, and plugin/test/hooks.test.mjs also compares the two implementations directly.
 */

/** URL schemes git uses for network remotes; anything else (`file://`, local paths) is not a repository identity. */
const NETWORK_SCHEMES = new Set(['https', 'http', 'ssh', 'git+ssh', 'ssh+git', 'git']);

/** `scheme://[userinfo@]host[:port][/path][?query][#fragment]`. */
const URL_FORM_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(?:[^/?#]*@)?([^/?#:@]+)(?::(\d*))?(\/[^?#]*)?(?:[?#].*)?$/;

/** scp-like `[user@]host:path` (git's rule: no `/` before the first `:`). */
const SCP_FORM_RE = /^(?:[^@/\s]+@)?([^:/\s@]+):(?!\/\/)(.+)$/;

const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

function canonicalPath(rawPath: string): string | null {
  if (/[\s\\]/.test(rawPath)) return null;
  const segments = rawPath.split('/').filter(Boolean);
  const last = segments.length - 1;
  if (last >= 0) segments[last] = segments[last]!.replace(/\.git$/i, '');
  if (segments[last] === '') segments.pop();
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) return null;
  return segments.join('/');
}

/**
 * Turns any git remote (`git@github.com:Owner/Repo.git`, `ssh://git@host:22/o/r`, `git+ssh://…`, `git://host/o/r`,
 * `https://user:token@host/o/r.git/`) into `https://<host>/<path>`: host lower-cased (`www.github.com` -> `github.com`),
 * userinfo, port, query and fragment dropped, path case kept, no trailing `/` and no `.git`. Null for empty or
 * unparseable input and for local remotes (`/srv/repo.git`, `../x`, `file://…`). Never throws.
 */
export function canonicalRepoUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  let host: string;
  let path: string;
  const url = URL_FORM_RE.exec(s);
  if (url) {
    if (!NETWORK_SCHEMES.has(url[1]!.toLowerCase())) return null;
    host = url[2]!;
    path = url[4] ?? '';
  } else if (!s.includes('://')) {
    const scp = SCP_FORM_RE.exec(s);
    if (!scp) return null;
    host = scp[1]!;
    path = scp[2]!;
    // A bare `host:path` without a dot in the host is a Windows drive or an ssh alias, not a resolvable host.
    if (!host.includes('.') && host.toLowerCase() !== 'localhost') return null;
  } else {
    return null;
  }
  host = host.toLowerCase().replace(/\.$/, '');
  if (!HOST_RE.test(host)) return null;
  if (host === 'www.github.com') host = 'github.com';
  const canonical = canonicalPath(path);
  return canonical ? `https://${host}/${canonical}` : null;
}

/** True when both remotes canonicalise (`canonicalRepoUrl`) and match case-insensitively (GitHub owner/repo are). */
export function sameRepoUrl(a: string | null | undefined, b: string | null | undefined): boolean {
  const ca = canonicalRepoUrl(a);
  const cb = canonicalRepoUrl(b);
  return ca !== null && cb !== null && ca.toLowerCase() === cb.toLowerCase();
}
