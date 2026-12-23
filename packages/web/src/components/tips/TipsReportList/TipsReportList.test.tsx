import type { TipsReport } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { TipsReportList } from './TipsReportList';

const report = (day: string, over: Partial<TipsReport> = {}): TipsReport => ({
  id: `r-${day}`,
  projectId: 'p1',
  day,
  data: {
    windowStart: '2026-10-01T00:00:00.000Z',
    windowEnd: '2026-10-02T00:00:00.000Z',
    totals: { checks: 4, checkFailures: 2, flakyTests: 1, retros: 0, warnings: 3 },
    sections: [
      {
        id: 'checks',
        title: 'Failing checks',
        items: [{ label: 'lint', count: 2, detail: 'biome', taskIds: ['t1'] }],
      },
    ],
  },
  markdown: '',
  createdAt: '2026-10-02T00:00:00.000Z',
  updatedAt: '2026-10-02T00:00:00.000Z',
  ...over,
});

describe('TipsReportList', () => {
  it('explains the daily cadence when empty', () => {
    expect(renderStatic(<TipsReportList reports={[]} />)).toContain('once a day');
  });

  it('lists newest day first with totals, items and task links', () => {
    const html = renderStatic(<TipsReportList reports={[report('2026-10-01'), report('2026-10-03')]} />);
    expect(html.indexOf('2026-10-03')).toBeLessThan(html.indexOf('2026-10-01'));
    expect(html).toContain('2 check failures');
    expect(html).toContain('Failing checks');
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('biome');
  });

  it('names the project of an item in the all-projects report', () => {
    const html = renderStatic(
      <TipsReportList
        reports={[
          report('2026-10-03', {
            projectId: null,
            data: {
              ...report('x').data,
              sections: [{ id: 'flaky', title: 'Flaky', items: [{ label: 'a.test', count: 1, projectId: 'p2' }] }],
            },
          }),
        ]}
        projectNames={new Map([['p2', 'Beta']])}
      />,
    );
    expect(html).toContain('all projects');
    expect(html).toContain('>Beta</a>');
    expect(html).toContain('href="/projects/p2"');
  });

  it('lets a long test path wrap inside its row', () => {
    const html = renderStatic(<TipsReportList reports={[report('2026-10-01')]} />);
    expect(html).toMatch(/<li class="[^"]*\bwrap-anywhere\b/);
  });
});
