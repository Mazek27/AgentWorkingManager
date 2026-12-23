import type { TaskPark } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ParkedChip } from './ParkedChip';

const NOW = Date.parse('2026-10-13T12:00:00.000Z');
const park = (extra: Partial<TaskPark> = {}): TaskPark => ({
  agentId: 'a1',
  agentName: 'claude-1',
  subtaskId: null,
  kind: 'command',
  target: 'related tests',
  since: '2026-10-13T11:18:00.000Z',
  deadline: '2026-10-13T12:30:00.000Z',
  wakeClaimedAt: null,
  ...extra,
});

describe('ParkedChip', () => {
  it('renders nothing without a park', () => {
    expect(renderStatic(<ParkedChip parks={[]} now={NOW} />)).toBe('');
  });

  it('shows the age; name and tip carry what is waited for and the deadline', () => {
    const html = renderStatic(<ParkedChip parks={[park()]} now={NOW} />);
    expect(html).toContain('>parked 42m<');
    expect(html).toMatch(/aria-label="Parked 42m: run &quot;related tests&quot;, until [^"]*\d\d:\d\d"/);
    expect(html).toContain('data-tip="Parked 42m');
    expect(html).not.toContain('overdue');
  });

  it('past the deadline warns in words and with an icon, and picks the overdue park', () => {
    const late = park({ agentId: 'a2', since: '2026-10-13T11:55:00.000Z', deadline: '2026-10-13T11:59:00.000Z' });
    const html = renderStatic(<ParkedChip parks={[park(), late]} now={NOW} />);
    expect(html).toContain('parked 5m, overdue +1<');
    expect(html).toContain('<svg');
    expect(html).toContain('Wait overdue. Parked 5m');
  });
});
