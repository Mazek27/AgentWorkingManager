import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ttBoard } from '@/test/timeTravelFixtures';
import { TimeTravelBoard } from './TimeTravelBoard';

describe('TimeTravelBoard', () => {
  it('renders read-only columns (In review when a task was in review) with the difference to now and the tasks added since', () => {
    const html = renderStatic(<TimeTravelBoard projectId="p1" board={ttBoard()} />);
    for (const label of ['To do (1)', 'In progress (0)', 'Blocked (0)', 'In review (1)', 'Done (1)', 'Added since (1)']) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html).toMatch(/data-task-id="a" data-change="changed"/);
    expect(html).toContain('changed: title, status');
    expect(html).toContain('2/3 subtasks done');
    expect(html).toMatch(/data-task-id="b" data-change="removed"/);
    expect(html).toContain('removed since');
    expect(html).toContain('unknown: notes');
    expect(html).toContain('href="/projects/p1/tasks/n"');
    // Read only: no drag handles or editing controls.
    expect(html).not.toContain('aria-roledescription="sortable"');
    expect(html).not.toContain('<button');
  });
});
