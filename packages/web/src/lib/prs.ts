/**
 * Short label of a linked pull request URL: `PR #12` from `/pull/12` (GitHub) or `/merge_requests/12` (GitLab),
 * else the last segment of the URL's path (the whole URL when the path is empty).
 */
export function prLabel(url: string): string {
  const m = /\/(?:pull|merge_requests)\/(\d+)(?:[/?#]|$)/.exec(url);
  if (m) return `PR #${m[1]}`;
  const path = url
    .replace(/[?#].*$/, '')
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '')
    .replace(/\/+$/, '');
  return path.slice(path.lastIndexOf('/') + 1) || url;
}
