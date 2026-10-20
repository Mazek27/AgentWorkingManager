import type { Webhook } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { WebhookForm } from './WebhookForm';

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

describe('WebhookForm', () => {
  it('create: URL field, the format Select showing JSON, secret input, Enabled and "Add webhook"', () => {
    const html = renderStatic(<WebhookForm projectId="p1" onDone={() => {}} />);
    expect(html).toMatch(/<label[^>]*for="wh-url"[^>]*>URL<\/label>/);
    expect(html).toMatch(
      /<button[^>]*role="combobox"[^>]*id="wh-format"|<button[^>]*id="wh-format"[^>]*role="combobox"/,
    );
    expect(html).toContain('JSON (AWM envelope)');
    expect(html).toContain('placeholder="At least 16 characters"');
    expect(html).toContain('>Generate</button>');
    expect(html).toContain('Events (0 selected)');
    // No status event selected: no "Only status changes to" chips
    expect(html).not.toContain('Only status changes to');
    expect(html).toContain('Enabled');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Add webhook<\/button>/);
  });

  it('edit: masked current URL, secret modes, stored header names and the status chips as toggles', () => {
    const html = renderStatic(<WebhookForm projectId="p1" webhook={hook} onDone={() => {}} />);
    expect(html).toContain('Replace URL');
    expect(html).toContain('Current: https://hooks.slack.com/services/…abcd');
    expect(html).toContain('Slack incoming webhook');
    expect(html).toContain('Keep current');
    expect(html).toContain('X-Token');
    expect(html).toContain('>Replace headers</button>');
    expect(html).toContain('Events (2 selected)');
    expect(html).toContain('Only status changes to');
    // Chips are a multiple ToggleGroup: pressed for the stored statuses
    expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*>Done<\/button>/);
    expect(html).toMatch(/<button[^>]*aria-pressed="false"[^>]*>In progress<\/button>/);
    // Event checkboxes carry the raw type as tooltip
    expect(html).toContain('data-tip="task.status_changed"');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Save<\/button>/);
  });

  describe('personal toggle', () => {
    const me = { user: { id: 'u1', name: 'Ola', role: 'member' }, authRequired: true, canManageUsers: false };

    it('anonymous: no Personal toggle', () => {
      expect(renderStatic(<WebhookForm projectId="p1" onDone={() => {}} />)).not.toContain(
        'Personal (only my notifications)',
      );
    });

    it('signed in on create: an unpressed toggle above the events picker', () => {
      const html = renderStatic(<WebhookForm projectId="p1" onDone={() => {}} />, { data: [[keys.me(), me]] });
      expect(html).toMatch(/<button[^>]*aria-pressed="false"[^>]*>Personal \(only my notifications\)<\/button>/);
      expect(html).toContain('Events (0 selected)');
    });

    it('signed in on edit: no toggle; a personal webhook hides the events picker', () => {
      const edit = renderStatic(<WebhookForm projectId="p1" webhook={hook} onDone={() => {}} />, {
        data: [[keys.me(), me]],
      });
      expect(edit).not.toContain('Personal (only my notifications)');
      const personal = renderStatic(
        <WebhookForm
          projectId="p1"
          webhook={{ ...hook, events: [], toStatuses: null, userId: 'u1', userName: 'Ola' }}
          onDone={() => {}}
        />,
        { data: [[keys.me(), me]] },
      );
      expect(personal).not.toContain('Events (');
      expect(personal).not.toContain('Only status changes to');
    });
  });
});
