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
        new RegExp(
          `data-handle="${id}" role="button" tabindex="0" aria-pressed="false" aria-label="Drag, or press Enter, to make another task wait for this one"`,
        ),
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
    expect(html).toMatch(
      /data-handle="u1"[^>]*aria-pressed="true" aria-label="#u1 is picked as the prerequisite: press Enter to cancel"/,
    );
    expect(html).toContain('aria-label="Second, press Enter to make it wait for #u1"');
    expect(html).not.toContain('aria-label="First, press Enter');
  });

  it('reads out the task keys instead of the ids when the tasks have one', () => {
    const keyed = [
      graphTask('u1', { title: 'First', key: 'AWM-1' }),
      graphTask('u2', { title: 'Second', key: 'AWM-2' }),
    ];
    const html = renderStatic(<UnlinkedTasks tasks={keyed} pickFrom="u1" pickFromKey="AWM-1" />);
    expect(html).toContain('aria-label="AWM-1 is picked as the prerequisite: press Enter to cancel"');
    expect(html).toContain('aria-label="Second, press Enter to make it wait for AWM-1"');
  });

  it('draws no bottom border under the last row of either column (odd and even counts)', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => graphTask(`r${i}`, { title: `T${i}` }));
    const lastRow = /last:border-b-0 sm:nth-last-2:odd:border-b-0/;
    expect(renderStatic(<UnlinkedTasks tasks={many(4)} />)).toMatch(lastRow);
    expect(renderStatic(<UnlinkedTasks tasks={many(3)} />)).toMatch(lastRow);
  });

  it('shows `N of M` in the header and lays the rows out in two columns', () => {
    const html = renderStatic(<UnlinkedTasks tasks={tasks} />);
    expect(html).toMatch(/Unlinked tasks<\/h2><span[^>]*>2 of 2<\/span>/);
    expect(html).toContain('sm:grid-cols-2');
    expect(html).not.toContain('Show all');
  });

  it('caps at 8 rows with a Show all control', () => {
    const many = Array.from({ length: 11 }, (_, i) => graphTask(`m${i}`));
    const html = renderStatic(<UnlinkedTasks tasks={many} />);
    expect(html.match(/data-node-id=/g)).toHaveLength(8);
    expect(html).toMatch(/>8 of 11</);
    expect(html).toContain('Show all');
  });

  it('keeps the picked prerequisite rendered beyond the cap', () => {
    const many = Array.from({ length: 11 }, (_, i) => graphTask(`m${i}`));
    const html = renderStatic(<UnlinkedTasks tasks={many} pickFrom="m10" />);
    expect(html.match(/data-node-id=/g)).toHaveLength(9);
    expect(html).toContain('data-node-id="m10"');
    expect(html).not.toContain('data-node-id="m9"');
  });
});
