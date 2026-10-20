import type { GithubStatus, ImportGithubIssuesResult } from '@awm/shared';
import { GithubRepoSchema, githubRepoFromUrl, parseExternalRef } from '@awm/shared';
import { countLabel } from '@/lib/format';

/** `owner/repo#123` for a task's `externalRef`; the raw value for an unknown format; null when unlinked. */
export function externalRefLabel(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const parsed = parseExternalRef(ref);
  return parsed ? `${parsed.repo}#${parsed.number}` : ref;
}

/** `#123` (task cards); null when unlinked or the format is unknown. */
export function externalRefChip(ref: string | null | undefined): string | null {
  const parsed = parseExternalRef(ref);
  return parsed ? `#${parsed.number}` : null;
}

/** Issue page URL of a task's `externalRef`, else null. */
export function externalRefUrl(ref: string | null | undefined): string | null {
  return parseExternalRef(ref)?.url ?? null;
}

/**
 * The `owner/repo` typed (or pasted as a github.com URL) in the repo field, or null when it is not valid.
 * Surrounding whitespace and a trailing `.git` are ignored.
 */
export function parseRepoInput(text: string): string | null {
  const v = text.trim();
  if (!v) return null;
  if (/^https?:\/\//i.test(v)) return githubRepoFromUrl(v);
  const repo = v.replace(/\.git$/i, '');
  return GithubRepoSchema.safeParse(repo).success ? repo : null;
}

/** Comma-separated labels as the API takes them (trimmed, empty entries dropped, de-duplicated). */
export function labelsParam(text: string): string {
  return [
    ...new Set(
      text
        .split(',')
        .map((l) => l.trim())
        .filter(Boolean),
    ),
  ].join(',');
}

/** "Imported 3, skipped 1, 1 error". */
export function importResultText(result: ImportGithubIssuesResult): string {
  const errors = result.errors.length;
  const parts = [`Imported ${result.created.length}`, `skipped ${result.skipped.length}`];
  if (errors > 0) parts.push(countLabel(errors, 'error'));
  return parts.join(', ');
}

export const GITHUB_SETUP_HINT = 'GitHub is not configured: set AWM_GITHUB_TOKEN or run `gh auth login`, then retry';

/** Why GitHub actions are unavailable (null when they are available or the status is still loading). */
export function githubUnavailableReason(status: GithubStatus | undefined): string | null {
  if (!status) return null;
  if (!status.enabled) return status.reason ?? 'GitHub integration is disabled on this server';
  if (!status.configured) return GITHUB_SETUP_HINT;
  return null;
}
