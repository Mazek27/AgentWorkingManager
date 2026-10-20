import { WEBHOOK_EVENT_TYPES, type Webhook } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { BADGE_TONE_CLASSES } from '@/lib/common/tones';
import {
  DELIVERY_STATUS_TONES,
  deliveryOutcome,
  disabledCount,
  emptyForm,
  eventLabel,
  eventsSummary,
  formFromWebhook,
  formProblems,
  generateSecret,
  groupWebhookEvents,
  lastDeliveryText,
  presetFor,
  toCreateInput,
  toUpdatePatch,
  webhookMetaLine,
  webhookStatus,
  webhookStatusLabel,
} from './webhooks';

const hook: Webhook = {
  id: 'w1',
  projectId: 'p1',
  name: 'Slack',
  urlDisplay: 'https://hooks.slack.com/services/…abcd',
  urlHost: 'hooks.slack.com',
  format: 'slack',
  events: ['task.status_changed', 'question.asked'],
  toStatuses: ['done', 'blocked'],
  enabled: true,
  hasSecret: true,
  headerNames: ['X-Token'],
  consecutiveFailures: 0,
  disabledReason: null,
  lastDelivery: null,
  userId: null,
  userName: null,
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

describe('event picker', () => {
  it('groups every subscribable activity type exactly once, never webhook.*', () => {
    const groups = groupWebhookEvents();
    const all = groups.flatMap((g) => g.types);
    expect(all.sort()).toEqual([...WEBHOOK_EVENT_TYPES].sort());
    expect(all.some((t) => t.startsWith('webhook.'))).toBe(false);
    expect(groups[0]!.label).toBe('Task');
    expect(groups.find((g) => g.label === 'Questions')?.types).toContain('question.asked');
    expect(groups.find((g) => g.label === 'Notes & links')?.types).toEqual(
      expect.arrayContaining(['document.attached', 'document.deleted']),
    );
    expect(groups.find((g) => g.label === 'Other')?.types ?? []).not.toContain('document.attached');
    expect(groups.find((g) => g.label === 'Project')?.types).toEqual(
      expect.arrayContaining(['view.created', 'view.updated', 'view.deleted']),
    );
    expect(groups.find((g) => g.label === 'Other')?.types ?? []).not.toContain('view.created');
    expect(groups.find((g) => g.label === 'Users')?.types).toEqual(['user.invited', 'invite.accepted']);
  });

  it('labels and presets', () => {
    expect(eventLabel('task.status_changed')).toBe('status changed');
    expect(eventLabel('project.notes_updated')).toBe('notes updated');
    expect(eventLabel('task.due_soon')).toBe('due soon');
    expect(eventLabel('task.overdue')).toBe('overdue');
    expect(presetFor('json')).toBeNull();
    expect(presetFor('ntfy')).toEqual({
      events: ['task.status_changed', 'question.asked'],
      toStatuses: ['done', 'blocked'],
    });
  });

  it('generates 32-char alphanumeric secrets', () => {
    const s = generateSecret();
    expect(s).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(generateSecret()).not.toBe(s);
  });
});

describe('form -> API', () => {
  it('create input: toStatuses only with a status event, secret / headers only when given', () => {
    const s = {
      ...emptyForm(),
      name: ' n ',
      url: 'https://x.test/h',
      events: ['note.added' as const],
      toStatuses: ['done' as const],
    };
    expect(toCreateInput(s)).toEqual({
      name: 'n',
      url: 'https://x.test/h',
      format: 'json',
      events: ['note.added'],
      toStatuses: null,
      enabled: true,
    });
    const full = {
      ...s,
      events: ['task.status_changed' as const],
      secret: 'x'.repeat(20),
      headers: [
        { name: 'Authorization', value: 'Bearer t' },
        { name: '', value: '' },
      ],
    };
    expect(toCreateInput(full)).toMatchObject({
      toStatuses: ['done'],
      secret: 'x'.repeat(20),
      headers: { Authorization: 'Bearer t' },
    });
  });

  it('update patch: unchanged form sends nothing; write-only fields only when replaced or cleared', () => {
    const s = formFromWebhook(hook);
    expect(s).toMatchObject({
      url: '',
      secretMode: 'keep',
      headersMode: 'keep',
      headers: [{ name: 'X-Token', value: '' }],
    });
    expect(toUpdatePatch(s, hook)).toEqual({});
    expect(toUpdatePatch({ ...s, toStatuses: ['blocked', 'done'] }, hook)).toEqual({});
    expect(toUpdatePatch({ ...s, toStatuses: [] }, hook)).toEqual({ toStatuses: null });
    expect(toUpdatePatch({ ...s, secretMode: 'clear' }, hook)).toEqual({ secret: null });
    expect(toUpdatePatch({ ...s, secretMode: 'set', secret: 'y'.repeat(16) }, hook)).toEqual({
      secret: 'y'.repeat(16),
    });
    expect(toUpdatePatch({ ...s, headersMode: 'replace', headers: [] }, hook)).toEqual({ headers: null });
    expect(toUpdatePatch({ ...s, url: ' https://new.test/x ', name: 'New' }, hook)).toEqual({
      url: 'https://new.test/x',
      name: 'New',
    });
  });

  it('formProblems mirrors the server rules', () => {
    expect(formProblems(emptyForm(), false)).toEqual([
      'Name is required.',
      'URL is required.',
      'Pick at least one event.',
    ]);
    const base = { ...emptyForm(), name: 'n', url: 'https://x.test', events: ['note.added' as const] };
    expect(formProblems(base, false)).toEqual([]);
    expect(formProblems({ ...base, url: 'ftp://x' }, false)).toHaveLength(1);
    expect(formProblems({ ...base, secret: 'short' }, false)).toHaveLength(1);
    expect(formProblems({ ...base, headers: [{ name: 'Host', value: 'x' }] }, false)[0]).toMatch(/set by AWM/);
    expect(formProblems({ ...base, headers: [{ name: 'A', value: '' }] }, false)[0]).toMatch(/needs a value/);
    const six = Array.from({ length: 6 }, (_, i) => ({ name: `H${i}`, value: 'v' }));
    expect(formProblems({ ...base, headers: six }, false)).toContain('At most 5 headers.');
    expect(formProblems({ ...formFromWebhook(hook) }, true)).toEqual([]);
  });
});

describe('settings tab: status, nav suffix and card summary', () => {
  const NOW = Date.parse('2026-10-08T12:00:00.000Z');
  const off: Webhook = { ...hook, id: 'w2', enabled: false };
  const disabled: Webhook = {
    ...hook,
    id: 'w3',
    enabled: false,
    disabledReason: '10 consecutive failed deliveries',
    consecutiveFailures: 10,
  };

  it('webhookStatus: enabled = delivering, off by hand = off, server-disabled = disabled', () => {
    expect(webhookStatus(hook)).toBe('delivering');
    expect(webhookStatus(off)).toBe('off');
    expect(webhookStatus(disabled)).toBe('disabled');
    // A stale disabledReason on an enabled webhook does not count (re-enabling resets it server-side anyway).
    expect(webhookStatus({ enabled: true, disabledReason: 'x' })).toBe('delivering');
    expect(webhookStatus({ ...hook, consecutiveFailures: 2 })).toBe('failing');
    expect(webhookStatus({ ...off, consecutiveFailures: 2 })).toBe('off');
    expect(webhookStatusLabel({ ...hook, consecutiveFailures: 2 })).toBe('Failing ×2');
    expect(disabledCount([{ ...hook, consecutiveFailures: 2 }])).toBe(0);
  });

  it('webhookStatusLabel reads the failure count out of the server reason', () => {
    expect(webhookStatusLabel(hook)).toBe('Delivering');
    expect(webhookStatusLabel(off)).toBe('Off');
    expect(webhookStatusLabel(disabled)).toBe('Disabled after 10 failures');
    expect(webhookStatusLabel({ enabled: false, disabledReason: 'blocked address' })).toBe('Disabled: blocked address');
  });

  it('disabledCount counts only server-disabled webhooks', () => {
    expect(disabledCount(undefined)).toBe(0);
    expect(disabledCount([])).toBe(0);
    expect(disabledCount([hook, off, disabled])).toBe(1);
    expect(disabledCount([disabled, { ...disabled, id: 'w4' }])).toBe(2);
  });

  it('eventsSummary expands status events to the subscribed statuses and shortens the rest', () => {
    expect(eventsSummary({ events: ['question.asked', 'task.status_changed'], toStatuses: ['blocked', 'done'] })).toBe(
      '2 events · questions, blocked, done',
    );
    expect(eventsSummary({ events: ['task.status_changed'], toStatuses: null })).toBe('1 event · status changes');
    expect(eventsSummary({ events: ['subtask.status_changed', 'task.status_changed'], toStatuses: ['done'] })).toBe(
      '2 events · subtask done, done',
    );
    expect(eventsSummary({ events: ['note.added', 'task.handoff', 'project.notes_updated'], toStatuses: null })).toBe(
      '3 events · notes, handoffs, project notes',
    );
    expect(eventsSummary({ events: ['document.attached', 'document.deleted'], toStatuses: null })).toBe(
      '2 events · documents, deleted documents',
    );
    // Unknown / future types fall back to the generic label; duplicates collapse.
    expect(eventsSummary({ events: ['template.created', 'template.created'], toStatuses: null })).toBe(
      '2 events · created',
    );
    expect(eventsSummary({ events: [], toStatuses: null })).toBe('0 events');
  });

  it('lastDeliveryText / webhookMetaLine', () => {
    expect(lastDeliveryText(null, NOW)).toBe('no deliveries yet');
    expect(lastDeliveryText({ status: 'success', at: '2026-10-08T11:56:00.000Z', responseStatus: 200 }, NOW)).toBe(
      'last delivery HTTP 200, 4m ago',
    );
    expect(lastDeliveryText({ status: 'failed', at: '2026-10-08T11:00:00.000Z', responseStatus: null }, NOW)).toBe(
      'last delivery failed, 1h ago',
    );
    expect(
      webhookMetaLine(
        { ...hook, lastDelivery: { status: 'success', at: '2026-10-08T11:56:00.000Z', responseStatus: 200 } },
        NOW,
      ),
    ).toBe('2 events · done, blocked, questions · last delivery HTTP 200, 4m ago');
  });

  it('deliveryOutcome and the delivery status badge tones', () => {
    expect(deliveryOutcome({ responseStatus: 404, error: 'channel_not_found' })).toBe('HTTP 404 · channel_not_found');
    expect(deliveryOutcome({ responseStatus: null, error: 'timeout' })).toBe('timeout');
    expect(deliveryOutcome({ responseStatus: 200, error: null })).toBe('HTTP 200');
    expect(deliveryOutcome({ responseStatus: null, error: null })).toBe('—');
    expect(BADGE_TONE_CLASSES[DELIVERY_STATUS_TONES.failed]).toBe('bg-red-bg text-red-text');
    expect(BADGE_TONE_CLASSES[DELIVERY_STATUS_TONES.success]).toBe('bg-green-chip text-green-text');
    expect(DELIVERY_STATUS_TONES).toEqual({ pending: 'amber', sending: 'accent', success: 'green', failed: 'red' });
  });
});

describe('personal webhooks', () => {
  it('create input carries personal: true without events / statuses, and needs no event', () => {
    const s = { ...emptyForm(), name: 'Mine', url: 'https://x.test/h', personal: true };
    expect(formProblems(s, false)).toEqual([]);
    expect(toCreateInput(s)).toEqual({
      name: 'Mine',
      url: 'https://x.test/h',
      format: 'json',
      personal: true,
      enabled: true,
    });
  });
});

describe('webhook field events', () => {
  it('groups field events under Project with short summary labels', () => {
    const groups = groupWebhookEvents();
    expect(groups.find((g) => g.label === 'Project')?.types).toEqual(
      expect.arrayContaining(['field.created', 'field.updated', 'field.deleted']),
    );
    expect(groups.find((g) => g.label === 'Other')?.types ?? []).not.toContain('field.created');
  });
});
