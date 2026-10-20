import type { MailDeliveriesPage, MailDelivery, MailStatus } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { MailPanel } from './MailPanel';

const delivery = (id: string, extra: Partial<MailDelivery> = {}): MailDelivery => ({
  id,
  userId: 'u2',
  userName: 'Ola',
  toEmail: 'ola@example.com',
  kind: 'notification',
  projectId: null,
  subject: `Subject ${id}`,
  status: 'sent',
  attempts: 1,
  error: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  sentAt: '2026-10-01T00:01:00.000Z',
  ...extra,
});

const on: MailStatus = {
  enabled: true,
  from: 'awm@example.com',
  host: 'smtp.example.com',
  port: 587,
  secure: false,
  pending: 2,
  failedLast24h: 1,
};
const off: MailStatus = {
  enabled: false,
  from: null,
  host: null,
  port: null,
  secure: false,
  pending: 0,
  failedLast24h: 0,
};

const render = (status: MailStatus, deliveries: MailDelivery[]) => {
  const page: MailDeliveriesPage = { deliveries, nextBefore: null };
  return renderStatic(<MailPanel defaultOpen now={Date.parse('2026-10-02T00:00:00.000Z')} />, {
    data: [
      [keys.mail(), status],
      [keys.mailDeliveries(), page],
    ],
  });
};

describe('MailPanel', () => {
  it('shows the status line when email is on', () => {
    const html = render(on, []);
    expect(html).toContain('Email on: smtp.example.com:587, from awm@example.com, 2 pending, 1 failed in 24 h');
    expect(html).toContain('No mail sent yet.');
  });

  it('says how to turn email on when it is off', () => {
    expect(render(off, [])).toContain('Email is off: set AWM_SMTP_URL');
  });

  it('lists deliveries with Retry only on failed rows and the error in a tooltip', () => {
    const html = render(on, [
      delivery('d1'),
      delivery('d2', { status: 'failed', error: 'connection refused', sentAt: null }),
    ]);
    expect(html).toContain('Subject d1');
    expect(html).toContain('ola@example.com');
    expect(html).toContain('data-tip="connection refused"');
    expect(html.match(/>Retry</g)).toHaveLength(1);
  });

  it('shows the user with the address, and the address only for a message to a non-user', () => {
    const html = render(on, [
      delivery('d1'),
      delivery('d2', {
        kind: 'message',
        userId: null,
        userName: null,
        toEmail: 'guest@example.com',
        subject: 'You are invited',
      }),
    ]);
    expect(html).toContain('Ola · ola@example.com');
    expect(html).toContain('>guest@example.com<');
    expect(html).toContain('>message<');
    expect(html).toContain('You are invited');
  });
});

describe('MailPanel collapsed', () => {
  it('is closed by default: heading and Show toggle only', () => {
    const html = renderStatic(<MailPanel now={Date.parse('2026-10-02T00:00:00.000Z')} />, {
      data: [[keys.mail(), on]],
    });
    expect(html).toContain('>Email<');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('>Show<');
    expect(html).not.toContain('Email on:');
  });
});
