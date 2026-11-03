import type { ProjectChanges } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ChangeSummaryCard, ChangeSummaryView } from './ChangeSummaryCard';

const now = Date.parse('2026-11-03T12:00:00Z');
const m = (current: number, previous: number | null) => ({ current, previous });
const changes: ProjectChanges = {
  projectId: 'p1',
  since: '2026-11-02T18:40:00.000Z',
  until: '2026-11-03T12:00:00.000Z',
  previousSince: '2026-11-01T01:20:00.000Z',
  done: m(5, 2),
  newQuestions: m(3, 1),
  blocked: m(0, null),
  inReview: m(1, null),
  orphaned: m(0, null),
  costUsd: m(1.5, 3),
};

describe('overview ChangeSummaryCard', () => {
  it('shows the title, the since time and one row per counter with tone and arrow', () => {
    const html = renderStatic(<ChangeSummaryView changes={changes} now={now} />);
    expect(html).toContain('What&#x27;s changed');
    expect(html).toContain('since ');
    expect(html).toContain('<time');
    expect(html.match(/<li /g)).toHaveLength(6);
    for (const label of ['Tasks done', 'New questions', 'Blocked', 'In review', 'Orphaned agents', 'Cost'])
      expect(html).toContain(label);
    expect(html).toContain('+3 vs 2 before');
    expect(html).toContain('data-tone="good"');
    expect(html).toContain('data-tone="bad"');
    expect(html).toContain('text-green-text');
    expect(html).toContain('text-red-text');
    expect(html).toContain('M12 19V5');
    expect(html).toContain('M12 5v14');
  });

  it('names the 24 hour window on a first visit and has a quiet state', () => {
    const quiet: ProjectChanges = {
      ...changes,
      done: m(0, 0),
      newQuestions: m(0, 0),
      inReview: m(0, null),
      costUsd: m(0, 0),
    };
    const html = renderStatic(<ChangeSummaryView changes={quiet} now={now} firstVisit />);
    expect(html).toContain('last 24 hours');
    expect(html).toContain('Nothing changed in this window.');
    expect(html).not.toContain('<li ');
  });

  it('renders nothing before a window is loaded', () => {
    expect(renderStatic(<ChangeSummaryCard />)).toBe('');
  });
});
