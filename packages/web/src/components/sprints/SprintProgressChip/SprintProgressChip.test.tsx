import type { SprintWithStats } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SprintProgressChip } from './SprintProgressChip';

const sprint = (over: Partial<SprintWithStats> = {}): SprintWithStats => ({
  id: 'a',
  projectId: 'p1',
  name: 'S2',
  goal: null,
  startDate: '2026-10-01',
  endDate: '2026-10-14',
  state: 'active',
  startedAt: null,
  completedAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  stats: { total: 8, done: 3, open: 5, estimatedMinutes: 600, doneMinutes: 240, unestimated: 1 },
  completedStats: null,
  ...over,
});

describe('SprintProgressChip', () => {
  it('shows done/total, hours and days left, with the full numbers as label', () => {
    const html = renderStatic(<SprintProgressChip sprint={sprint()} today="2026-10-10" />);
    expect(html).toContain('3/8');
    expect(html).toContain('4h/10h');
    expect(html).toContain('4 days left');
    expect(html).toMatch(/aria-label="S2: 3 tasks done of 8 \(38%\).*1 unestimated/);
  });

  it('renders a completed sprint as muted text, not a pill', () => {
    const html = renderStatic(
      <SprintProgressChip
        sprint={sprint({
          state: 'completed',
          stats: { total: 31, done: 31, open: 0, estimatedMinutes: 0, doneMinutes: 0, unestimated: 0 },
        })}
        today="2026-10-30"
      />,
    );
    expect(html).toContain('31/31');
    expect(html).toContain('completed');
    expect(html).toContain('text-muted');
    expect(html).not.toContain('rounded-full');
    expect(html).not.toContain('shadow-[inset');
  });

  it('is a control-shaped Data pill with mono numbers, focusable for the tooltip, not a control', () => {
    const html = renderStatic(<SprintProgressChip sprint={sprint()} today="2026-10-10" />);
    expect(html).toContain('rounded-full');
    expect(html).toContain('py-[7px]');
    expect(html).toContain('text-[13px]');
    expect(html).toContain('font-mono');
    expect(html).toContain('shadow-[inset_0_0_0_1px_var(--color-line-input)]');
    expect(html).not.toContain('data-behind');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-label="S2:');
    expect(html).not.toContain('<button');
  });

  it('turns amber (tint + amber ring) when under a third is done with a day or less left', () => {
    const behind = sprint({
      stats: { total: 9, done: 2, open: 7, estimatedMinutes: 600, doneMinutes: 120, unestimated: 0 },
    });
    const html = renderStatic(<SprintProgressChip sprint={behind} today="2026-10-13" />);
    expect(html).toContain('data-behind="true"');
    expect(html).toContain('--color-amber-ring');
    expect(html).toContain('bg-amber-chip');
    expect(renderStatic(<SprintProgressChip sprint={behind} today="2026-10-10" />)).not.toContain('data-behind');
  });
});
