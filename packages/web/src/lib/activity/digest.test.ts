import { describe, expect, it } from 'vitest';
import type { ProjectDigestSettings, Webhook } from '@awm/shared';
import { previewRuns } from '@/lib/projects/schedules';
import {
  EMPTY_DIGEST_PARAMS,
  canSubmitDigest,
  digestFileName,
  digestFormKey,
  digestOffNotice,
  shouldClearLastDigest,
  digestWebhookHint,
  digestFormFrom,
  digestSearch,
  digestWebhookLabel,
  emptyDigestForm,
  isDigestFormDirty,
  isDigestRangeInvalid,
  toSetDigestInput,
} from './digest';

const settings: ProjectDigestSettings = {
  projectId: 'p1',
  cron: '0 9 * * 1',
  timezone: 'Europe/Warsaw',
  webhookId: 'w1',
  webhookName: 'chat',
  lastRunAt: '2026-10-05T07:00:00.000Z',
  nextRunAt: '2026-10-12T07:00:00.000Z',
  consecutiveFailures: 0,
  lastError: null,
  lastFailedAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
};

describe('digestSearch / range', () => {
  it('always asks for markdown and adds only the set dates', () => {
    expect(digestSearch(EMPTY_DIGEST_PARAMS)).toBe('?format=md');
    expect(digestSearch({ since: '2026-03-01', until: '2026-03-31' })).toBe('?format=md&since=2026-03-01&until=2026-03-31');
    expect(digestSearch({ since: '', until: '2026-03-31' })).toBe('?format=md&until=2026-03-31');
  });

  it('flags since after until only when both are set', () => {
    expect(isDigestRangeInvalid({ since: '2026-03-02', until: '2026-03-01' })).toBe(true);
    expect(isDigestRangeInvalid({ since: '2026-03-01', until: '2026-03-01' })).toBe(false);
    expect(isDigestRangeInvalid({ since: '2026-03-02', until: '' })).toBe(false);
  });
});

describe('digestFileName', () => {
  it('slugifies the project name', () => {
    expect(digestFileName('AgentWorkingManager')).toBe('agentworkingmanager-digest.md');
    expect(digestFileName('***')).toBe('digest.md');
  });
});

describe('digest form', () => {
  it('starts weekly in the given zone without a webhook; needs a webhook and a valid cron', () => {
    const f = emptyDigestForm('Europe/Warsaw');
    expect(f).toEqual({ cron: '0 9 * * 1', timezone: 'Europe/Warsaw', webhookId: '' });
    expect(canSubmitDigest(f, previewRuns(f.cron, f.timezone, new Date()))).toBe(false);
    const ok = { ...f, webhookId: 'w1' };
    expect(canSubmitDigest(ok, previewRuns(ok.cron, ok.timezone, new Date()))).toBe(true);
    const bad = { ...ok, cron: '61 * * * *' };
    expect(canSubmitDigest(bad, previewRuns(bad.cron, bad.timezone, new Date()))).toBe(false);
  });

  it('is dirty without a saved schedule or when a field differs (trimmed)', () => {
    const f = digestFormFrom(settings);
    expect(isDigestFormDirty(f, settings)).toBe(false);
    expect(isDigestFormDirty({ ...f, cron: ' 0 9 * * 1 ' }, settings)).toBe(false);
    expect(isDigestFormDirty({ ...f, timezone: 'UTC' }, settings)).toBe(true);
    expect(isDigestFormDirty({ ...f, webhookId: 'w2' }, settings)).toBe(true);
    expect(isDigestFormDirty(f, null)).toBe(true);
  });

  it('maps to the REST input', () => {
    expect(toSetDigestInput({ cron: ' @daily ', timezone: ' UTC ', webhookId: 'w1' })).toEqual({ cron: '@daily', timezone: 'UTC', webhookId: 'w1' });
  });

  it('labels a webhook with its format and flags a disabled one', () => {
    expect(digestWebhookLabel({ name: 'chat', format: 'slack', enabled: true })).toBe('chat (slack)');
    expect(digestWebhookLabel({ name: 'chat', format: 'slack', enabled: false })).toBe('chat (slack, disabled)');
  });
});

