import type { Project } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { OwnerAwayBanner } from './OwnerAwayBanner';

const project = { id: 'p1' } as Project;
const render = (p: Project, pending: string[] = []) =>
  renderStatic(<OwnerAwayBanner project={p} />, {
    data: [[keys.questionsAcross('provisional'), pending.map((projectId) => ({ projectId }))]],
  });

describe('OwnerAwayBanner', () => {
  it('renders nothing while present with no pending decisions (other projects do not count)', () => {
    expect(render(project, ['p2'])).toBe('');
    expect(render({ ...project, ownerAway: { until: '2000-01-01T00:00:00.000Z' } })).toBe('');
  });

  it('away: the state and "Turn off"', () => {
    const html = render({ ...project, ownerAway: { until: null } });
    expect(html).toContain('Owner away');
    expect(html).toContain('Turn off');
    expect(render({ ...project, ownerAway: { until: '2999-01-01T00:00:00.000Z' } })).toContain('Owner away until ');
  });

  it('links to the pending decisions, away or not', () => {
    const html = render(project, ['p1', 'p1']);
    expect(html).toContain('2 provisional decisions to review');
    expect(html).toContain('href="/inbox?tab=provisional&amp;project=p1"');
    expect(html).not.toContain('Turn off');
  });
});
