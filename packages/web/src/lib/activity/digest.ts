/**
 * Project-digest helpers (Settings "Project digest"): the preview query string, the schedule form state <-> REST input
 * mapping. The next-runs preview reuses `previewRuns` of `lib/schedules` (the same cron module the server runs).
 */
import type { ProjectDigestSettings, SetProjectDigestInput, Webhook } from '@awm/shared';
import { fileSlug } from './changelog';
import type { RunsPreview } from '@/lib/projects/schedules';

/** Inputs of the digest dialog: `since` / `until` are `YYYY-MM-DD` (UTC days on the server) or '' for the default. */
export interface DigestParams {
  since: string;
  until: string;
}

export const EMPTY_DIGEST_PARAMS: DigestParams = { since: '', until: '' };

/** `since` after `until` (the server answers 400): the dialog shows a hint instead of fetching. */
export function isDigestRangeInvalid(p: DigestParams): boolean {
  return p.since !== '' && p.until !== '' && p.since > p.until;
}

/** Query string of `GET /api/projects/:id/digest` for the Markdown preview (no dates = the last 7 days). */
export function digestSearch(p: DigestParams): string {
  const q = new URLSearchParams({ format: 'md' });
  if (p.since) q.set('since', p.since);
  if (p.until) q.set('until', p.until);
  return `?${q.toString()}`;
}

/** Download name: the project name slug plus `-digest.md` (`digest.md` if nothing is left). */
export function digestFileName(projectName: string): string {
  const slug = fileSlug(projectName);
  return slug ? `${slug}-digest.md` : 'digest.md';
}

/** Edit state of the digest schedule form. */
export interface DigestFormState {
  cron: string;
  timezone: string;
  webhookId: string;
}

/** Weekly on Monday 09:00 in the browser's zone, no webhook picked yet. */
export function emptyDigestForm(timezone: string): DigestFormState {
  return { cron: '0 9 * * 1', timezone, webhookId: '' };
}

export function digestFormFrom(s: ProjectDigestSettings): DigestFormState {
  return { cron: s.cron, timezone: s.timezone, webhookId: s.webhookId };
}

/**
 * React key of the schedule form: the saved configuration only. Run bookkeeping (`updatedAt`, `lastRunAt`, `nextRunAt`)
 * changes on every scheduled run and must not remount the form (it would drop unsaved edits).
 */
export function digestFormKey(s: ProjectDigestSettings | null | undefined): string {
  return s ? `${s.cron}|${s.timezone}|${s.webhookId}` : 'off';
}

/** Cron, zone and webhook given and the next-runs preview found no problem. */
export function canSubmitDigest(f: DigestFormState, preview: RunsPreview): boolean {
  return f.cron.trim() !== '' && f.timezone.trim() !== '' && f.webhookId !== '' && preview.error === null;
}

/** The form differs from the saved schedule (or there is none yet). */
export function isDigestFormDirty(f: DigestFormState, cur: ProjectDigestSettings | null | undefined): boolean {
  if (!cur) return true;
  return f.cron.trim() !== cur.cron || f.timezone.trim() !== cur.timezone || f.webhookId !== cur.webhookId;
}

export function toSetDigestInput(f: DigestFormState): SetProjectDigestInput {
  return { cron: f.cron.trim(), timezone: f.timezone.trim(), webhookId: f.webhookId };
}

/** Select label of a webhook: its name, with the state that stops a digest from being sent. */
export function digestWebhookLabel(w: Pick<Webhook, 'name' | 'format' | 'enabled'>): string {
  return `${w.name} (${w.format}${w.enabled ? '' : ', disabled'})`;
}

/**
 * Hint under the digest's webhook picker: a picked webhook that no longer exists (deleted elsewhere), one disabled
 * automatically after failed deliveries (with its reason) or by hand, else the default note. `loaded` = the webhook
 * list has arrived (before that nothing counts as deleted).
 */
export function digestWebhookHint(
  webhookId: string,
  hooks: Array<Pick<Webhook, 'id' | 'enabled' | 'disabledReason'>>,
  loaded: boolean,
): { text: string; warn: boolean } {
  const picked = hooks.find((w) => w.id === webhookId);
  if (webhookId !== '' && loaded && !picked) return { text: 'This webhook was deleted: pick another one.', warn: true };
  if (picked && !picked.enabled) {
    return picked.disabledReason
      ? {
          text: `This webhook was disabled automatically after ${picked.disabledReason}: digests are skipped until it is enabled again in Webhooks.`,
          warn: true,
        }
      : { text: 'This webhook is disabled: digests are skipped until it is enabled.', warn: true };
  }
  return { text: 'Its event list does not matter; the digest is always delivered.', warn: false };
}

/**
 * Deleting the digest's webhook removes the schedule with it (CONTRACT "Project digest"). Given the last schedule this
 * page saw and the current one, the notice that says why the digest is off now; null when it is on, was turned off by
 * hand (its webhook still exists) or the webhooks have not loaded.
 */
export function digestOffNotice(
  last: Pick<ProjectDigestSettings, 'webhookId' | 'webhookName'> | null,
  cur: ProjectDigestSettings | null | undefined,
  hooks: Array<Pick<Webhook, 'id'>>,
  loaded: boolean,
): string | null {
  if (!last || cur !== null || !loaded || hooks.some((w) => w.id === last.webhookId)) return null;
  return `The digest was turned off because its webhook "${last.webhookName}" was deleted.`;
}

/**
 * Whether the remembered schedule may be dropped: the schedule is gone (manual turn-off) while its webhook is still
 * listed in a webhook list that is not being refetched (a stale list would hide the "webhook deleted" notice).
 */
export function shouldClearLastDigest(
  last: Pick<ProjectDigestSettings, 'webhookId'> | null,
  cur: ProjectDigestSettings | null | undefined,
  hooks: Array<Pick<Webhook, 'id'>>,
  loaded: boolean,
  fetching: boolean,
): boolean {
  return !!last && cur === null && loaded && !fetching && hooks.some((w) => w.id === last.webhookId);
}
