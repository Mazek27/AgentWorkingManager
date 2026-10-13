import { describe, expect, it } from 'vitest';
import type { Webhook } from '@awm/shared';
import { renderStatic } from '@/test/renderStatic';
import { WebhookCard } from './WebhookCard';

const hook: Webhook = {
  id: 'w1',
  projectId: 'p1',
  name: 'Slack',
  urlDisplay: 'https://hooks.slack.com/services/…abcd',
  urlHost: 'hooks.slack.com',
  format: 'slack',
  events: ['task.status_changed', 'question.asked'],
  toStatuses: null,
  enabled: true,
  hasSecret: true,
  headerNames: [],
  consecutiveFailures: 0,
  disabledReason: null,
  lastDelivery: null,
  userId: null,
  userName: null,
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

const render = (w: Webhook) => renderStatic(<WebhookCard projectId="p1" webhook={w} onEdit={() => {}} />);

describe('WebhookCard', () => {
  it('an enabled webhook: Delivering badge, Enabled checkbox, masked URL with the host tooltip, actions', () => {
    const html = render(hook);
    expect(html).toContain('border-line');
    expect(html).toContain('>Delivering</span>');
    expect(html).toContain('data-tip="Slack incoming webhook"');
    expect(html).toContain('data-tip="Host: hooks.slack.com"');
    expect(html).toContain('data-tip="Enabled webhooks receive new events"');
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*checked=""/);
    for (const label of ['Send test', 'Deliveries', 'Edit', 'Delete']) expect(html).toContain(`>${label}</button>`);
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('Re-enable');
  });

  it('a server-disabled webhook: red border, red badge with the reason, Re-enable and the recent deliveries', () => {
    const html = render({ ...hook, enabled: false, disabledReason: 'Disabled after 10 failures' });
    expect(html).toContain('border-red-border');
    expect(html).toContain('data-tip="Disabled after 10 failures"');
    expect(html).toContain('>Re-enable</button>');
    expect(html).not.toContain('Enabled webhooks receive new events');
    expect(html).toContain('Recent deliveries');
  });

  it('a personal webhook shows the "Personal · <user>" Meta badge; a project webhook does not', () => {
    expect(render(hook)).not.toContain('Personal ·');
    const html = render({ ...hook, events: [], userId: 'u1', userName: 'Ola' });
    expect(html).toContain('>Personal · Ola</span>');
    expect(html).toContain('my notifications');
  });

  it('the format tag is a Meta Badge chip', () => {
    const html = render(hook);
    expect(html).toMatch(/<span class="[^"]*rounded-full[^"]*bg-chip[^"]*"[^>]*>slack<\/span>/);
  });

  it('status is a State chip with a dot; a failing enabled webhook adds an amber Alert chip with the warning icon', () => {
    expect(render(hook)).toContain('bg-green');
    expect(render(hook)).not.toContain('Failing');
    const html = render({ ...hook, consecutiveFailures: 3 });
    expect(html).toContain('>Failing ×3</span>');
    expect(html).toMatch(/<span class="[^"]*bg-amber-chip[^"]*"[^>]*><svg[^>]*aria-hidden="true"/);
  });

  it('Personal chip is Meta (weight 400, purple tint)', () => {
    const html = render({ ...hook, userId: 'u1', userName: 'Ola' });
    expect(html).toMatch(/<span class="(?![^"]*font-semibold)[^"]*bg-purple-chip[^"]*"[^>]*>Personal · Ola<\/span>/);
  });
});
