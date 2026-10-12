import { describe, expect, it } from 'vitest';
import { graphTask } from '@/test/graphFixtures';
import { renderStatic } from '@/test/renderStatic';
import { UnlinkedTasks } from './UnlinkedTasks';

const tasks = [graphTask('u1', { title: 'First' }), graphTask('u2', { title: 'Second', status: 'in_review' })];

describe('UnlinkedTasks', () => {
  it('lists the tasks as links to their pages', () => {
    const html = renderStatic(<UnlinkedTasks tasks={tasks} />);
    expect(html).toContain('>Unlinked tasks</h2>');
    expect(html).toContain('href="/projects/p1/tasks/u1"');
    expect(html).toContain('href="/projects/p1/tasks/u2"');
    expect(html).toContain('In review');
  });

  it('makes every row a drop target and gives it a drag handle', () => {
    const html = renderStatic(<UnlinkedTasks tasks={tasks} />);
    for (const id of ['u1', 'u2']) {
      expect(html).toContain(`data-node-id="${id}"`);
      expect(html).toMatch(
        new RegExp(`data-handle="${id}" role="button" tabindex="0" aria-pressed="false" aria-label="Drag, or press Enter, to make another task wait for this one"`),
      );
    }
    expect(html).toContain('data-tip="Drag to another task, or press Enter and pick it, to make it wait for this one"');
  });

  it('highlights the drop target of a drag in progress', () => {
    const html = renderStatic(<UnlinkedTasks tasks={tasks} dropTarget="u2" />);
    expect(html).toMatch(/data-node-id="u2" class="[^"]*ring-accent/);
    expect(html).not.toMatch(/data-node-id="u1" class="[^"]*ring-accent/);
  });

  it('keyboard pick: highlights the prerequisite and offers the other rows as dependents', () => {
    const html = renderStatic(<UnlinkedTasks tasks={tasks} pickFrom="u1" />);
    expect(html).toMatch(/data-node-id="u1" class="[^"]*ring-accent/);
    expect(html).toMatch(/data-handle="u1"[^>]*aria-pressed="true" aria-label="#u1 is picked as the prerequisite: press Enter to cancel"/);
    expect(html).toContain('aria-label="Second, press Enter to make it wait for #u1"');
    expect(html).not.toContain('aria-label="First, press Enter');
  });
});
