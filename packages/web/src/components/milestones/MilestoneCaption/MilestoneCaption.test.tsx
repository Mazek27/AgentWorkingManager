import type { MilestoneWithCounts } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { forecastFixture as forecast } from '@/test/forecastFixture';
import { renderStatic } from '@/test/renderStatic';
import { MilestoneCaption } from './MilestoneCaption';

const milestone = (over: Partial<MilestoneWithCounts> = {}): MilestoneWithCounts => ({
  id: 'm1',
  projectId: 'p1',
  name: 'v1',
  description: null,
  dueDate: '2026-10-30',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  taskCounts: { total: 50, todo: 5, in_progress: 0, in_review: 0, blocked: 3, done: 42 },
  ...over,
});

describe('MilestoneCaption', () => {
  it('shows done of total, the ETA and the open / blocked Data chips, but not the due date', () => {
    const html = renderStatic(
      <MilestoneCaption milestone={milestone()} forecast={forecast({ etaDate: '2026-10-24' })} />,
    );
    expect(html).toContain('42 of 50 done');
    expect(html).toContain('ETA Oct 24');
    expect(html).not.toContain('due ');
    expect(html).not.toContain('days of data');
    expect(html).toContain('>8 open<');
    expect(html).toContain('>3 blocked<');
    expect(html).toContain('font-mono');
    expect(html).toContain('shadow-[inset_0_0_0_1px_var(--color-line-input)]');
  });

  it('adds "less than 3 days of data" while the forecast is uncertain', () => {
    const html = renderStatic(<MilestoneCaption milestone={milestone()} forecast={forecast({ uncertain: true })} />);
    expect(html).toContain('less than 3 days of data');
  });

  it('omits the blocked chip at 0 and the ETA without a forecast yet', () => {
    const html = renderStatic(
      <MilestoneCaption
        milestone={milestone({ taskCounts: { total: 4, todo: 1, in_progress: 0, in_review: 0, blocked: 0, done: 3 } })}
      />,
    );
    expect(html).toContain('3 of 4 done');
    expect(html).not.toContain('ETA');
    expect(html).not.toContain('blocked');
    expect(html).toContain('>1 open<');
  });

  it('says "no forecast" in muted text for a milestone without a due date', () => {
    const html = renderStatic(<MilestoneCaption milestone={milestone({ dueDate: null })} />);
    expect(html).toContain('done · no forecast');
    expect(html).not.toContain('ETA');
    expect(html).toContain('text-muted');
  });

  it('renders the action slot after the chips', () => {
    const html = renderStatic(<MilestoneCaption milestone={milestone()} action={<b>TOGGLE</b>} />);
    expect(html.indexOf('>3 blocked<')).toBeLessThan(html.indexOf('TOGGLE'));
  });
});
