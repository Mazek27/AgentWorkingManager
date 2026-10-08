import { describe, expect, it } from 'vitest';
import { WEBHOOK_EVENT_TYPES, type Webhook } from '@awm/shared';
import {
  emptyForm,
  eventLabel,
  formFromWebhook,
  formProblems,
  generateSecret,
  groupWebhookEvents,
  presetFor,
  toCreateInput,
  toUpdatePatch,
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
  });

  it('labels and presets', () => {
    expect(eventLabel('task.status_changed')).toBe('status changed');
    expect(eventLabel('project.notes_updated')).toBe('notes updated');
    expect(presetFor('json')).toBeNull();
    expect(presetFor('ntfy')).toEqual({ events: ['task.status_changed', 'question.asked'], toStatuses: ['done', 'blocked'] });
  });

  it('generates 32-char alphanumeric secrets', () => {
    const s = generateSecret();
    expect(s).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(generateSecret()).not.toBe(s);
  });
});

describe('form -> API', () => {
  it('create input: toStatuses only with a status event, secret / headers only when given', () => {
    const s = { ...emptyForm(), name: ' n ', url: 'https://x.test/h', events: ['note.added' as const], toStatuses: ['done' as const] };
    expect(toCreateInput(s)).toEqual({ name: 'n', url: 'https://x.test/h', format: 'json', events: ['note.added'], toStatuses: null, enabled: true });
    const full = { ...s, events: ['task.status_changed' as const], secret: 'x'.repeat(20), headers: [{ name: 'Authorization', value: 'Bearer t' }, { name: '', value: '' }] };
    expect(toCreateInput(full)).toMatchObject({ toStatuses: ['done'], secret: 'x'.repeat(20), headers: { Authorization: 'Bearer t' } });
  });

  it('update patch: unchanged form sends nothing; write-only fields only when replaced or cleared', () => {
    const s = formFromWebhook(hook);
    expect(s).toMatchObject({ url: '', secretMode: 'keep', headersMode: 'keep', headers: [{ name: 'X-Token', value: '' }] });
    expect(toUpdatePatch(s, hook)).toEqual({});
    expect(toUpdatePatch({ ...s, toStatuses: ['blocked', 'done'] }, hook)).toEqual({});
    expect(toUpdatePatch({ ...s, toStatuses: [] }, hook)).toEqual({ toStatuses: null });
    expect(toUpdatePatch({ ...s, secretMode: 'clear' }, hook)).toEqual({ secret: null });
    expect(toUpdatePatch({ ...s, secretMode: 'set', secret: 'y'.repeat(16) }, hook)).toEqual({ secret: 'y'.repeat(16) });
    expect(toUpdatePatch({ ...s, headersMode: 'replace', headers: [] }, hook)).toEqual({ headers: null });
    expect(toUpdatePatch({ ...s, url: ' https://new.test/x ', name: 'New' }, hook)).toEqual({ url: 'https://new.test/x', name: 'New' });
  });

  it('formProblems mirrors the server rules', () => {
    expect(formProblems(emptyForm(), false)).toEqual(['Name is required.', 'URL is required.', 'Pick at least one event.']);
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
