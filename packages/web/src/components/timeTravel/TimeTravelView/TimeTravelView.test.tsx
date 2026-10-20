import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { AT, ttBoard } from '@/test/timeTravelFixtures';
import { TimeTravelView } from './TimeTravelView';

describe('TimeTravelView', () => {
  it('shows the read-only banner with the difference to now, Back to now and Restore with the change count', () => {
    const html = renderStatic(<TimeTravelView projectId="p1" at={AT} onExit={() => {}} />, {
      data: [[keys.timeTravel('p1', AT), ttBoard()]],
    });
    expect(html).toContain('role="status"');
    expect(html).toContain('read only');
    expect(html).toContain('1 changed · 1 removed since · 1 added since');
    expect(html).toContain('Back to now');
    expect(html).toMatch(/<button[^>]*>Restore this moment \(4 changes\)<\/button>/);
    expect(html).toContain('aria-label="Done (1)"');
  });

  it('disables Restore when the board already matches the moment', () => {
    const board = ttBoard({
      tasks: [],
      added: [],
      restore: { ...ttBoard().restore, changes: 0, tasks: 0, subtasks: 0 },
    });
    const html = renderStatic(<TimeTravelView projectId="p1" at={AT} onExit={() => {}} />, {
      data: [[keys.timeTravel('p1', AT), board]],
    });
    expect(html).toContain('Same as now');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Restore this moment<\/button>/);
  });
});
