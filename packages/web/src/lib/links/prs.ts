import type { PrSource } from '@awm/shared';
import { timeAgo } from '@/lib/format';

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

const IN_LABEL = { branch: 'branch name', title: 'PR title', marker: 'commit marker' } as const;

/** "Linked by branch name (AWM-12), 5 minutes ago" for an automatic link; null for a manual one (no row or `manual`). */
export function prSourceText(source: PrSource | undefined, now: number): string | null {
  if (!source || source.source === 'manual') return null;
  const how = source.matchedIn
    ? `by ${IN_LABEL[source.matchedIn]}`
    : source.source === 'plugin'
      ? 'by the plugin'
      : 'by key';
  const key = source.matchedKey ? ` (${source.matchedKey})` : '';
  return `Linked ${how}${key}, ${timeAgo(source.linkedAt, now)}`;
}
