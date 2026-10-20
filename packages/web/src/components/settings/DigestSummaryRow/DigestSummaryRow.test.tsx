import type { ProjectDigestSettings } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { DigestSummaryRow } from './DigestSummaryRow';

const settings: ProjectDigestSettings = {
  projectId: 'p1',
  cron: '0 8 * * *',
  timezone: 'UTC',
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

describe('DigestSummaryRow', () => {
  it('shows the schedule in words, the webhook, Edit and Send test', () => {
    const html = renderStatic(
      <DigestSummaryRow projectId="p1" settings={settings} editing={false} onToggleEdit={() => {}} />,
    );
    expect(html).toContain('Daily 08:00');
    expect(html).toContain('Recipients');
    expect(html).toContain('>chat<');
    expect(html).toContain('>Edit</button>');
    expect(html).toContain('>Send test</button>');
  });

  it('Edit reads Close while the form is open; an unknown cron is shown as is', () => {
    const html = renderStatic(
      <DigestSummaryRow
        projectId="p1"
        settings={{ ...settings, cron: '*/5 * * * *' }}
        editing
        onToggleEdit={() => {}}
      />,
    );
    expect(html).toContain('>Close</button>');
    expect(html).toContain('*/5 * * * *');
  });

  it('shows one chip per recipient under a Recipients caption', () => {
    const recipients = [
      { kind: 'webhook' as const, id: 'w1', name: 'chat' },
      { kind: 'user' as const, id: 'u1', name: 'Ann' },
    ];
    const html = renderStatic(
      <DigestSummaryRow
        projectId="p1"
        settings={{ ...settings, recipients }}
        editing={false}
        onToggleEdit={() => {}}
      />,
    );
    expect(html).toContain('>Recipients<');
    expect(html).toContain('aria-label="Digest recipients"');
    expect(html).toContain('>chat<');
    expect(html).toContain('>Ann<');
    expect(html.match(/<li/g)).toHaveLength(2);
  });

  it('falls back to the webhook name without recipients', () => {
    const html = renderStatic(
      <DigestSummaryRow projectId="p1" settings={settings} editing={false} onToggleEdit={() => {}} />,
    );
    expect(html.match(/<li/g)).toHaveLength(1);
  });
});
