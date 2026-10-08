/** Inputs of the Export modal: `since` / `until` are `YYYY-MM-DD` (UTC days on the server) or '' for open. */
export interface ChangelogParams {
  since: string;
  until: string;
  includeSubtasks: boolean;
}

export const EMPTY_CHANGELOG_PARAMS: ChangelogParams = { since: '', until: '', includeSubtasks: false };

/** `since` after `until` (the server answers 400): the modal shows a hint instead of fetching. */
export function isChangelogRangeInvalid(p: ChangelogParams): boolean {
  return p.since !== '' && p.until !== '' && p.since > p.until;
}

/** Query string of `GET /api/projects/:id/export` for the Markdown preview (archived tasks included: server default). */
export function changelogSearch(p: ChangelogParams): string {
  const q = new URLSearchParams({ format: 'md' });
  if (p.since) q.set('since', p.since);
  if (p.until) q.set('until', p.until);
  if (p.includeSubtasks) q.set('includeSubtasks', 'true');
  return `?${q.toString()}`;
}

/** Download name: the project name as a lowercase ASCII slug plus `-changelog.md` (`changelog.md` if nothing is left). */
export function changelogFileName(projectName: string): string {
  const slug = projectName
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return slug ? `${slug}-changelog.md` : 'changelog.md';
}
