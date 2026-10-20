import type { ThroughputWeek } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ThroughputCard } from './ThroughputCard';

const week = (weekStart: string, created: number, completed: number): ThroughputWeek => ({
  weekStart,
  created,
  completed,
  partial: false,
});

describe('ThroughputCard', () => {
  it('renders only the plain velocity chart with W labels', () => {
    const html = renderStatic(<ThroughputCard buckets={[week('2026-09-28', 1, 2), week('2026-10-05', 0, 3)]} />);
    expect(html).toContain('Throughput');
    expect(html).toContain('Velocity, tasks completed per week');
    expect(html).not.toContain('Created vs completed');
    expect(html).not.toContain('last 2 weeks');
    expect(html).toContain('W40');
    expect(html).toContain('W41');
  });

  it('shows an empty state when every bucket is zero', () => {
    const html = renderStatic(<ThroughputCard buckets={[week('2026-09-28', 0, 0), week('2026-10-05', 0, 0)]} />);
    expect(html).toContain('No tasks created or completed in these weeks.');
    expect(html).not.toContain('role="img"');
  });
});