describe('digestFormKey', () => {
  const s = { cron: '0 9 * * 1', timezone: 'UTC', webhookId: 'w1' } as ProjectDigestSettings;
  it('ignores run bookkeeping, follows the saved configuration', () => {
    const key = digestFormKey(s);
    expect(digestFormKey({ ...s, updatedAt: 'later', lastRunAt: 'later', nextRunAt: 'later' })).toBe(key);
    expect(digestFormKey({ ...s, cron: '@daily' })).not.toBe(key);
    expect(digestFormKey({ ...s, timezone: 'Europe/Warsaw' })).not.toBe(key);
    expect(digestFormKey({ ...s, webhookId: 'w2' })).not.toBe(key);
    expect(digestFormKey(null)).toBe('off');
  });
});

describe('digestWebhookHint', () => {
  const w = (over: Partial<Webhook> = {}) => ({ id: 'w1', name: 'chat', enabled: true, disabledReason: null, ...over }) as Webhook;
  it('default, deleted, disabled by hand and auto-disabled', () => {
    expect(digestWebhookHint('', [w()], true)).toEqual({ text: 'Its event list does not matter; the digest is always delivered.', warn: false });
    expect(digestWebhookHint('w1', [w()], true).warn).toBe(false);
    expect(digestWebhookHint('w1', [w({ id: 'w2' })], true)).toEqual({ text: 'This webhook was deleted: pick another one.', warn: true });
    // Not loaded yet: no verdict on a missing webhook.
    expect(digestWebhookHint('w1', [], false).warn).toBe(false);
    expect(digestWebhookHint('w1', [w({ enabled: false })], true)).toEqual({
      text: 'This webhook is disabled: digests are skipped until it is enabled.',
      warn: true,
    });
    expect(digestWebhookHint('w1', [w({ enabled: false, disabledReason: '10 consecutive failed deliveries' })], true)).toEqual({
      text: 'This webhook was disabled automatically after 10 consecutive failed deliveries: digests are skipped until it is enabled again in Webhooks.',
      warn: true,
    });
  });
});

describe('digestOffNotice', () => {
  const hooks = [{ id: 'w2' }] as Webhook[];
  it('names the deleted webhook when the schedule vanished with it', () => {
    expect(digestOffNotice(settings, null, hooks, true)).toBe('The digest was turned off because its webhook "chat" was deleted.');
  });
  it('is null while on, after a manual turn-off, before the webhooks load or without a previous schedule', () => {
    expect(digestOffNotice(settings, settings, hooks, true)).toBeNull();
    expect(digestOffNotice(settings, null, [{ id: 'w1' }] as Webhook[], true)).toBeNull();
    expect(digestOffNotice(settings, null, [], false)).toBeNull();
    expect(digestOffNotice(null, null, hooks, true)).toBeNull();
  });
});

describe('shouldClearLastDigest', () => {
  const last = { webhookId: 'w1' };
  const hooks = [{ id: 'w1' }] as Webhook[];
  it('clears after a manual turn-off once the webhook list is fresh and still has the webhook', () => {
    expect(shouldClearLastDigest(last, null, hooks, true, false)).toBe(true);
  });
  it('keeps last while the webhook list is refetching (stale list after a webhook delete)', () => {
    expect(shouldClearLastDigest(last, null, hooks, true, true)).toBe(false);
  });
  it('keeps last when the webhook is gone, not loaded, or the schedule still exists', () => {
    expect(shouldClearLastDigest(last, null, [], true, false)).toBe(false);
    expect(shouldClearLastDigest(last, null, hooks, false, false)).toBe(false);
    expect(shouldClearLastDigest(last, settings, hooks, true, false)).toBe(false);
    expect(shouldClearLastDigest(null, null, hooks, true, false)).toBe(false);
  });
});
