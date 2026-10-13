import { describe, expect, it } from 'vitest';
import type { ThroughputWeek } from '@awm/shared';
import { renderStatic } from '@/test/renderStatic';
import { ThroughputCard } from './ThroughputCard';

const week = (weekStart: string, created: number, completed: number): ThroughputWeek => ({ weekStart, created, completed, partial: false });

describe('ThroughputCard', () => {
  it('renders both charts under the Throughput heading', () => {
    const html = renderStatic(<ThroughputCard buckets={[week('2026-09-28', 1, 2), week('2026-10-05', 0, 3)]} />);
    expect(html).toContain('Throughput');
    expect(html).toContain('Velocity, tasks completed per week');
    expect(html).toContain('Created vs completed tasks per week');
    expect(html).toContain('last 2 weeks');
  });

  it('shows an empty state when every bucket is zero', () => {
    const html = renderStatic(<ThroughputCard buckets={[week('2026-09-28', 0, 0), week('2026-10-05', 0, 0)]} />);
    expect(html).toContain('No tasks created or completed in these weeks.');
    expect(html).not.toContain('role="img"');
  });
});
