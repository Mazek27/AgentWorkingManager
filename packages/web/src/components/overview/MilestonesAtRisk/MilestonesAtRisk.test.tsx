import type { OverviewMilestone } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { MilestonesAtRisk } from './MilestonesAtRisk';

const m = (over: Partial<OverviewMilestone>): OverviewMilestone => ({
  id: 'm1',
  projectId: 'p1',
  projectName: 'Alpha',
  name: 'v1',
  dueDate: '2026-10-11',
  open: 3,
  etaDate: '2026-10-15',
  risk: 'late',
  uncertain: false,
  ...over,
});

describe('MilestonesAtRisk', () => {
  it('lists each milestone with its risk, project, open count and a link to the project Milestones tab', () => {
    const html = renderStatic(
      <MilestonesAtRisk
        milestones={[m({}), m({ id: 'm2', projectId: 'p2', name: 'v2', risk: 'at_risk', uncertain: true })]}
      />,
    );
    expect(html).toContain('id="milestones-at-risk"');
    expect(html).toContain('Milestones at risk');
    expect(html).toContain('<span class="font-mono text-[11px] text-muted">2</span>');
    expect(html).toContain('href="/projects/p1/milestones"');
    expect(html).toContain('href="/projects/p2/milestones"');
    expect(html).toContain('Late');
    expect(html).toContain('At risk<span class="opacity-60"> ?</span>');
    expect(html).toContain('Alpha · due Oct 11 · ETA Oct 15');
  });

  it('omits a missing due date and falls back to the forecast summary without an ETA', () => {
    const html = renderStatic(<MilestonesAtRisk milestones={[m({ dueDate: null, etaDate: null })]} />);
    expect(html).toContain('Alpha · No ETA: nothing closed in the last days');
    expect(html).not.toContain('due ');
  });

  it('renders nothing without milestones at risk', () => {
    expect(renderStatic(<MilestonesAtRisk milestones={[]} />)).toBe('');
  });
});
