import type { Webhook, WebhookDelivery } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { DeliveryLog } from './DeliveryLog';

const hook: Webhook = {
  id: 'w1',
  projectId: 'p1',
  name: 'Slack',
  urlDisplay: 'https://hooks.slack.com/services/…abcd',
  urlHost: 'hooks.slack.com',
  format: 'slack',
  events: ['task.status_changed'],
  toStatuses: null,
  enabled: false,
  hasSecret: false,
  headerNames: [],
  consecutiveFailures: 0,
  disabledReason: null,
  lastDelivery: null,
  userId: null,
  userName: null,
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

const delivery = (id: string, patch: Partial<WebhookDelivery>): WebhookDelivery => ({
  id,
  webhookId: 'w1',
  projectId: 'p1',
  activityId: null,
  event: 'task.status_changed',
  status: 'success',
  attempts: 1,
  nextAttemptAt: null,
  lastAttemptAt: '2026-10-08T10:00:00.000Z',
  responseStatus: 200,
  responseSnippet: null,
  error: null,
  durationMs: 120,
  createdAt: '2026-10-08T10:00:00.000Z',
  updatedAt: '2026-10-08T10:00:00.000Z',
  ...patch,
});

describe('DeliveryLog', () => {
  it('has the status filter Select ("All statuses") and the empty text', () => {
    const html = renderStatic(<DeliveryLog projectId="p1" webhook={hook} />, {
      data: [[keys.webhookDeliveriesFor('w1', ''), []]],
    });
    expect(html).toMatch(
      /<button[^>]*role="combobox"[^>]*aria-label="Filter deliveries by status"|<button[^>]*aria-label="Filter deliveries by status"[^>]*role="combobox"/,
    );
    expect(html).toContain('All statuses');
    expect(html).toContain('No deliveries yet.');
  });

  it('renders rows with a status badge, a relative time and Retry (disabled while the webhook is off, except ping)', () => {
    const html = renderStatic(<DeliveryLog projectId="p1" webhook={hook} />, {
      data: [
        [
          keys.webhookDeliveriesFor('w1', ''),
          [
            delivery('d1', {}),
            delivery('d2', { status: 'failed', responseStatus: 500, error: 'HTTP 500' }),
            delivery('d3', { status: 'failed', event: 'ping', responseStatus: null, error: 'timeout' }),
          ],
        ],
      ],
    });
    expect(html).toMatch(/<span[^>]*bg-green-chip[^>]*>success<\/span>/);
    expect(html).toMatch(/<span[^>]*font-semibold[^>]*bg-red-bg|<span[^>]*bg-red-bg[^>]*font-semibold/);
    expect(html).toContain('<time dateTime="2026-10-08T10:00:00.000Z"');
    expect(html).toContain('data-tip="Enable the webhook to retry"');
    expect(html).toContain('data-tip="Send again"');
    expect((html.match(/>Retry<\/button>/g) ?? []).length).toBe(2);
    // Delivery id = Data chip (mono ring); HTTP 5xx red, timeout amber.
    expect(html).toMatch(/<span class="[^"]*font-mono[^"]*"[^>]*>#d1<\/span>/);
    expect(html).toMatch(/<td class="[^"]*text-red-text[^"]*">500<\/td>/);
    expect(html).toMatch(/<td class="[^"]*text-amber-text[^"]*">-<\/td>/);
  });
});
